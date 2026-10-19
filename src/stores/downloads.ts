/**
 * Offline downloads (iOS). Files live in the app's storage via the native
 * OfflineMedia plugin; this store keeps the song metadata that goes with them,
 * which albums / playlists were downloaded as a whole, and in-flight jobs.
 *
 * The disk is the source of truth: on launch, entries whose file is gone are
 * dropped, files that finished while the app was suspended are adopted, and
 * files nothing refers to are deleted.
 */

import { create } from 'zustand'
import { createJSONStorage, persist, type StateStorage } from 'zustand/middleware'
import type { ServerConfig, Song } from '../api/types'
import {
  offlineTrackSource,
  nativeMediaHeaders,
  noteTranscodeStarted,
  type DownloadQuality,
} from '../api/subsonic'
import { idbDelete, idbGet, idbSet } from '../lib/idb'
import { isOffline, onReconnect, setMeteredNetwork } from '../lib/network'
import {
  loadOfflineDirs,
  offlineDirs,
  offlineFileSrc,
  OfflineMedia,
  offlineSupported,
  safeFileStem,
  type DownloadItem,
} from '../lib/offline-media'
import {
  ensureCoverCached,
  forgetAllPinnedCovers,
  PINNED_COVER_SIZE,
  unpinCovers,
} from '../lib/cover-cache'
import { useConfigStore } from './config'
import { useLikedStore } from './liked'

export type CollectionKind = 'album' | 'playlist' | 'liked'

/** Why a track is on the device: a collection key, or SINGLE for one-off songs */
export const SINGLE_REF = 'single'
export const LIKED_KEY = 'liked'
/** Ephemeral next-up queue cache — not shown in Downloads UI */
export const PLAYBACK_CACHE_REF = 'playback-cache'
/** How many upcoming queue tracks to keep on disk ahead of the playhead */
export const PLAYBACK_CACHE_AHEAD = 3

export function isPlaybackCacheOnly(refs: string[]): boolean {
  return refs.length === 1 && refs[0] === PLAYBACK_CACHE_REF
}

export function collectionKey(kind: CollectionKind, id: string): string {
  return kind === 'liked' ? LIKED_KEY : `${kind}:${id}`
}

export interface DownloadedTrack {
  song: Song
  file: string
  size: number
  quality: DownloadQuality
  addedAt: number
  refs: string[]
}

export interface DownloadCollection {
  key: string
  kind: CollectionKind
  id: string
  name: string
  subtitle?: string
  coverArt?: string
  songIds: string[]
  addedAt: number
}

export interface DownloadJob {
  song: Song
  file: string
  quality: DownloadQuality
  refs: string[]
  status: 'queued' | 'failed'
  attempts: number
  error?: string
}

interface DownloadsState {
  tracks: Record<string, DownloadedTrack>
  collections: Record<string, DownloadCollection>
  jobs: Record<string, DownloadJob>
  quality: DownloadQuality
  /** Hold downloads while on cellular / Personal Hotspot */
  wifiOnly: boolean
  initialized: boolean

  init: () => Promise<void>
  setQuality: (q: DownloadQuality) => void
  setWifiOnly: (wifiOnly: boolean) => void
  downloadSongs: (config: ServerConfig, songs: Song[]) => Promise<void>
  downloadCollection: (
    config: ServerConfig,
    meta: Omit<DownloadCollection, 'key' | 'songIds' | 'addedAt'>,
    songs: Song[],
  ) => Promise<void>
  /** Bring an already-downloaded collection in line with the server's track list */
  syncCollection: (config: ServerConfig, kind: CollectionKind, id: string, songs: Song[]) => void
  removeCollection: (key: string) => Promise<void>
  removeSongs: (ids: string[]) => Promise<void>
  retryFailed: (config: ServerConfig) => Promise<void>
  cancelAll: () => Promise<void>
  removeAll: () => Promise<void>
  /**
   * Keep the current + next few queue tracks on disk (mp3) so play never starts
   * on a cold live transcode. Allows cellular. Callers must include the
   * currently playing song — evicting it mid-play deletes the file out from
   * under <audio> and causes the ~10s early-ended / gap pattern.
   * Evicts tracks that fall out of the window and have no other download refs.
   */
  syncPlaybackCache: (config: ServerConfig, songs: Song[]) => Promise<void>
}

