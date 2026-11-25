/**
 * Durable cross-device queue sync via the Cirrus account.
 * Distinct from presence (live remote control) — this keeps the same queue
 * when you move from car → bedroom AVR on another device.
 */

import {
  clearSyncedQueue,
  fetchSyncedQueue,
  saveSyncedQueue,
  songToSynced,
  type SyncedQueuePayload,
} from '../api/queue-sync'
import { getToken } from '../api/account'
import { presenceSongToSong } from '../api/presence'
import {
  getLocalSessionUpdatedAt,
  setRestoreTime,
  usePlayerStore,
  type QueueSource,
  type RepeatMode,
} from '../stores/player'
import { usePrefsStore } from '../stores/prefs'
import { isDirectMode } from './connection-mode'
import { getDeviceId } from './presence-sync'

const QUEUE_MAX = 400
const PUSH_DEBOUNCE_MS = 700
const POSITION_PUSH_MS = 12_000
const PULL_INTERVAL_MS = 20_000

let started = false
let applying = false
let pushTimer: ReturnType<typeof setTimeout> | null = null
let positionTimer: ReturnType<typeof setInterval> | null = null
let pullTimer: ReturnType<typeof setInterval> | null = null
let unsubStore: (() => void) | null = null
let unsubPrefs: (() => void) | null = null
/** Last server/local revision we know about (ISO) */
let lastKnownUpdatedAt = ''
/** Avoid echo-applying our own writes */
let lastPushedUpdatedAt = ''
let lastQueueSig = ''
let visibilityHandler: (() => void) | null = null

function syncEnabled(): boolean {
  if (isDirectMode() || !getToken()) return false
  return usePrefsStore.getState().queueSyncEnabled !== false
}

function parseQueueSource(raw: unknown): QueueSource {
  switch (raw) {
    case 'album':
    case 'playlist':
    case 'radio':
    case 'search':
    case 'likes':
    case 'manual':
    case 'autoplay':
      return raw
    default:
      return null
  }
}

function parseRepeat(raw: unknown): RepeatMode {
  return raw === 'off' || raw === 'one' || raw === 'all' ? raw : 'all'
}

function buildPayload(): SyncedQueuePayload | null {
  const s = usePlayerStore.getState()
  if (s.queueIndex < 0 || !s.queue.length) {
    return {
      updatedAt: new Date().toISOString(),
      deviceId: getDeviceId(),
      queue: [],
      queueIndex: -1,
      currentTime: 0,
      shuffle: s.shuffle,
      repeat: s.repeat,
      autoplay: false,
      queueSource: null,
      queueSourceLabel: null,
      queueSourceId: null,
    }
  }
  const capped = s.queue.slice(0, QUEUE_MAX)
  const index = Math.min(s.queueIndex, capped.length - 1)
  return {
    updatedAt: new Date().toISOString(),
    deviceId: getDeviceId(),
    queue: capped.map(songToSynced),
    queueIndex: index,
    currentTime: Math.max(0, s.currentTime || 0),
    shuffle: s.shuffle,
    repeat: s.repeat,
    autoplay: s.autoplay,
    queueSource: s.queueSource,
    queueSourceLabel: s.queueSourceLabel,
    queueSourceId: s.queueSourceId,
  }
}

function queueFingerprint(s: {
  queue: { id?: string }[]
  queueIndex: number
  shuffle: boolean
  repeat: RepeatMode
  autoplay: boolean
  queueSource: QueueSource
  queueSourceLabel: string | null
  queueSourceId: string | null
}): string {
  const cur = s.queue[s.queueIndex]?.id ?? ''
  const head = s.queue
    .slice(0, 8)
    .map((t) => t.id)
    .join(',')
  const tail = s.queue
    .slice(Math.max(0, s.queue.length - 4))
    .map((t) => t.id)
    .join(',')
  return [
    s.queue.length,
    s.queueIndex,
    cur,
    head,
    tail,
    s.shuffle,
    s.repeat,
    s.autoplay,
    s.queueSource,
    s.queueSourceLabel,
    s.queueSourceId,
  ].join('|')
}

/**
 * While this device is actively playing, never adopt another device's queue.
 * Two clients both position-pushing (~12s) used to stale-push each other and
 * yank mid-song (LAN Mac + phone via tunnel is a common case).
 */
