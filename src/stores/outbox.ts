/**
 * Server writes made while the server couldn't be reached — plays (scrobbles)
 * and likes — kept on the device and sent once it answers again.
 */

import { create } from 'zustand'
import { persist } from 'zustand/middleware'
import type { ServerConfig, Song } from '../api/types'
import { scrobble, star, unstar } from '../api/subsonic'
import { isNetworkError, isOffline } from '../lib/network'

export type OutboxStatus = 'pending' | 'syncing' | 'failed'

interface OutboxItemBase {
  uid: string
  server: string
  id: string
  title?: string
  artist?: string
  createdAt: number
  attempts: number
  status: OutboxStatus
  lastError?: string
  /** Earliest retry after a transient server error (ms) */
  nextAttemptAt?: number
}

export type OutboxItem = OutboxItemBase &
  (
    | { kind: 'scrobble'; time: number }
    | { kind: 'star'; song: Song }
    | { kind: 'unstar' }
  )

export type OutboxKind = OutboxItem['kind']

export interface SyncedEntry {
  uid: string
  kind: OutboxKind
  server: string
  id: string
  title?: string
  artist?: string
  createdAt: number
  syncedAt: number
}

/** Past this, the oldest plays are dropped */
const MAX_ITEMS = 1000
const MAX_HISTORY = 100
/** Transient failures past this many attempts stop retrying on their own */
const MAX_ATTEMPTS = 8
const BACKOFF_BASE_MS = 30_000
const BACKOFF_MAX_MS = 60 * 60_000

const TRANSIENT_ERROR =
  /HTTP (5\d\d|408|429|401|403)|wrong username|password|not authori[sz]ed|token|cloudflare|zero trust|HTML instead|invalid JSON|empty response|invalid subsonic response/i

export function outboxServerKey(config: ServerConfig): string {
  return `${config.url}|${config.username}`
}

function newUid(): string {
  try {
    return crypto.randomUUID()
  } catch {
    return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
  }
}

function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message
  return typeof err === 'string' ? err : 'Unknown error'
}

function backoffMs(attempts: number): number {
  return Math.min(BACKOFF_BASE_MS * 2 ** Math.max(0, attempts - 1), BACKOFF_MAX_MS)
}

function songMeta(song: Song | undefined): Pick<OutboxItemBase, 'title' | 'artist'> {
  if (!song) return {}
  return { title: song.title, artist: song.artist }
}

/** Items saved before status tracking, or left mid-request by a closed app */
function normalizeItem(raw: unknown): OutboxItem | null {
  if (!raw || typeof raw !== 'object') return null
  const it = raw as Partial<OutboxItem> & { kind?: string; time?: number; song?: Song }
  if (!it.kind || !it.id || !it.server) return null
  const base: OutboxItemBase = {
    uid: it.uid || newUid(),
    server: it.server,
    id: it.id,
    title: it.title ?? it.song?.title,
    artist: it.artist ?? it.song?.artist,
    createdAt: it.createdAt ?? (it.kind === 'scrobble' && it.time ? it.time : Date.now()),
    attempts: it.attempts ?? 0,
    status: it.status === 'failed' ? 'failed' : 'pending',
    lastError: it.lastError,
    nextAttemptAt: it.nextAttemptAt,
  }
  if (it.kind === 'scrobble') return { ...base, kind: 'scrobble', time: it.time ?? base.createdAt }
  if (it.kind === 'star' && it.song) return { ...base, kind: 'star', song: it.song }
  if (it.kind === 'unstar') return { ...base, kind: 'unstar' }
  return null
}

let retryTimer: ReturnType<typeof setTimeout> | null = null
let lastConfig: ServerConfig | null = null

interface OutboxState {
  items: OutboxItem[]
  history: SyncedEntry[]
  flushing: boolean
  lastFlushAt: number | null

  addScrobble: (config: ServerConfig, id: string, time: number, song?: Song) => void
  /**
   * Record a like/unlike the server didn't get. A pending opposite action for the
   * same song is cancelled instead, since the server never saw it.
   */
  addStar: (config: ServerConfig, song: Song, liked: boolean) => void
  /** Drop a pending like/unlike for `id`; true when there was one */
  cancelStar: (config: ServerConfig, id: string) => boolean
  /** Send everything due for this server; `force` ignores retry backoff */
  flush: (config: ServerConfig, opts?: { force?: boolean }) => Promise<void>
  /** Put failed items (all, or one) back in the queue */
  retryFailed: (uid?: string) => void
  discard: (uid: string) => void
  clearHistory: () => void
}