/* ── Persistence: IndexedDB, writes coalesced (progress bursts touch the store often) ── */

const pendingWrites = new Map<string, string>()
let writeTimer: ReturnType<typeof setTimeout> | null = null

function flushWrites() {
  writeTimer = null
  for (const [name, value] of pendingWrites) void idbSet('kv', name, value)
  pendingWrites.clear()
}

const idbStorage: StateStorage = {
  getItem: async (name) => (await idbGet<string>('kv', name)) ?? null,
  setItem: (name, value) => {
    pendingWrites.set(name, value)
    if (!writeTimer) writeTimer = setTimeout(flushWrites, 800)
  },
  removeItem: (name) => idbDelete('kv', name),
}

if (typeof window !== 'undefined') {
  window.addEventListener('pagehide', flushWrites)
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') flushWrites()
  })
}

/* ── Live progress (kept out of the persisted store) ── */

export const useDownloadProgress = create<Record<string, { written: number; total: number }>>(
  () => ({}),
)

function clearProgress(ids: string[]) {
  useDownloadProgress.setState((s) => {
    const next = { ...s }
    for (const id of ids) delete next[id]
    return next
  }, true)
}

/** Tracks whose downloaded file wouldn't play this session — stream them instead */
const brokenLocal = new Set<string>()

export function markLocalTrackBroken(id: string) {
  brokenLocal.add(id)
}

export function isLocalTrackBroken(id: string | null | undefined): boolean {
  return Boolean(id && brokenLocal.has(id))
}

/** File URL for a downloaded track, or null to stream */
export function localTrackSrc(id: string | null | undefined): string | null {
  if (!id || brokenLocal.has(id)) return null
  const track = useDownloadsStore.getState().tracks[id]
  const dirs = offlineDirs()
  if (!track || !dirs) return null
  return offlineFileSrc(dirs.tracksDir, track.file)
}

export function isDownloaded(id: string | null | undefined): boolean {
  return Boolean(id && useDownloadsStore.getState().tracks[id])
}

/**
 * On disk and still expected to play from disk. Broken locals are excluded so
 * online recovery can stream once — happy-path downloads never hit the network.
 */
export function mustPlayLocal(id: string | null | undefined): boolean {
  return isDownloaded(id) && !isLocalTrackBroken(id)
}

/** True once the offline catalogue (and native dirs) is ready — or immediately off iOS */
export function downloadsReady(): boolean {
  return !offlineSupported() || useDownloadsStore.getState().initialized
}

/** Resolve when downloads can be consulted before choosing stream vs local */
export function whenDownloadsReady(): Promise<void> {
  if (downloadsReady()) return Promise.resolve()
  return useDownloadsStore.getState().init()
}

export function downloadedSongs(): Song[] {
  return Object.values(useDownloadsStore.getState().tracks)
    .filter((t) => !isPlaybackCacheOnly(t.refs))
    .sort((a, b) => b.addedAt - a.addedAt)
    .map((t) => t.song)
}

export type CollectionStatus = {
  total: number
  done: number
  pending: number
  failed: number
}

export function collectionStatus(
  state: Pick<DownloadsState, 'collections' | 'tracks' | 'jobs'>,
  key: string,
): CollectionStatus | null {
  const c = state.collections[key]
  if (!c) return null
  let done = 0
  let pending = 0
  let failed = 0
  for (const id of c.songIds) {
    if (state.tracks[id]) done += 1
    else if (state.jobs[id]?.status === 'failed') failed += 1
    else if (state.jobs[id]) pending += 1
  }
  return { total: c.songIds.length, done, pending, failed }
}

function coverIdOf(song: Song): string | undefined {
  return song.coverArt || song.albumId
}

function withRef(refs: string[], ref: string): string[] {
  return refs.includes(ref) ? refs : [...refs, ref]
}

const ENQUEUE_CHUNK = 100
const MAX_ATTEMPTS = 3

