/**
 * Output = a DLNA receiver driven by the Cirrus server.
 *
 * While casting, the local <audio> element stays idle and the player store
 * becomes a remote control: queue / play / seek / volume changes are sent to
 * the server session, and the receiver's state is mirrored back into the
 * store so every existing player UI keeps working unchanged.
 */

import { create } from 'zustand'
import {
  castToPresenceDevice,
  presenceSongToSong,
  sendPresenceCommand,
  songToPresence,
  type PresenceCommandType,
  type PresenceDevice,
  type PresencePlaybackState,
  type PresenceSong,
} from '../api/presence'
import {
  getRendererDevice,
  listRenderers,
  startRendererSession,
  stopRendererSession,
  type Renderer,
} from '../api/renderers'
import { getClockTime, publishClock } from './playback-clock'
import { setRestoreTime, usePlayerStore } from '../stores/player'
import { useToastStore } from '../stores/toast'

const ACTIVE_KEY = 'cirrus-output-renderer'
const POLL_MS = 1000
/** Server accepts at most this many songs per hand-off */
const MAX_SEND = 1000
const QUEUE_SYNC_DEBOUNCE_MS = 150
const VOLUME_THROTTLE_MS = 200
/** After a local change, ignore the receiver's (stale) value for that field */
const LOCAL_WINS_MS = 2500
/** Receivers report whole seconds — only re-anchor the clock on real drift */
const CLOCK_REANCHOR_S = 1

/**
 * `device`: another Cirrus player (phone, browser, Apple TV).
 * When `ownsQueue` is true we casted to it (push queue updates); otherwise
 * we only mirror / send transport commands.
 */
export type ActiveRenderer = Pick<Renderer, 'id' | 'name' | 'model' | 'deviceId'> & {
  kind?: 'renderer' | 'device'
  ownsQueue?: boolean
}

type RemoteClock = {
  currentTime: number
  receivedAt: number
  isPlaying: boolean
  duration: number
}

interface OutputState {
  renderer: ActiveRenderer | null
  connecting: string | null
  remote: RemoteClock | null
}

export const useOutputStore = create<OutputState>(() => ({
  renderer: null,
  connecting: null,
  remote: null,
}))

export function isCasting(): boolean {
  return Boolean(useOutputStore.getState().renderer)
}

/** Interpolated receiver position (seconds) */
export function rendererTime(): number {
  const r = useOutputStore.getState().remote
  if (!r) return usePlayerStore.getState().currentTime
  const t = r.isPlaying ? r.currentTime + (Date.now() - r.receivedAt) / 1000 : r.currentTime
  return r.duration > 0 ? Math.min(Math.max(0, t), r.duration) : Math.max(0, t)
}

let applyingRemote = false
let sentOffset = 0
let queueTimer: number | null = null
let pollTimer: number | null = null
let volumeTimer: number | null = null
let volumePending: number | null = null
let volumeSentAt = 0
let localVolume: { volume: number; muted: boolean } | null = null
let initialized = false
/** Song the receiver reported last — sent with queue updates so a stale view can't rewind it */
let remoteSongId: string | null = null
const localAt = { track: 0, playing: 0, volume: 0, repeat: 0, shuffle: 0 }

function controllingDevice(): boolean {
  return useOutputStore.getState().renderer?.kind === 'device'
}

function deviceOwnsQueue(): boolean {
  const r = useOutputStore.getState().renderer
  return r?.kind === 'device' && Boolean(r.ownsQueue)
}

function toast(msg: string) {
  useToastStore.getState().show(msg, 3200)
}

function applyRemote(fn: () => void) {
  applyingRemote = true
  try {
    fn()
  } finally {
    applyingRemote = false
  }
}

function queuePayload() {
  const s = usePlayerStore.getState()
  const start =
    s.queue.length > MAX_SEND ? Math.min(s.queueIndex, s.queue.length - MAX_SEND) : 0
  const songs = s.queue
    .slice(start, start + MAX_SEND)
    .map((song) => songToPresence(song))
    .filter((song): song is PresenceSong => song != null)
  return { start, songs, index: s.queueIndex - start }
}

const normTitle = (s: string | undefined) => (s || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '')

/** Same queue slot and title — artist tags may have been rewritten too */
function sameRecording(a: { title?: string }, b: PresenceSong): boolean {
  return normTitle(a.title) === normTitle(b.title)
}

