/**
 * In-memory player presence for remote now-playing / lyricstage displays.
 *
 * ## Stable read-only contract (for lyricstage and similar consumers)
 *
 * `PresencePlaybackState` is the public snapshot shape. Lyric clients need:
 * - `song.id`, `song.title`, `song.artist`, `song.album`, `song.duration`
 * - `currentTime`, `isPlaying`, `duration`, `updatedAt`
 *
 * Interpolate position while playing:
 *   `t = currentTime + (Date.now() - updatedAt) / 1000`
 *
 * Endpoints:
 * - `GET  /api/presence` — list devices for the signed-in user
 * - `GET  /api/presence/:deviceId` — latest snapshot
 * - `GET  /api/presence/:deviceId/stream` — SSE of `{ state }` events
 * - `PUT  /api/presence/:deviceId/state` — player heartbeats (auth’d)
 *
 * Command endpoints exist for remote control but are unused by lyricstage.
 */

export type PresencePlatform =
  | 'ios'
  | 'android'
  | 'web'
  | 'tvos'
  | 'renderer'
  | 'unknown'

/** Minimum song fields lyric clients should rely on for LRCLIB / Subsonic lookup. */
export type PresenceSong = {
  id: string
  title: string
  artist?: string
  artistId?: string
  album?: string
  albumId?: string
  coverArt?: string
  /** Track length in seconds — preferred for LRCLIB matching */
  duration?: number
  year?: number
  genre?: string
  userRating?: number
  starred?: string
  explicitStatus?: string
  bitRate?: number
  suffix?: string
  size?: number
  /** Library path — lyric clients use the filename when tags are weak */
  path?: string
}

export type PresencePlaybackState = {
  song: PresenceSong | null
  isPlaying: boolean
  /** Seconds into the track at `updatedAt` */
  currentTime: number
  /** Authoritative duration when known (else fall back to song.duration) */
  duration: number
  volume: number
  muted: boolean
  shuffle: boolean
  repeat: 'off' | 'all' | 'one'
  /**
   * Server-clock ms when `currentTime` was sampled (receipt time if the player
   * didn't send one) — remotes use this to interpolate position
   */
  updatedAt: number
  queuePreview?: PresenceSong[]
  /** Index of `song` in the queue the controller sent (server-driven renderers) */
  queueIndex?: number
}

/** Lyrics as shown on the playing device — remotes mirror these instead of re-looking them up. */
export type PresenceLyrics = {
  songId: string
  synced: boolean
  lines: {
    start?: number
    text: string
    translation?: string
    words?: { text: string; start: number; end: number }[]
  }[]
  updatedAt: number
}

export type PresenceCommandType =
  | 'play'
  | 'pause'
  | 'toggle'
  | 'next'
  | 'prev'
  | 'seek'
  | 'volume'
  | 'mute'
  | 'shuffle'
  | 'repeat'
  | 'rate'
  /** Queue hand-off to another Cirrus player (Apple TV, etc.) */
  | 'cast'

/** Payload for `cast` — phone hands its queue to a presence player. */
export type PresenceCastPayload = {
  songs: PresenceSong[]
  index: number
  startTime: number
  playing: boolean
  repeat: 'off' | 'all' | 'one'
  shuffle: boolean
}

export type PresenceCommand = {
  id: string
  type: PresenceCommandType
  value?: number | boolean | string
  /** Present when `type === 'cast'` */
  cast?: PresenceCastPayload
  createdAt: number
}

export type PresenceDevice = {
  deviceId: string
  userId: string
  name: string
  platform: PresencePlatform
  lastSeen: number
  state: PresencePlaybackState | null
}

type PollWaiter = {
  resolve: (cmds: PresenceCommand[]) => void
  timer: ReturnType<typeof setTimeout>
}

type DeviceInternal = PresenceDevice & {
  lyrics: PresenceLyrics | null
  lyricsListeners: Set<(lyrics: PresenceLyrics | null) => void>
  stateListeners: Set<(state: PresencePlaybackState | null) => void>
  commandListeners: Set<(cmd: PresenceCommand) => void>
  pollWaiters: Set<PollWaiter>
  commandQueue: PresenceCommand[]
}

/** Keep devices around longer — iOS may pause JS briefly between polls */
const DEVICE_TTL_MS = 90_000
const MAX_COMMAND_QUEUE = 32
const SWEEP_MS = 15_000
const MAX_POLL_WAIT_MS = 30_000

const devices = new Map<string, DeviceInternal>()

function key(userId: string, deviceId: string): string {
  return `${userId}:${deviceId}`
}