export const useDownloadsStore = create<DownloadsState>()(
  persist(
    (set, get) => {
      /** Queue songs natively under `ref`; songs already on the device just gain the ref */
      const enqueue = async (config: ServerConfig, songs: Song[], ref: string) => {
        if (!offlineSupported() || !songs.length) return
        await get().init()
        const { quality, wifiOnly } = get()
        const headers = nativeMediaHeaders(config)
        const tracks = { ...get().tracks }
        const jobs = { ...get().jobs }
        const items: DownloadItem[] = []
        for (const song of songs) {
          if (tracks[song.id]) {
            tracks[song.id] = { ...tracks[song.id], refs: withRef(tracks[song.id].refs, ref) }
            continue
          }
          const existing = jobs[song.id]
          if (existing && existing.status !== 'failed') {
            jobs[song.id] = { ...existing, refs: withRef(existing.refs, ref) }
            continue
          }
          const { url, ext } = offlineTrackSource(config, song, quality)
          const file = `${safeFileStem(song.id)}.${ext}`
          jobs[song.id] = {
            song,
            file,
            quality,
            refs: withRef(existing?.refs ?? [], ref),
            status: 'queued',
            attempts: (existing?.attempts ?? 0) + 1,
          }
          items.push({ id: song.id, file, url, headers, wifiOnly })
        }
        set({ tracks, jobs })

        for (let i = 0; i < items.length; i += ENQUEUE_CHUNK) {
          try {
            await OfflineMedia.download({ items: items.slice(i, i + ENQUEUE_CHUNK) })
          } catch (err) {
            const ids = items.slice(i, i + ENQUEUE_CHUNK).map((it) => it.id)
            markFailed(ids, err instanceof Error ? err.message : String(err))
          }
        }

        // Art for downloaded music is pinned so it survives cache purges
        const coverIds = new Set(songs.map(coverIdOf).filter(Boolean) as string[])
        for (const id of coverIds) {
          void ensureCoverCached(config, id, PINNED_COVER_SIZE, { pinned: true }).catch(() => {})
        }
      }

      const markFailed = (ids: string[], error: string) => {
        set((s) => {
          const jobs = { ...s.jobs }
          for (const id of ids) {
            if (jobs[id]) jobs[id] = { ...jobs[id], status: 'failed', error }
          }
          return { jobs }
        })
        clearProgress(ids)
      }

      /** Remove `ref` (or every ref when null) from tracks/jobs; delete what's left unreferenced */
      const dropRefs = async (ids: string[], ref: string | null) => {
        const tracks = { ...get().tracks }
        const jobs = { ...get().jobs }
        const deleteFiles: string[] = []
        const cancelIds: string[] = []
        const droppedCovers = new Set<string>()
        for (const id of ids) {
          const t = tracks[id]
          if (t) {
            const refs = ref ? t.refs.filter((r) => r !== ref) : []
            if (refs.length) tracks[id] = { ...t, refs }
            else {
              deleteFiles.push(t.file)
              const cover = coverIdOf(t.song)
              if (cover) droppedCovers.add(cover)
              delete tracks[id]
            }
          }
          const j = jobs[id]
          if (j) {
            const refs = ref ? j.refs.filter((r) => r !== ref) : []
            if (refs.length) jobs[id] = { ...j, refs }
            else {
              cancelIds.push(id)
              delete jobs[id]
            }
          }
        }
        set({ tracks, jobs })
        clearProgress(cancelIds)
        if (cancelIds.length) await OfflineMedia.cancel({ ids: cancelIds }).catch(() => {})
        if (deleteFiles.length) await OfflineMedia.removeTracks({ files: deleteFiles }).catch(() => {})
        // Unpin art no remaining download still uses
        const stillUsed = new Set(
          Object.values(tracks).map((t) => coverIdOf(t.song)).filter(Boolean) as string[],
        )
        await unpinCovers([...droppedCovers].filter((c) => !stillUsed.has(c)))
      }

      let initPromise: Promise<void> | null = null

      return {
        tracks: {},
        collections: {},
        jobs: {},
        quality: 'mp3-320',
        wifiOnly: false,
        initialized: false,

        init: () => {
          if (!initPromise) initPromise = initialize()
          return initPromise
        },

        setQuality: (quality) => set({ quality }),

        setWifiOnly: (wifiOnly) => {
          if (wifiOnly === get().wifiOnly) return
          set({ wifiOnly })
          // A transfer's network policy is fixed when it starts — re-queue what's in flight
          const config = useConfigStore.getState().server
          if (!config || !offlineSupported()) return
          const headers = nativeMediaHeaders(config)
          const items: DownloadItem[] = Object.values(get().jobs)
            .filter((j) => j.status === 'queued')
            .map((j) => ({
              id: j.song.id,
              file: j.file,
              url: offlineTrackSource(config, j.song, j.quality).url,
              headers,
              // Playback-cache must keep working on cellular
              wifiOnly: j.refs.includes(PLAYBACK_CACHE_REF) ? false : wifiOnly,
            }))
          for (let i = 0; i < items.length; i += ENQUEUE_CHUNK) {
            void OfflineMedia.download({ items: items.slice(i, i + ENQUEUE_CHUNK) }).catch(() => {})
          }
        },

        downloadSongs: async (config, songs) => {
          await enqueue(config, songs, SINGLE_REF)
        },

        downloadCollection: async (config, meta, songs) => {
          const key = collectionKey(meta.kind, meta.id)
          const playable = songs.filter((s) => !s.isDir && !s.isVideo)
          set((s) => ({
            collections: {
              ...s.collections,
              [key]: {
                ...meta,
                key,
                songIds: playable.map((x) => x.id),
                addedAt: s.collections[key]?.addedAt ?? Date.now(),
              },
            },
          }))
          await enqueue(config, playable, key)
        },

        syncCollection: (config, kind, id, songs) => {
          const key = collectionKey(kind, id)
          const c = get().collections[key]
          if (!c || isOffline()) return
          const playable = songs.filter((s) => !s.isDir && !s.isVideo)
          const nextIds = playable.map((s) => s.id)
          const nextSet = new Set(nextIds)
          const removed = c.songIds.filter((sid) => !nextSet.has(sid))
          const missing = playable.filter((s) => !get().tracks[s.id] && !get().jobs[s.id])
          const changed =
            removed.length > 0 ||
            nextIds.length !== c.songIds.length ||
            nextIds.some((sid, i) => c.songIds[i] !== sid)
          if (changed) {
            set((s) => ({
              collections: { ...s.collections, [key]: { ...c, songIds: nextIds } },
            }))
          }
          if (removed.length) void dropRefs(removed, key)
          if (missing.length) void enqueue(config, missing, key)
        },

        removeCollection: async (key) => {
          const c = get().collections[key]
          if (!c) return
          set((s) => {
            const collections = { ...s.collections }
            delete collections[key]
            return { collections }
          })
          await dropRefs(c.songIds, key)
        },

        removeSongs: async (ids) => {
          // An explicit removal wins over collection membership
          const drop = new Set(ids)
          set((s) => {
            const collections = { ...s.collections }
            for (const [k, c] of Object.entries(collections)) {
              if (c.songIds.some((sid) => drop.has(sid))) {
                collections[k] = { ...c, songIds: c.songIds.filter((sid) => !drop.has(sid)) }
              }
            }
            return { collections }
          })
          await dropRefs(ids, null)
        },

        retryFailed: async (config) => {
          const failed = Object.values(get().jobs).filter((j) => j.status === 'failed')
          const byRef = new Map<string, Song[]>()
          for (const j of failed) {
            const ref = j.refs[0] ?? SINGLE_REF
            byRef.set(ref, [...(byRef.get(ref) ?? []), j.song])
          }
          for (const [ref, songs] of byRef) await enqueue(config, songs, ref)
        },

        cancelAll: async () => {
          const ids = Object.keys(get().jobs)
          set({ jobs: {} })
          clearProgress(ids)
          if (ids.length) await OfflineMedia.cancel({ ids }).catch(() => {})
        },

        removeAll: async () => {
          const ids = Object.keys(get().jobs)
          set({ tracks: {}, collections: {}, jobs: {} })
          clearProgress(ids)
          if (offlineSupported()) await OfflineMedia.removeAllTracks().catch(() => {})
          forgetAllPinnedCovers()
        },

        syncPlaybackCache: (() => {
          let chain: Promise<void> = Promise.resolve()
          return (config: ServerConfig, songs: Song[]) => {
            chain = chain
              .catch(() => {})
              .then(async () => {
                if (!offlineSupported()) return
                await get().init()
                const playable = songs.filter((s) => !s.isDir && !s.isVideo)
                const want = new Set(playable.map((s) => s.id))

                // Drop the playback-cache ref from anything no longer upcoming
                const evict: string[] = []
                for (const [id, t] of Object.entries(get().tracks)) {
                  if (t.refs.includes(PLAYBACK_CACHE_REF) && !want.has(id)) evict.push(id)
                }
                for (const [id, j] of Object.entries(get().jobs)) {
                  if (j.refs.includes(PLAYBACK_CACHE_REF) && !want.has(id)) evict.push(id)
                }
                if (evict.length) await dropRefs([...new Set(evict)], PLAYBACK_CACHE_REF)

                // Already on disk (any quality) — just hold a ref so prune won't delete it
                const tracks = { ...get().tracks }
                const jobs = { ...get().jobs }
                let touched = false
                for (const song of playable) {
                  if (tracks[song.id]) {
                    const next = withRef(tracks[song.id].refs, PLAYBACK_CACHE_REF)
                    if (next !== tracks[song.id].refs) {
                      tracks[song.id] = { ...tracks[song.id], refs: next }
                      touched = true
                    }
                    continue
                  }
                  const existing = jobs[song.id]
                  if (existing && existing.status !== 'failed') {
                    const next = withRef(existing.refs, PLAYBACK_CACHE_REF)
                    if (next !== existing.refs) {
                      jobs[song.id] = { ...existing, refs: next }
                      touched = true
                    }
                  }
                }
                if (touched) set({ tracks, jobs })

                // Fetch missing as mp3-320 (what iOS plays) — allow cellular
                const headers = nativeMediaHeaders(config)
                const items: DownloadItem[] = []
                const jobsNext = { ...get().jobs }
                for (const song of playable) {
                  if (get().tracks[song.id]) continue
                  const existing = jobsNext[song.id]
                  if (existing && existing.status !== 'failed') continue
                  const { url, ext } = offlineTrackSource(config, song, 'mp3-320')
                  const file = `${safeFileStem(song.id)}.${ext}`
                  jobsNext[song.id] = {
                    song,
                    file,
                    quality: 'mp3-320',
                    refs: withRef(existing?.refs ?? [], PLAYBACK_CACHE_REF),
                    status: 'queued',
                    attempts: (existing?.attempts ?? 0) + 1,
                  }
                  items.push({
                    id: song.id,
                    file,
                    url,
                    headers,
                    wifiOnly: false,
                  })
                }
                // Covers for upcoming tracks — disk cache so NP/lock screen don't HTTP
                const coverIds = new Set(playable.map(coverIdOf).filter(Boolean) as string[])
                for (const id of coverIds) {
                  void ensureCoverCached(config, id, PINNED_COVER_SIZE).catch(() => {})
                }

                if (!items.length) return
                set({ jobs: jobsNext })
                // Warm the server-side transcode clock for handoff later
                for (const it of items) {
                  noteTranscodeStarted(it.id, { maxBitRate: 320, format: 'mp3' })
                }
                for (let i = 0; i < items.length; i += ENQUEUE_CHUNK) {
                  try {
                    await OfflineMedia.download({ items: items.slice(i, i + ENQUEUE_CHUNK) })
                  } catch (err) {
                    const ids = items.slice(i, i + ENQUEUE_CHUNK).map((it) => it.id)
                    markFailed(ids, err instanceof Error ? err.message : String(err))
                  }
                }
              })
            return chain
          }
        })(),
      }

      async function initialize() {
        if (!offlineSupported()) {
          set({ initialized: true })
          return
        }
        await new Promise<void>((resolve) => {
          if (useDownloadsStore.persist.hasHydrated()) resolve()
          else useDownloadsStore.persist.onFinishHydration(() => resolve())
        })
        const dirs = await loadOfflineDirs()
        if (!dirs) {
          set({ initialized: true })
          return
        }

        void OfflineMedia.addListener('networkChange', ({ expensive }) => setMeteredNetwork(expensive))
        void OfflineMedia.networkStatus()
          .then(({ expensive }) => setMeteredNetwork(expensive))
          .catch(() => {})

        void OfflineMedia.addListener('downloadProgress', ({ id, written, total }) => {
          if (!get().jobs[id]) return
          useDownloadProgress.setState({ [id]: { written, total } })
        })
        void OfflineMedia.addListener('downloadComplete', ({ id, file, size }) => {
          const job = get().jobs[id]
          clearProgress([id])
          if (!job) {
            // Cancelled/removed while the transfer was finishing
            void OfflineMedia.removeTracks({ files: [file] }).catch(() => {})
            return
          }
          set((s) => {
            const jobs = { ...s.jobs }
            delete jobs[id]
            return {
              jobs,
              tracks: {
                ...s.tracks,
                [id]: {
                  song: job.song,
                  file,
                  size,
                  quality: job.quality,
                  addedAt: Date.now(),
                  refs: job.refs,
                },
              },
            }
          })
        })
        void OfflineMedia.addListener('downloadFailed', ({ id, error, cancelled }) => {
          if (cancelled) {
            clearProgress([id])
            return
          }
          markFailed([id], error)
        })

        try {
          const [{ files }, { ids: activeIds }] = await Promise.all([
            OfflineMedia.listTracks(),
            OfflineMedia.activeDownloads(),
          ])
          const onDisk = new Map(files.map((f) => [f.file, f.size]))
          const active = new Set(activeIds)
          const tracks = { ...get().tracks }
          const jobs = { ...get().jobs }
          const known = new Set<string>()

          for (const [id, t] of Object.entries(tracks)) {
            if (onDisk.has(t.file)) known.add(t.file)
            else delete tracks[id]
          }
          for (const [id, j] of Object.entries(jobs)) {
            const size = onDisk.get(j.file)
            if (size && !active.has(id) && !tracks[id]) {
              // Finished while the app wasn't listening
              tracks[id] = {
                song: j.song,
                file: j.file,
                size,
                quality: j.quality,
                addedAt: Date.now(),
                refs: j.refs,
              }
              delete jobs[id]
              known.add(j.file)
            } else if (!active.has(id) && j.status === 'queued') {
              // Lost (app killed / reinstall) — resumePending re-queues it
              jobs[id] = { ...j, status: 'failed', error: 'interrupted' }
            } else {
              known.add(j.file)
            }
          }
          set({ tracks, jobs })

          const orphans = files.map((f) => f.file).filter((f) => !known.has(f))
          if (orphans.length) void OfflineMedia.removeTracks({ files: orphans }).catch(() => {})
        } catch (err) {
          console.warn('[cirrus] downloads reconcile failed', err)
        }

        set({ initialized: true })
        resumePending()
        onReconnect(resumePending)
        watchLiked()
      }

      /** Retry interrupted / transiently failed downloads while we're online */
      function resumePending() {
        const config = useConfigStore.getState().server
        if (!config || isOffline()) return
        const retry = Object.values(get().jobs).filter(
          (j) => j.status === 'failed' && j.attempts < MAX_ATTEMPTS,
        )
        const byRef = new Map<string, Song[]>()
        for (const j of retry) {
          const ref = j.refs[0] ?? SINGLE_REF
          byRef.set(ref, [...(byRef.get(ref) ?? []), j.song])
        }
        for (const [ref, songs] of byRef) void enqueue(config, songs, ref)
      }

      /** A downloaded "Liked songs" collection follows your likes */
      function watchLiked() {
        let last = useLikedStore.getState().songs
        useLikedStore.subscribe((s) => {
          if (s.songs === last) return
          last = s.songs
          const config = useConfigStore.getState().server
          if (!config || !get().collections[LIKED_KEY] || !s.hydrated) return
          get().syncCollection(config, 'liked', LIKED_KEY, s.songs)
        })
      }
    },
    {
      name: 'cirrus-downloads',
      storage: createJSONStorage(() => idbStorage),
      partialize: (s) => ({
        tracks: s.tracks,
        collections: s.collections,
        jobs: s.jobs,
        quality: s.quality,
        wifiOnly: s.wifiOnly,
      }),
    },
  ),
)