function clockFrom(st: PresencePlaybackState): RemoteClock {
  return {
    currentTime: st.currentTime,
    receivedAt: Date.now(),
    isPlaying: st.isPlaying,
    duration: st.duration,
  }
}

/**
 * The server picked up the track the receiver was already playing — follow
 * it rather than our own (possibly stale) spot. Call after `activate` so
 * PlayerBar never starts local audio.
 */
function followJoined(st: PresencePlaybackState, start: number) {
  if (!st.song) return
  const s = usePlayerStore.getState()
  const li = start + (st.queueIndex ?? 0)
  remoteSongId = st.song.id
  localAt.track = Date.now()
  const common = {
    currentTime: st.currentTime,
    duration: st.duration || st.song.duration || 0,
    isPlaying: st.isPlaying,
    scrobbled: true,
  }
  applyRemote(() => {
    if (s.queue[li]?.id === st.song!.id) {
      sentOffset = start
      usePlayerStore.setState({ ...common, queueIndex: li })
      return
    }
    // Not in our queue: the server plays it, then carries on with our up-next
    const songs = [presenceSongToSong(st.song!), ...s.queue.slice(s.queueIndex + 1)]
    sentOffset = 0
    usePlayerStore.setState({ ...common, queue: songs, originalQueue: songs, queueIndex: 0 })
  })
}

function onSyncError(err: unknown) {
  const status = (err as { status?: number })?.status
  if (status === 404) {
    lost()
    return
  }
  if (status === 409) {
    localAt.track = 0
    localAt.playing = 0
    void pollOnce()
    return
  }
  console.warn('[cirrus] receiver sync failed', err)
}

async function syncQueue() {
  const r = useOutputStore.getState().renderer
  const s = usePlayerStore.getState()
  if (!r || s.queueIndex < 0 || !s.queue.length) return
  if (r.kind === 'device') {
    await syncDeviceCast()
    return
  }
  const { start, songs, index } = queuePayload()
  sentOffset = start
  localAt.track = Date.now()
  await startRendererSession(r.id, {
    songs,
    index,
    playing: s.isPlaying,
    repeat: s.repeat,
    expectSongId: remoteSongId ?? undefined,
  })
  remoteSongId = songs[index]?.id ?? remoteSongId
}

async function syncDeviceCast() {
  const r = useOutputStore.getState().renderer
  const s = usePlayerStore.getState()
  if (!r || r.kind !== 'device' || !r.ownsQueue) return
  if (s.queueIndex < 0 || !s.queue.length) return
  const { start, songs, index } = queuePayload()
  sentOffset = start
  localAt.track = Date.now()
  await castToPresenceDevice(r.deviceId, {
    songs,
    index,
    startTime: rendererTime(),
    playing: s.isPlaying,
    repeat: s.repeat,
    shuffle: s.shuffle,
  })
  remoteSongId = songs[index]?.id ?? remoteSongId
}

function scheduleQueueSync() {
  if (queueTimer != null) window.clearTimeout(queueTimer)
  queueTimer = window.setTimeout(() => {
    queueTimer = null
    void syncQueue().catch(onSyncError)
  }, QUEUE_SYNC_DEBOUNCE_MS)
}

function command(type: PresenceCommandType, value?: number | boolean | string) {
  const r = useOutputStore.getState().renderer
  if (!r) return
  void sendPresenceCommand(r.deviceId, type, value).catch(onSyncError)
}

function sendVolume(v: number) {
  volumePending = v
  if (volumeTimer != null) return
  const wait = Math.max(0, VOLUME_THROTTLE_MS - (Date.now() - volumeSentAt))
  volumeTimer = window.setTimeout(() => {
    volumeTimer = null
    volumeSentAt = Date.now()
    if (volumePending != null) command('volume', volumePending)
    volumePending = null
  }, wait)
}

/** Seek on the receiver (PlayerBar scrubbing, lyric taps, seek-by keys) */
export function rendererSeek(t: number) {
  const r = useOutputStore.getState().remote
  useOutputStore.setState({
    remote: r
      ? { ...r, currentTime: t, receivedAt: Date.now() }
      : { currentTime: t, receivedAt: Date.now(), isPlaying: true, duration: 0 },
  })
  publishClock(t)
  command('seek', t)
}