function deferRemoteWhilePlaying(
  payload: SyncedQueuePayload,
  reason: string,
  remoteTrackId: string | undefined,
): boolean {
  const local = usePlayerStore.getState()
  if (!local.isPlaying || !local.queue.length || local.queueIndex < 0) {
    return false
  }
  const localTrackId = local.queue[local.queueIndex]?.id
  if (remoteTrackId && localTrackId && remoteTrackId === localTrackId) {
    // Same track — acknowledge the remote clock but don't seek/jump
    lastKnownUpdatedAt = payload.updatedAt
    return true
  }
  console.debug(
    '[cirrus] queue sync deferred (playing)',
    reason,
    payload.deviceId,
    { local: localTrackId, remote: remoteTrackId },
  )
  // Acknowledge so we don't keep re-applying; reclaim server with our queue
  lastKnownUpdatedAt = payload.updatedAt
  schedulePush()
  return true
}

function applyRemote(payload: SyncedQueuePayload, reason: string) {
  if (!payload.queue.length) {
    // Remote cleared — only wipe if we aren't mid-play with a local queue
    const local = usePlayerStore.getState()
    if (local.isPlaying && local.queue.length) return
    applying = true
    try {
      usePlayerStore.getState().clearQueue()
      lastKnownUpdatedAt = payload.updatedAt
    } finally {
      applying = false
    }
    return
  }

  const songs = payload.queue.map(presenceSongToSong)
  const index = Math.max(
    0,
    Math.min(payload.queueIndex, songs.length - 1),
  )
  const song = songs[index]
  if (deferRemoteWhilePlaying(payload, reason, song?.id)) return

  const local = usePlayerStore.getState()
  const sameTrack = local.queue[local.queueIndex]?.id === song?.id
  const startTime = Math.max(0, Number(payload.currentTime) || 0)

  applying = true
  try {
    usePlayerStore.setState({
      queue: songs,
      originalQueue: songs,
      queueIndex: index,
      // Never auto-start on another device — user hits play / casts to AVR
      isPlaying: sameTrack ? local.isPlaying : false,
      currentTime: startTime,
      duration: song?.duration ?? 0,
      shuffle: Boolean(payload.shuffle),
      repeat: parseRepeat(payload.repeat),
      scrobbled: sameTrack ? local.scrobbled : false,
      autoplay: Boolean(payload.autoplay),
      queueSource: parseQueueSource(payload.queueSource),
      queueSourceLabel: payload.queueSourceLabel ?? null,
      queueSourceId: payload.queueSourceId ?? null,
      seekToken:
        sameTrack && Math.abs(local.currentTime - startTime) < 2
          ? local.seekToken
          : local.seekToken + 1,
    })
    if (song && (!sameTrack || Math.abs(local.currentTime - startTime) >= 2)) {
      setRestoreTime(song.id, startTime)
    }
    lastKnownUpdatedAt = payload.updatedAt
    lastQueueSig = queueFingerprint(usePlayerStore.getState())
    console.debug('[cirrus] queue sync applied', reason, payload.deviceId)
  } finally {
    applying = false
  }
}

function shouldApply(payload: SyncedQueuePayload): boolean {
  if (!syncEnabled()) return false
  if (payload.deviceId === getDeviceId() && payload.updatedAt === lastPushedUpdatedAt) {
    return false
  }
  if (!lastKnownUpdatedAt) return true
  const remote = Date.parse(payload.updatedAt)
  const known = Date.parse(lastKnownUpdatedAt)
  if (!Number.isFinite(remote)) return false
  if (!Number.isFinite(known)) return true
  return remote > known
}

async function pullFromServer(reason: string) {
  if (!syncEnabled()) return
  try {
    const remote = await fetchSyncedQueue()
    if (!remote) return
    if (!shouldApply(remote)) {
      if (Date.parse(remote.updatedAt) >= Date.parse(lastKnownUpdatedAt || '0')) {
        lastKnownUpdatedAt = remote.updatedAt
      }
      return
    }
    applyRemote(remote, reason)
  } catch (err) {
    console.warn('[cirrus] queue sync pull failed', err)
  }
}

async function pushToServer(forceEmpty = false) {
  if (!syncEnabled() || applying) return
  const payload = buildPayload()
  if (!payload) return
  if (!forceEmpty && !payload.queue.length && !lastKnownUpdatedAt) return

  try {
    const result = await saveSyncedQueue(payload)
    if (result.ok) {
      lastPushedUpdatedAt = result.queue.updatedAt
      lastKnownUpdatedAt = result.queue.updatedAt
      return
    }
    if (result.stale) {
      // Server has a newer queue — adopt it
      lastPushedUpdatedAt = ''
      if (shouldApply(result.queue) || Date.parse(result.queue.updatedAt) > Date.parse(lastKnownUpdatedAt || '0')) {
        applyRemote(result.queue, 'stale-push')
      }
      return
    }
    console.warn('[cirrus] queue sync push failed', result.error)
  } catch (err) {
    console.warn('[cirrus] queue sync push failed', err)
  }
}