function publicDevice(d: DeviceInternal): PresenceDevice {
  return {
    deviceId: d.deviceId,
    userId: d.userId,
    name: d.name,
    platform: d.platform,
    lastSeen: d.lastSeen,
    state: d.state,
  }
}

function makeCommandId(): string {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
}

export function registerDevice(input: {
  userId: string
  deviceId: string
  name: string
  platform: PresencePlatform
}): PresenceDevice {
  const k = key(input.userId, input.deviceId)
  const existing = devices.get(k)
  const now = Date.now()
  if (existing) {
    existing.name = input.name || existing.name
    existing.platform = input.platform || existing.platform
    existing.lastSeen = now
    return publicDevice(existing)
  }
  const created: DeviceInternal = {
    deviceId: input.deviceId,
    userId: input.userId,
    name: input.name || 'Cirrus',
    platform: input.platform || 'unknown',
    lastSeen: now,
    state: null,
    lyrics: null,
    lyricsListeners: new Set(),
    stateListeners: new Set(),
    commandListeners: new Set(),
    pollWaiters: new Set(),
    commandQueue: [],
  }
  devices.set(k, created)
  return publicDevice(created)
}

export function touchDevice(userId: string, deviceId: string): boolean {
  const d = devices.get(key(userId, deviceId))
  if (!d) return false
  d.lastSeen = Date.now()
  return true
}

export function updateDeviceState(
  userId: string,
  deviceId: string,
  state: Omit<PresencePlaybackState, 'updatedAt'> & { updatedAt?: number },
): PresenceDevice | null {
  const d = devices.get(key(userId, deviceId))
  if (!d) return null
  const next: PresencePlaybackState = {
    song: state.song,
    isPlaying: Boolean(state.isPlaying),
    currentTime: Number(state.currentTime) || 0,
    duration: Number(state.duration) || 0,
    volume: clamp01(Number(state.volume)),
    muted: Boolean(state.muted),
    shuffle: Boolean(state.shuffle),
    repeat: state.repeat === 'one' || state.repeat === 'off' ? state.repeat : 'all',
    updatedAt: state.updatedAt ?? Date.now(),
    queuePreview: Array.isArray(state.queuePreview)
      ? state.queuePreview.slice(0, 8)
      : undefined,
    queueIndex:
      typeof state.queueIndex === 'number' ? state.queueIndex : undefined,
  }
  d.state = next
  d.lastSeen = Date.now()
  for (const listener of d.stateListeners) {
    try {
      listener(next)
    } catch {
      /* ignore */
    }
  }
  return publicDevice(d)
}

export function updateDeviceLyrics(
  userId: string,
  deviceId: string,
  lyrics: Omit<PresenceLyrics, 'updatedAt'>,
): boolean {
  const d = devices.get(key(userId, deviceId))
  if (!d) return false
  const next: PresenceLyrics = { ...lyrics, updatedAt: Date.now() }
  d.lyrics = next
  d.lastSeen = Date.now()
  for (const listener of d.lyricsListeners) {
    try {
      listener(next)
    } catch {
      /* ignore */
    }
  }
  return true
}

export function subscribeLyrics(
  userId: string,
  deviceId: string,
  listener: (lyrics: PresenceLyrics | null) => void,
): (() => void) | null {
  const d = devices.get(key(userId, deviceId))
  if (!d) return null
  d.lyricsListeners.add(listener)
  if (d.lyrics) listener(d.lyrics)
  return () => {
    d.lyricsListeners.delete(listener)
  }
}

export function listDevices(userId: string): PresenceDevice[] {
  sweepStale()
  const out: PresenceDevice[] = []
  for (const d of devices.values()) {
    if (d.userId === userId) out.push(publicDevice(d))
  }
  out.sort((a, b) => b.lastSeen - a.lastSeen)
  return out
}

export function getDevice(
  userId: string,
  deviceId: string,
): PresenceDevice | null {
  sweepStale()
  const d = devices.get(key(userId, deviceId))
  return d ? publicDevice(d) : null
}

export function removeDevice(userId: string, deviceId: string): boolean {
  const k = key(userId, deviceId)
  const d = devices.get(k)
  if (!d) return false
  for (const listener of d.stateListeners) {
    try {
      listener(null)
    } catch {
      /* ignore */
    }
  }
  for (const waiter of d.pollWaiters) {
    clearTimeout(waiter.timer)
    try {
      waiter.resolve([])
    } catch {
      /* ignore */
    }
  }
  d.pollWaiters.clear()
  devices.delete(k)
  return true
}