function onPlayerChange(
  s: ReturnType<typeof usePlayerStore.getState>,
  prev: ReturnType<typeof usePlayerStore.getState>,
) {
  if (!isCasting() || applyingRemote) return
  const now = Date.now()
  const sameSong = s.queue[s.queueIndex]?.id === prev.queue[prev.queueIndex]?.id

  if (controllingDevice()) {
    if (deviceOwnsQueue()) {
      if (s.shuffle !== prev.shuffle) {
        localAt.shuffle = now
        command('shuffle', s.shuffle)
      }
      if (s.queue !== prev.queue || s.queueIndex !== prev.queueIndex) {
        localAt.track = now
        if (!sameSong) {
          useOutputStore.setState({
            remote: {
              currentTime: 0,
              receivedAt: now,
              isPlaying: s.isPlaying,
              duration: s.queue[s.queueIndex]?.duration ?? 0,
            },
          })
          publishClock(0)
        }
        scheduleQueueSync()
      }
    } else if (s.shuffle !== prev.shuffle) {
      localAt.shuffle = now
      command('shuffle', s.shuffle)
    } else if (s.queue === prev.queue && s.queueIndex !== prev.queueIndex) {
      localAt.track = now
      useOutputStore.setState({
        remote: {
          currentTime: 0,
          receivedAt: now,
          isPlaying: true,
          duration: s.queue[s.queueIndex]?.duration ?? 0,
        },
      })
      publishClock(0)
      command(s.queueIndex > prev.queueIndex ? 'next' : 'prev')
    } else if (s.queue !== prev.queue && !sameSong) {
      // A new queue started here — play it on this device
      const name = useOutputStore.getState().renderer?.name
      deactivate()
      if (name) toast(`Stopped controlling ${name}`)
      return
    }
  } else if (s.queue !== prev.queue || s.queueIndex !== prev.queueIndex) {
    localAt.track = now
    if (!sameSong) {
      useOutputStore.setState({
        remote: {
          currentTime: 0,
          receivedAt: now,
          isPlaying: s.isPlaying,
          duration: s.queue[s.queueIndex]?.duration ?? 0,
        },
      })
      publishClock(0)
    }
    scheduleQueueSync()
  }
  // Restart of the same track (prev button, re-tap)
  if (s.seekToken !== prev.seekToken && sameSong) rendererSeek(0)

  if (s.isPlaying !== prev.isPlaying) {
    localAt.playing = now
    const r = useOutputStore.getState().remote
    if (r) {
      useOutputStore.setState({
        remote: { ...r, currentTime: rendererTime(), receivedAt: now, isPlaying: s.isPlaying },
      })
    }
    // A pending queue hand-off carries the play state itself
    if (queueTimer == null) command(s.isPlaying ? 'play' : 'pause')
  }
  if (s.repeat !== prev.repeat) {
    localAt.repeat = now
    command('repeat', s.repeat)
  }
  if (s.muted !== prev.muted) {
    localAt.volume = now
    command('mute', s.muted)
  }
  if (s.volume !== prev.volume) {
    localAt.volume = now
    sendVolume(s.volume)
  }
}