function schedulePush() {
  if (!syncEnabled() || applying) return
  if (pushTimer != null) clearTimeout(pushTimer)
  pushTimer = setTimeout(() => {
    pushTimer = null
    void pushToServer()
  }, PUSH_DEBOUNCE_MS)
}

function onStoreChange() {
  if (applying || !syncEnabled()) return
  const s = usePlayerStore.getState()
  const sig = queueFingerprint(s)
  if (sig === lastQueueSig) return
  lastQueueSig = sig
  // Bump local clock so our push wins over older remotes
  schedulePush()
}

function onPrefsChange() {
  const on = syncEnabled()
  if (on && started) {
    void pullFromServer('prefs-on').then(() => {
      // If server empty, publish what we have
      if (!lastKnownUpdatedAt) void pushToServer(true)
    })
  }
}

export async function startQueueSync(): Promise<void> {
  if (started) return
  if (isDirectMode() || !getToken()) return
  started = true
  lastQueueSig = queueFingerprint(usePlayerStore.getState())

  unsubStore = usePlayerStore.subscribe(onStoreChange)
  unsubPrefs = usePrefsStore.subscribe((s, prev) => {
    if (s.queueSyncEnabled !== prev.queueSyncEnabled) onPrefsChange()
  })

  visibilityHandler = () => {
    if (document.visibilityState !== 'visible') return
    // Same guard as poll — foregrounding must not steal an active session
    if (usePlayerStore.getState().isPlaying) return
    void pullFromServer('visible')
  }
  document.addEventListener('visibilitychange', visibilityHandler)

  positionTimer = setInterval(() => {
    if (!syncEnabled() || applying) return
    const s = usePlayerStore.getState()
    if (!s.isPlaying || s.queueIndex < 0) return
    void pushToServer()
  }, POSITION_PUSH_MS)

  pullTimer = setInterval(() => {
    // Don't yank the queue out from under active local playback unless idle
    const s = usePlayerStore.getState()
    if (s.isPlaying) return
    void pullFromServer('poll')
  }, PULL_INTERVAL_MS)

  if (syncEnabled()) {
    await bootstrapFromServer()
  }
}

/**
 * First sync after launch: prefer whichever side is newer so a stale
 * tablet session doesn't clobber the car, and an offline phone doesn't
 * lose its local queue to yesterday's server copy.
 */
async function bootstrapFromServer() {
  let remote: SyncedQueuePayload | null = null
  try {
    remote = await fetchSyncedQueue()
  } catch (err) {
    console.warn('[cirrus] queue sync bootstrap failed', err)
    return
  }

  const local = usePlayerStore.getState()
  const localAt = getLocalSessionUpdatedAt()
  const localMs = localAt ? Date.parse(localAt) : 0
  const remoteMs = remote ? Date.parse(remote.updatedAt) : 0

  if (!remote || !remote.queue.length) {
    if (local.queue.length) void pushToServer(true)
    return
  }

  const localEmpty = !local.queue.length
  const remoteNewer =
    Number.isFinite(remoteMs) && (!localMs || remoteMs > localMs)

  if (localEmpty || remoteNewer) {
    if (shouldApply(remote)) applyRemote(remote, 'bootstrap')
    return
  }

  // Local session is fresher — publish it
  lastKnownUpdatedAt = remote.updatedAt
  void pushToServer(true)
}

export function stopQueueSync() {
  started = false
  if (pushTimer != null) clearTimeout(pushTimer)
  pushTimer = null
  if (positionTimer != null) clearInterval(positionTimer)
  positionTimer = null
  if (pullTimer != null) clearInterval(pullTimer)
  pullTimer = null
  unsubStore?.()
  unsubStore = null
  unsubPrefs?.()
  unsubPrefs = null
  if (visibilityHandler) {
    document.removeEventListener('visibilitychange', visibilityHandler)
    visibilityHandler = null
  }
}

/** Toggle sync and optionally flush / abandon the cloud copy. */
export async function setQueueSyncEnabled(enabled: boolean): Promise<void> {
  usePrefsStore.getState().setQueueSyncEnabled(enabled)
  if (!enabled) return
  if (!started) await startQueueSync()
  else {
    await pullFromServer('enable')
    void pushToServer(true)
  }
}

export async function flushQueueSync(): Promise<void> {
  if (!syncEnabled()) return
  await pushToServer(true)
}

export async function wipeSyncedQueue(): Promise<void> {
  try {
    await clearSyncedQueue()
    lastKnownUpdatedAt = ''
    lastPushedUpdatedAt = ''
  } catch (err) {
    console.warn('[cirrus] queue sync wipe failed', err)
  }
}