export const useOutboxStore = create<OutboxState>()(
  persist(
    (set, get) => {
      const patchItem = (uid: string, patch: Partial<OutboxItemBase>) =>
        set((s) => ({
          items: s.items.map((it) => (it.uid === uid ? { ...it, ...patch } : it)),
        }))

      const scheduleRetry = (config: ServerConfig) => {
        if (retryTimer) clearTimeout(retryTimer)
        retryTimer = null
        const server = outboxServerKey(config)
        const due = get()
          .items.filter((it) => it.server === server && it.status === 'pending' && it.nextAttemptAt)
          .map((it) => it.nextAttemptAt as number)
        if (!due.length) return
        const delay = Math.max(1000, Math.min(...due) - Date.now())
        retryTimer = setTimeout(() => {
          retryTimer = null
          if (!isOffline()) void get().flush(config)
        }, delay)
      }

      return {
        items: [],
        history: [],
        flushing: false,
        lastFlushAt: null,

        addScrobble: (config, id, time, song) => {
          const item: OutboxItem = {
            kind: 'scrobble',
            uid: newUid(),
            server: outboxServerKey(config),
            id,
            time,
            createdAt: time,
            attempts: 0,
            status: 'pending',
            ...songMeta(song),
          }
          set({ items: [...get().items, item].slice(-MAX_ITEMS) })
        },

        addStar: (config, song, liked) => {
          if (get().cancelStar(config, song.id)) return
          const base: OutboxItemBase = {
            uid: newUid(),
            server: outboxServerKey(config),
            id: song.id,
            createdAt: Date.now(),
            attempts: 0,
            status: 'pending',
            ...songMeta(song),
          }
          const item: OutboxItem = liked
            ? { ...base, kind: 'star', song }
            : { ...base, kind: 'unstar' }
          set({ items: [...get().items, item].slice(-MAX_ITEMS) })
        },

        cancelStar: (config, id) => {
          const server = outboxServerKey(config)
          const items = get().items
          const next = items.filter(
            (it) =>
              !(
                it.server === server &&
                it.id === id &&
                it.kind !== 'scrobble' &&
                it.status !== 'syncing'
              ),
          )
          if (next.length === items.length) return false
          set({ items: next })
          return true
        },

        flush: async (config, opts) => {
          if (get().flushing) return
          lastConfig = config
          const server = outboxServerKey(config)
          const force = Boolean(opts?.force)
          const isDue = (it: OutboxItem) =>
            it.server === server &&
            it.status === 'pending' &&
            (force || !it.nextAttemptAt || it.nextAttemptAt <= Date.now())
          if (!get().items.some(isDue)) {
            scheduleRetry(config)
            return
          }
          set({ flushing: true })
          const tried = new Set<string>()
          try {
            for (;;) {
              const item = get().items.find((it) => isDue(it) && !tried.has(it.uid))
              if (!item) break
              tried.add(item.uid)
              patchItem(item.uid, { status: 'syncing' })
              try {
                if (item.kind === 'scrobble') await scrobble(config, item.id, true, item.time)
                else if (item.kind === 'star') await star(config, item.id)
                else await unstar(config, item.id)
              } catch (err) {
                if (isNetworkError(err)) {
                  patchItem(item.uid, { status: 'pending' })
                  break
                }
                const attempts = item.attempts + 1
                const lastError = errorMessage(err)
                const transient = TRANSIENT_ERROR.test(lastError) && attempts < MAX_ATTEMPTS
                console.warn('[cirrus] queued', item.kind, transient ? 'will retry' : 'failed', err)
                patchItem(
                  item.uid,
                  transient
                    ? { status: 'pending', attempts, lastError, nextAttemptAt: Date.now() + backoffMs(attempts) }
                    : { status: 'failed', attempts, lastError, nextAttemptAt: undefined },
                )
                continue
              }
              const entry: SyncedEntry = {
                uid: item.uid,
                kind: item.kind,
                server: item.server,
                id: item.id,
                title: item.title,
                artist: item.artist,
                createdAt: item.createdAt,
                syncedAt: Date.now(),
              }
              set((s) => ({
                items: s.items.filter((it) => it.uid !== item.uid),
                history: [entry, ...s.history].slice(0, MAX_HISTORY),
              }))
            }
          } finally {
            set({ flushing: false, lastFlushAt: Date.now() })
            scheduleRetry(config)
          }
        },

        retryFailed: (uid) => {
          set((s) => ({
            items: s.items.map((it) =>
              it.status === 'failed' && (!uid || it.uid === uid)
                ? { ...it, status: 'pending', attempts: 0, nextAttemptAt: undefined }
                : it,
            ),
          }))
          if (lastConfig && !isOffline()) void get().flush(lastConfig, { force: true })
        },

        discard: (uid) => {
          set((s) => ({ items: s.items.filter((it) => it.uid !== uid || it.status === 'syncing') }))
        },

        clearHistory: () => set({ history: [] }),
      }
    },
    {
      name: 'cirrus-outbox',
      partialize: (s) => ({ items: s.items, history: s.history, lastFlushAt: s.lastFlushAt }),
      merge: (persisted, current) => {
        const p = (persisted ?? {}) as Partial<Pick<OutboxState, 'items' | 'history' | 'lastFlushAt'>>
        const items = Array.isArray(p.items)
          ? p.items.map(normalizeItem).filter((it): it is OutboxItem => it !== null)
          : []
        const history = Array.isArray(p.history) ? p.history.slice(0, MAX_HISTORY) : []
        return { ...current, items, history, lastFlushAt: p.lastFlushAt ?? null }
      },
    },
  ),
)

/** Pending likes/unlikes applied over a server (or cached) starred list */
export function applyPendingStars(config: ServerConfig, songs: Song[]): Song[] {
  const server = outboxServerKey(config)
  const pending = useOutboxStore
    .getState()
    .items.filter((it) => it.server === server && it.status !== 'failed')
  if (!pending.some((it) => it.kind !== 'scrobble')) return songs
  let out = songs
  for (const it of pending) {
    if (it.kind === 'unstar') out = out.filter((s) => s.id !== it.id)
    else if (it.kind === 'star' && !out.some((s) => s.id === it.id)) out = [it.song, ...out]
  }
  return out
}