async function pollOnce() {
  const r = useOutputStore.getState().renderer
  if (!r) return
  let snapshot: Awaited<ReturnType<typeof getRendererDevice>>
  try {
    snapshot = await getRendererDevice(r.deviceId)
  } catch (err) {
    onSyncError(err)
    return
  }
  if (useOutputStore.getState().renderer?.id !== r.id) return
  const st = snapshot.device.state
  if (!st) return
  remoteSongId = st.song?.id ?? null

  const now = Date.now()
  const sample = st.isPlaying ? st.currentTime + snapshot.ageMs / 1000 : st.currentTime
  const cur = useOutputStore.getState().remote
  const drift = cur ? Math.abs(rendererTime() - sample) : Infinity
  const reanchor =
    !cur ||
    cur.isPlaying !== st.isPlaying ||
    !st.isPlaying ||
    drift >= CLOCK_REANCHOR_S
  useOutputStore.setState({
    remote: reanchor
      ? { currentTime: sample, receivedAt: now, isPlaying: st.isPlaying, duration: st.duration }
      : { ...cur!, duration: st.duration },
  })

  applyRemote(() => {
    const s = usePlayerStore.getState()
    const patch: Partial<ReturnType<typeof usePlayerStore.getState>> = {}
    if (r.kind === 'device') {
      if (now - localAt.track > LOCAL_WINS_MS && st.song) {
        const songs = [st.song, ...(st.queuePreview ?? [])].map(presenceSongToSong)
        if (
          s.queue[s.queueIndex]?.id !== st.song.id ||
          s.queue[s.queueIndex + 1]?.id !== songs[1]?.id
        ) {
          patch.queue = songs
          patch.originalQueue = songs
          patch.queueIndex = 0
          patch.duration = st.song.duration ?? 0
          patch.scrobbled = true
        }
      }
      if (now - localAt.shuffle > LOCAL_WINS_MS && st.shuffle !== s.shuffle) {
        patch.shuffle = st.shuffle
      }
    } else if (now - localAt.track > LOCAL_WINS_MS && st.song && typeof st.queueIndex === 'number') {
      let li = sentOffset + st.queueIndex
      const at = s.queue[li]
      if (at && at.id !== st.song.id && sameRecording(at, st.song)) {
        // The server swapped a stale id (library rescan) — keep our copy in step
        const healed = { ...at, ...presenceSongToSong(st.song) }
        patch.queue = s.queue.map((song, i) => (i === li ? healed : song))
      } else if (at?.id !== st.song.id) {
        li = s.queue.findIndex((song) => song.id === st.song!.id)
      }
      if (li >= 0 && li !== s.queueIndex) {
        patch.queueIndex = li
        patch.currentTime = 0
        patch.duration = s.queue[li].duration ?? 0
        patch.scrobbled = true
      }
    }
    if (now - localAt.playing > LOCAL_WINS_MS && st.isPlaying !== s.isPlaying) {
      patch.isPlaying = st.isPlaying
    }
    if (now - localAt.volume > LOCAL_WINS_MS) {
      if (Math.abs(st.volume - s.volume) > 0.005) patch.volume = st.volume
      if (st.muted !== s.muted) patch.muted = st.muted
    }
    if (now - localAt.repeat > LOCAL_WINS_MS && st.repeat !== s.repeat) {
      patch.repeat = st.repeat
    }
    if (Object.keys(patch).length) usePlayerStore.setState(patch)
  })
}

function startLoop() {
  stopLoop()
  void pollOnce()
  pollTimer = window.setInterval(() => void pollOnce(), POLL_MS)
}

function stopLoop() {
  if (pollTimer != null) window.clearInterval(pollTimer)
  pollTimer = null
  if (queueTimer != null) window.clearTimeout(queueTimer)
  queueTimer = null
}

function activate(renderer: ActiveRenderer, remote: RemoteClock) {
  const s = usePlayerStore.getState()
  localVolume ??= { volume: s.volume, muted: s.muted }
  useOutputStore.setState({ renderer, connecting: null, remote })
  try {
    localStorage.setItem(ACTIVE_KEY, JSON.stringify(renderer))
  } catch {
    /* ignore */
  }
  startLoop()
}

function deactivate() {
  stopLoop()
  remoteSongId = null
  useOutputStore.setState({ renderer: null, remote: null, connecting: null })
  try {
    localStorage.removeItem(ACTIVE_KEY)
  } catch {
    /* ignore */
  }
  if (localVolume) {
    const restore = localVolume
    localVolume = null
    applyRemote(() => usePlayerStore.setState(restore))
  }
}

let recovering = false

/**
 * The server forgot the session (restart, idle release). If nobody else holds
 * the receiver, hand it the queue again at the same spot instead of dropping it.
 */
async function recover(r: ActiveRenderer): Promise<boolean> {
  if (r.kind === 'device') return false
  try {
    const list = await listRenderers()
    if (list.find((x) => x.id === r.id)?.session) return false
    const s = usePlayerStore.getState()
    const { start, songs, index } = queuePayload()
    if (!songs.length) return false
    const res = await startRendererSession(r.id, {
      songs,
      index,
      startTime: rendererTime(),
      playing: s.isPlaying,
      repeat: s.repeat,
      join: 'prefer',
    })
    if (useOutputStore.getState().renderer?.id !== r.id) return true
    if (res.deviceId !== r.deviceId) {
      useOutputStore.setState({ renderer: { ...r, deviceId: res.deviceId } })
    }
    if (res.joined && res.state?.song) {
      useOutputStore.setState({ remote: clockFrom(res.state) })
      followJoined(res.state, start)
      return true
    }
    sentOffset = start
    remoteSongId = songs[index]?.id ?? null
    localAt.track = Date.now()
    return true
  } catch {
    return false
  }
}

