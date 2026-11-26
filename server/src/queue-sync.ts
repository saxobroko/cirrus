/**
 * Durable per-user playback queue — shared across devices signed into the
 * same Cirrus account. Separate from presence (live remote control) and
 * prefs so large queues don't bloat users.json.
 */

import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { DATA_DIR, ensureDataDir } from './db.js'

export type SyncedRepeat = 'off' | 'all' | 'one'

export type SyncedQueueSong = {
  id: string
  title: string
  artist?: string
  artistId?: string
  album?: string
  albumId?: string
  coverArt?: string
  duration?: number
  year?: number
  genre?: string
  userRating?: number
  starred?: string
  explicitStatus?: string
  bitRate?: number
  suffix?: string
  size?: number
  path?: string
}

export type SyncedQueue = {
  updatedAt: string
  deviceId: string
  queue: SyncedQueueSong[]
  queueIndex: number
  currentTime: number
  shuffle: boolean
  repeat: SyncedRepeat
  autoplay: boolean
  queueSource: string | null
  queueSourceLabel: string | null
  queueSourceId: string | null
}

const QUEUE_MAX = 400
const queuesDir = () => join(DATA_DIR, 'queues')

function queuePath(userId: string): string {
  // user ids are UUIDs — keep the filename safe
  const safe = userId.replace(/[^a-zA-Z0-9_-]/g, '_')
  return join(queuesDir(), `${safe}.json`)
}

function ensureQueuesDir() {
  ensureDataDir()
  mkdirSync(queuesDir(), { recursive: true })
}

function clampIndex(index: number, len: number): number {
  if (len <= 0) return -1
  if (!Number.isFinite(index)) return 0
  return Math.max(0, Math.min(Math.floor(index), len - 1))
}

function slimSong(raw: unknown): SyncedQueueSong | null {
  if (!raw || typeof raw !== 'object') return null
  const s = raw as Record<string, unknown>
  if (typeof s.id !== 'string' || !s.id) return null
  const song: SyncedQueueSong = {
    id: s.id,
    title: typeof s.title === 'string' && s.title ? s.title : 'Unknown',
  }
  if (typeof s.artist === 'string') song.artist = s.artist
  if (typeof s.artistId === 'string') song.artistId = s.artistId
  if (typeof s.album === 'string') song.album = s.album
  if (typeof s.albumId === 'string') song.albumId = s.albumId
  if (typeof s.coverArt === 'string') song.coverArt = s.coverArt
  if (typeof s.duration === 'number' && Number.isFinite(s.duration)) {
    song.duration = s.duration
  }
  if (typeof s.year === 'number' && Number.isFinite(s.year)) song.year = s.year
  if (typeof s.genre === 'string') song.genre = s.genre
  if (typeof s.userRating === 'number' && Number.isFinite(s.userRating)) {
    song.userRating = s.userRating
  }
  if (typeof s.starred === 'string') song.starred = s.starred
  if (typeof s.explicitStatus === 'string') song.explicitStatus = s.explicitStatus
  if (typeof s.bitRate === 'number' && Number.isFinite(s.bitRate)) {
    song.bitRate = s.bitRate
  }
  if (typeof s.suffix === 'string') song.suffix = s.suffix
  if (typeof s.size === 'number' && Number.isFinite(s.size)) song.size = s.size
  if (typeof s.path === 'string') song.path = s.path
  return song
}

export function normalizeSyncedQueue(raw: unknown): SyncedQueue | null {
  if (!raw || typeof raw !== 'object') return null
  const body = raw as Record<string, unknown>
  if (!Array.isArray(body.queue)) return null
  const queue = body.queue
    .map(slimSong)
    .filter((s): s is SyncedQueueSong => Boolean(s))
    .slice(0, QUEUE_MAX)
  const queueIndex = clampIndex(
    typeof body.queueIndex === 'number' ? body.queueIndex : 0,
    queue.length,
  )
  const repeat: SyncedRepeat =
    body.repeat === 'off' || body.repeat === 'one' || body.repeat === 'all'
      ? body.repeat
      : 'all'
  const deviceId =
    typeof body.deviceId === 'string' && body.deviceId.length >= 4
      ? body.deviceId.slice(0, 64)
      : 'unknown'
  const updatedAt =
    typeof body.updatedAt === 'string' && body.updatedAt
      ? body.updatedAt
      : new Date().toISOString()
  const currentTime =
    typeof body.currentTime === 'number' && Number.isFinite(body.currentTime)
      ? Math.max(0, body.currentTime)
      : 0
  return {
    updatedAt,
    deviceId,
    queue,
    queueIndex,
    currentTime,
    shuffle: Boolean(body.shuffle),
    repeat,
    autoplay: Boolean(body.autoplay),
    queueSource: typeof body.queueSource === 'string' ? body.queueSource : null,
    queueSourceLabel:
      typeof body.queueSourceLabel === 'string' ? body.queueSourceLabel : null,
    queueSourceId:
      typeof body.queueSourceId === 'string' ? body.queueSourceId : null,
  }
}

export function readUserQueue(userId: string): SyncedQueue | null {
  const path = queuePath(userId)
  if (!existsSync(path)) return null
  try {
    const raw = JSON.parse(readFileSync(path, 'utf8')) as unknown
    return normalizeSyncedQueue(raw)
  } catch (err) {
    console.warn('[cirrus] queue sync read failed', userId, err)
    return null
  }
}

export function writeUserQueue(userId: string, queue: SyncedQueue): SyncedQueue {
  ensureQueuesDir()
  const path = queuePath(userId)
  const tmp = `${path}.tmp`
  const payload = JSON.stringify(queue)
  writeFileSync(tmp, payload, { mode: 0o600 })
  renameSync(tmp, path)
  return queue
}

/**
 * Last-write-wins by updatedAt. Rejects stale clients so a sleeping phone
 * doesn't overwrite a fresher queue from the car / living-room remote.
 */
export function putUserQueue(
  userId: string,
  incoming: SyncedQueue,
): { queue: SyncedQueue; accepted: boolean } {
  const existing = readUserQueue(userId)
  if (
    existing &&
    Date.parse(existing.updatedAt) > Date.parse(incoming.updatedAt)
  ) {
    return { queue: existing, accepted: false }
  }
  // Empty queue clears the shared state
  if (!incoming.queue.length) {
    deleteUserQueue(userId)
    return { queue: incoming, accepted: true }
  }
  return { queue: writeUserQueue(userId, incoming), accepted: true }
}

export function deleteUserQueue(userId: string): boolean {
  const path = queuePath(userId)
  if (!existsSync(path)) return false
  try {
    unlinkSync(path)
    return true
  } catch {
    return false
  }
}