function wakePollWaiters(d: DeviceInternal, cmds: PresenceCommand[]) {
  if (!d.pollWaiters.size) return false
  const waiters = [...d.pollWaiters]
  d.pollWaiters.clear()
  for (const w of waiters) {
    clearTimeout(w.timer)
    try {
      w.resolve(cmds)
    } catch {
      /* ignore */
    }
  }
  return true
}

export function enqueueCommand(
  userId: string,
  deviceId: string,
  type: PresenceCommandType,
  value?: number | boolean | string,
  cast?: PresenceCastPayload,
): PresenceCommand | null {
  const d = devices.get(key(userId, deviceId))
  if (!d) return null
  const cmd: PresenceCommand = {
    id: makeCommandId(),
    type,
    value,
    cast,
    createdAt: Date.now(),
  }
  d.lastSeen = Date.now()

  // Prefer waking a long-poll (iOS / Capacitor) — most reliable path
  if (wakePollWaiters(d, [cmd])) {
    return cmd
  }

  if (d.commandListeners.size > 0) {
    for (const listener of d.commandListeners) {
      try {
        listener(cmd)
      } catch {
        /* ignore */
      }
    }
    return cmd
  }

  d.commandQueue.push(cmd)
  if (d.commandQueue.length > MAX_COMMAND_QUEUE) {
    d.commandQueue.splice(0, d.commandQueue.length - MAX_COMMAND_QUEUE)
  }
  return cmd
}

/** Hand a queue to another Cirrus player (Apple TV). */
export function enqueueCast(
  userId: string,
  deviceId: string,
  cast: PresenceCastPayload,
): PresenceCommand | null {
  return enqueueCommand(userId, deviceId, 'cast', undefined, cast)
}

/**
 * Long-poll for remote commands. Used by the iOS/Android player because
 * EventSource + CapacitorHttp cannot stream SSE reliably.
 */
export function pollCommands(
  userId: string,
  deviceId: string,
  waitMs = 25_000,
): Promise<PresenceCommand[]> {
  const d = devices.get(key(userId, deviceId))
  if (!d) return Promise.resolve([])

  d.lastSeen = Date.now()

  if (d.commandQueue.length > 0) {
    return Promise.resolve(d.commandQueue.splice(0, d.commandQueue.length))
  }

  const wait = Math.min(MAX_POLL_WAIT_MS, Math.max(0, waitMs))
  if (wait <= 0) return Promise.resolve([])

  return new Promise((resolve) => {
    const entry: PollWaiter = {
      resolve: (cmds) => resolve(cmds),
      timer: setTimeout(() => {
        d.pollWaiters.delete(entry)
        d.lastSeen = Date.now()
        resolve([])
      }, wait),
    }
    d.pollWaiters.add(entry)
  })
}

export function subscribeState(
  userId: string,
  deviceId: string,
  listener: (state: PresencePlaybackState | null) => void,
): (() => void) | null {
  const d = devices.get(key(userId, deviceId))
  if (!d) return null
  d.stateListeners.add(listener)
  // Immediate snapshot
  listener(d.state)
  return () => {
    d.stateListeners.delete(listener)
  }
}

export function subscribeCommands(
  userId: string,
  deviceId: string,
  listener: (cmd: PresenceCommand) => void,
): (() => void) | null {
  const d = devices.get(key(userId, deviceId))
  if (!d) return null
  d.commandListeners.add(listener)
  // Drain queued commands to the new subscriber
  if (d.commandQueue.length) {
    const pending = d.commandQueue.splice(0, d.commandQueue.length)
    for (const cmd of pending) {
      try {
        listener(cmd)
      } catch {
        /* ignore */
      }
    }
  }
  return () => {
    d.commandListeners.delete(listener)
  }
}

function clamp01(n: number): number {
  if (!Number.isFinite(n)) return 0.8
  return Math.min(1, Math.max(0, n))
}

function sweepStale() {
  const cutoff = Date.now() - DEVICE_TTL_MS
  for (const [k, d] of devices) {
    if (d.lastSeen < cutoff) {
      for (const listener of d.stateListeners) {
        try {
          listener(null)
        } catch {
          /* ignore */
        }
      }
      for (const waiter of d.pollWaiters) {
        clearTimeout(waiter.timer)
        try {
          waiter.resolve([])
        } catch {
          /* ignore */
        }
      }
      devices.delete(k)
    }
  }
}

let sweepTimer: ReturnType<typeof setInterval> | null = null

export function startPresenceSweeper() {
  if (sweepTimer) return
  sweepTimer = setInterval(sweepStale, SWEEP_MS)
  if (typeof sweepTimer === 'object' && 'unref' in sweepTimer) {
    sweepTimer.unref()
  }
}