/** Session vanished (idle release, another user took the receiver) */
function lost() {
  const r = useOutputStore.getState().renderer
  if (!r || recovering) return
  recovering = true
  void recover(r)
    .then((ok) => {
      if (!ok && useOutputStore.getState().renderer?.id === r.id) drop(r)
    })
    .finally(() => {
      recovering = false
    })
}

function drop(r: ActiveRenderer) {
  const t = rendererTime()
  const s = usePlayerStore.getState()
  const song = s.queue[s.queueIndex]
  if (song) setRestoreTime(song.id, t)
  deactivate()
  applyRemote(() => usePlayerStore.setState({ isPlaying: false, currentTime: t }))
  toast(r.kind === 'device' ? `Lost connection to ${r.name}` : `Stopped playing on ${r.name}`)
}

/** Hand the current queue + position to a receiver */
export async function castTo(renderer: Renderer) {
  const s = usePlayerStore.getState()
  if (s.queueIndex < 0 || !s.queue.length) {
    toast('Play something first, then pick a receiver')
    return
  }
  const current = useOutputStore.getState().renderer
  if (current?.id === renderer.id) return
  if (current) await returnToPhone({ keepPlaying: false })

  useOutputStore.setState({ connecting: renderer.id })
  const startTime = getClockTime() || s.currentTime
  try {
    const { start, songs, index } = queuePayload()
    const res = await startRendererSession(renderer.id, {
      songs,
      index,
      startTime,
      playing: true,
      repeat: s.repeat,
      join: 'prefer',
    })
    const target: ActiveRenderer = {
      id: renderer.id,
      name: renderer.name,
      model: renderer.model,
      deviceId: res.deviceId,
    }
    if (res.joined && res.state?.song) {
      activate(target, clockFrom(res.state))
      followJoined(res.state, start)
      return
    }
    sentOffset = start
    localAt.track = Date.now()
    remoteSongId = songs[index]?.id ?? null
    activate(target, {
      currentTime: startTime,
      receivedAt: Date.now(),
      isPlaying: true,
      duration: res.state?.duration || s.queue[s.queueIndex]?.duration || 0,
    })
    applyRemote(() => usePlayerStore.setState({ isPlaying: true }))
  } catch (err) {
    useOutputStore.setState({ connecting: null })
    toast(err instanceof Error ? err.message : `Couldn't reach ${renderer.name}`)
  }
}

/**
 * Stop the receiver / Apple TV and continue on this device at the same spot.
 */
export async function returnToPhone(opts: { keepPlaying?: boolean } = {}) {
  const r = useOutputStore.getState().renderer
  if (!r) return
  const t = rendererTime()
  const s = usePlayerStore.getState()
  const song = s.queue[s.queueIndex]
  if (song) setRestoreTime(song.id, t)
  if (r.kind === 'device') {
    void sendPresenceCommand(r.deviceId, 'pause').catch(() => {})
    deactivate()
    applyRemote(() =>
      usePlayerStore.setState({
        isPlaying: Boolean(opts.keepPlaying),
        currentTime: t,
      }),
    )
    publishClock(t)
    return
  }
  deactivate()
  applyRemote(() =>
    usePlayerStore.setState({ isPlaying: Boolean(opts.keepPlaying), currentTime: t }),
  )
  publishClock(t)
  await stopRendererSession(r.id).catch(() => {})
}

/** Hand the current queue to another Cirrus player (Apple TV). */
export async function castToDevice(device: PresenceDevice) {
  const s = usePlayerStore.getState()
  if (s.queueIndex < 0 || !s.queue.length) {
    toast('Play something first, then pick a receiver')
    return
  }
  const current = useOutputStore.getState().renderer
  if (current?.deviceId === device.deviceId && current.ownsQueue) return
  if (current) await returnToPhone({ keepPlaying: false })

  useOutputStore.setState({ connecting: device.deviceId })
  const startTime = getClockTime() || s.currentTime
  try {
    const { start, songs, index } = queuePayload()
    await castToPresenceDevice(device.deviceId, {
      songs,
      index,
      startTime,
      playing: true,
      repeat: s.repeat,
      shuffle: s.shuffle,
    })
    sentOffset = start
    localAt.track = Date.now()
    remoteSongId = songs[index]?.id ?? null
    const target: ActiveRenderer = {
      id: device.deviceId,
      name: device.name,
      model: device.platform,
      deviceId: device.deviceId,
      kind: 'device',
      ownsQueue: true,
    }
    activate(target, {
      currentTime: startTime,
      receivedAt: Date.now(),
      isPlaying: true,
      duration: s.queue[s.queueIndex]?.duration || 0,
    })
    applyRemote(() => usePlayerStore.setState({ isPlaying: true }))
  } catch (err) {
    useOutputStore.setState({ connecting: null })
    toast(err instanceof Error ? err.message : `Couldn't reach ${device.name}`)
  }
}

/** Mirror a player that is already going (receiver or another device) without touching its queue */
async function attach(target: ActiveRenderer) {
  const { device, ageMs } = await getRendererDevice(target.deviceId)
  const st = device.state
  if (!st?.song) throw new Error(`Nothing is playing on ${target.name}`)
  const s = usePlayerStore.getState()
  const li =
    target.kind === 'device' ? -1 : s.queue.findIndex((song) => song.id === st.song!.id)
  sentOffset = li >= 0 ? li - (st.queueIndex ?? 0) : -(st.queueIndex ?? 0)
  remoteSongId = st.song.id
  localAt.track = 0
  // Activate before touching isPlaying so PlayerBar never starts local audio
  activate(target, {
    currentTime: st.isPlaying ? st.currentTime + ageMs / 1000 : st.currentTime,
    receivedAt: Date.now(),
    isPlaying: st.isPlaying,
    duration: st.duration,
  })
  applyRemote(() => {
    if (li >= 0) {
      usePlayerStore.setState({ queueIndex: li, isPlaying: st.isPlaying })
    } else {
      const songs = [st.song!, ...(st.queuePreview ?? [])].map(presenceSongToSong)
      usePlayerStore.setState({
        queue: songs,
        originalQueue: songs,
        queueIndex: 0,
        duration: st.song!.duration ?? 0,
        isPlaying: st.isPlaying,
        shuffle: st.shuffle,
        repeat: st.repeat,
        scrobbled: true,
      })
    }
  })
}

/** Use this app's player as the remote for another device or a receiver started elsewhere */
export async function controlDevice(target: ActiveRenderer) {
  const current = useOutputStore.getState().renderer
  if (current?.deviceId === target.deviceId) return
  if (current) await returnToPhone({ keepPlaying: false })
  useOutputStore.setState({ connecting: target.id })
  try {
    await attach(target)
  } catch (err) {
    useOutputStore.setState({ connecting: null })
    toast(err instanceof Error ? err.message : `Couldn't reach ${target.name}`)
  }
}

/** The server lost the session but the receiver is still playing our stream — pick it up as-is */
async function rejoin(r: ActiveRenderer): Promise<boolean> {
  const s = usePlayerStore.getState()
  const { start, songs, index } = queuePayload()
  if (!songs.length) return false
  try {
    const res = await startRendererSession(r.id, {
      songs,
      index,
      repeat: s.repeat,
      join: 'require',
    })
    if (!res.state?.song || isCasting()) return Boolean(res.state?.song)
    activate({ ...r, deviceId: res.deviceId }, clockFrom(res.state))
    followJoined(res.state, start)
    return true
  } catch {
    return false
  }
}

/** Re-attach to a receiver that kept playing while the app was closed */
async function reattach() {
  let saved: ActiveRenderer | null = null
  try {
    const raw = localStorage.getItem(ACTIVE_KEY)
    saved = raw ? (JSON.parse(raw) as ActiveRenderer) : null
  } catch {
    saved = null
  }
  if (!saved?.deviceId) return
  try {
    await attach(saved)
  } catch {
    if (saved.kind !== 'device' && (await rejoin(saved))) return
    try {
      localStorage.removeItem(ACTIVE_KEY)
    } catch {
      /* ignore */
    }
  }
}

export function initRendererOutput() {
  if (initialized || typeof window === 'undefined') return
  initialized = true
  usePlayerStore.subscribe(onPlayerChange)
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && isCasting()) void pollOnce()
  })
  void reattach()
}
