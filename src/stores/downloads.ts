/**
 * Offline downloads (iOS). Files live in the app's storage via the native
 * OfflineMedia plugin; this store keeps the song metadata that goes with them,
 * which albums / playlists were downloaded as a whole, and in-flight jobs.
 *
 * Disk + IndexedDB: on launch, missing files drop from the catalogue, finished
 * background transfers are adopted, and unknown on-disk files are recovered
 * (never mass-purged when metadata is empty/stale). Playback cache is a
 * persistent LRU with its own GB budget, separate from manual downloads.
 */

import { create } from 'zustand'
import { createJSONStorage, persist, type StateStorage } from 'zustand/middleware'
import type { ServerConfig, Song } from '../api/types'
import {
  getSong,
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
  songIdFromFile,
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
export type CacheUpgradeMode = 'off' | 'server' | 'local'

/** Why a track is on the device: a collection key, or SINGLE for one-off songs */
export const SINGLE_REF = 'single'
export const LIKED_KEY = 'liked'
/** Persistent playback cache — hidden from Downloads UI when it is the only ref */
export const PLAYBACK_CACHE_REF = 'playback-cache'
/** How many upcoming queue tracks to keep warm ahead of the playhead */
export const PLAYBACK_CACHE_AHEAD = 3
/** Default max size for cache-only audio (separate from manual downloads) */
export const DEFAULT_CACHE_MAX_GB = 2

export function isPlaybackCacheOnly(refs: string[]): boolean {
  return refs.length === 1 && refs[0] === PLAYBACK_CACHE_REF
}

export function hasManualDownloadRef(refs: string[]): boolean {
  return refs.some((r) => r !== PLAYBACK_CACHE_REF)
}

export function collectionKey(kind: CollectionKind, id: string): string {
  return kind === 'liked' ? LIKED_KEY : `${kind}:${id}`
}

export function parseCollectionRef(
  ref: string,
): { kind: CollectionKind; id: string } | null {
  if (ref === LIKED_KEY) return { kind: 'liked', id: LIKED_KEY }
  if (ref === SINGLE_REF || ref === PLAYBACK_CACHE_REF) return null
  const i = ref.indexOf(':')
  if (i <= 0) return null
  const kind = ref.slice(0, i)
  if (kind !== 'album' && kind !== 'playlist') return null
  return { kind, id: ref.slice(i + 1) }
}

export interface DownloadedTrack {
  song: Song
  file: string
  size: number
  quality: DownloadQuality
  addedAt: number
  refs: string[]
  /** LRU for persistent playback cache */
  lastAccessAt?: number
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

export type CollectionMeta = Omit<DownloadCollection, 'key' | 'songIds' | 'addedAt'>

interface DownloadsState {
  tracks: Record<string, DownloadedTrack>
  collections: Record<string, DownloadCollection>
  jobs: Record<string, DownloadJob>
  quality: DownloadQuality
  /** Hold downloads while on cellular / Personal Hotspot */
  wifiOnly: boolean
  /** Max GB for playback-cache-only files (manual downloads excluded) */
  cacheMaxGb: number
  /** How to raise quality of cached tracks after the initial warm fetch */
  cacheUpgradeMode: CacheUpgradeMode
  cacheUpgradeQuality: DownloadQuality
  initialized: boolean

  init: () => Promise<void>
  setQuality: (q: DownloadQuality) => void
  setWifiOnly: (wifiOnly: boolean) => void
  setCacheMaxGb: (gb: number) => void
  setCacheUpgradeMode: (mode: CacheUpgradeMode) => void
  setCacheUpgradeQuality: (q: DownloadQuality) => void
  downloadSongs: (config: ServerConfig, songs: Song[]) => Promise<void>
  downloadCollection: (
    config: ServerConfig,
    meta: CollectionMeta,
    songs: Song[],
  ) => Promise<void>
  /** Ensure a collections[] row exists when tracks still carry this ref */
  ensureCollectionRecord: (meta: CollectionMeta, songIds: string[]) => void
  /** Bring an already-downloaded collection in line with the server's track list */
  syncCollection: (
    config: ServerConfig,
    kind: CollectionKind,
    id: string,
    songs: Song[],
    meta?: Partial<Pick<DownloadCollection, 'name' | 'subtitle' | 'coverArt'>>,
  ) => void
  removeCollection: (key: string) => Promise<void>
  removeSongs: (ids: string[]) => Promise<void>
  retryFailed: (config: ServerConfig) => Promise<void>
  cancelAll: () => Promise<void>
  removeAll: () => Promise<void>
  /**
   * Warm current + next few queue tracks and keep a persistent LRU of recently
   * played cache audio under cacheMaxGb. Manual/collection downloads are never
   * evicted by the budget. Callers must include the currently playing song.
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

/** Flush coalesced IDB writes now (after meaningful catalogue mutations). */
export function persistDownloadsNow() {
  if (writeTimer) {
    clearTimeout(writeTimer)
    writeTimer = null
  }
  flushWrites()
  scheduleTracksMetaWrite()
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

/** In-flight cache quality upgrades (song id → previous file to delete on success) */
const pendingUpgrades = new Map<
  string,
  { oldFile: string; quality: DownloadQuality; via: 'server' | 'local' }
>()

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

/**
 * Ensure a track is on disk via the playback-cache downloader (CapacitorHttp,
 * so CF Access headers work). AVPlayer cannot reliably send those headers on
 * a live HTTPS stream — that surfaces as "Operation Stopped" with no audio.
 */
export async function ensurePlaybackFile(
  config: ServerConfig,
  song: Song,
  timeoutMs = 15_000,
): Promise<string | null> {
  const existing = localTrackSrc(song.id)
  if (existing) return existing
  if (!offlineSupported()) return null
  await useDownloadsStore.getState().syncPlaybackCache(config, [song])
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    const src = localTrackSrc(song.id)
    if (src) return src
    const job = useDownloadsStore.getState().jobs[song.id]
    if (job?.status === 'failed') return null
    await new Promise((r) => setTimeout(r, 200))
  }
  return localTrackSrc(song.id)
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

/** Bytes used by playback-cache-only tracks (manual downloads excluded). */
export function playbackCacheBytes(
  tracks: Record<string, DownloadedTrack> = useDownloadsStore.getState().tracks,
): number {
  let sum = 0
  for (const t of Object.values(tracks)) {
    if (isPlaybackCacheOnly(t.refs)) sum += t.size
  }
  return sum
}

/** Bytes used by manual / collection downloads (cache-only excluded). */
export function manualDownloadBytes(
  tracks: Record<string, DownloadedTrack> = useDownloadsStore.getState().tracks,
): number {
  let sum = 0
  for (const t of Object.values(tracks)) {
    if (hasManualDownloadRef(t.refs)) sum += t.size
  }
  return sum
}

export type CollectionStatus = {
  total: number
  done: number
  pending: number
  failed: number
}

/**
 * Status for a collection key. If the collections row was lost but tracks/jobs
 * still carry the ref, synthesize from those refs and optional detail song ids.
 */
export function collectionStatus(
  state: Pick<DownloadsState, 'collections' | 'tracks' | 'jobs'>,
  key: string,
  fallbackSongIds?: string[],
): CollectionStatus | null {
  const c = state.collections[key]
  let songIds = c?.songIds

  if (!songIds) {
    const fromRefs = new Set<string>()
    for (const [id, t] of Object.entries(state.tracks)) {
      if (t.refs.includes(key)) fromRefs.add(id)
    }
    for (const [id, j] of Object.entries(state.jobs)) {
      if (j.refs.includes(key)) fromRefs.add(id)
    }
    if (!fromRefs.size) return null
    // Prefer the open detail order when it overlaps the ref set
    if (fallbackSongIds?.length && fallbackSongIds.some((id) => fromRefs.has(id))) {
      songIds = fallbackSongIds
    } else {
      songIds = [...fromRefs]
    }
  }

  if (!songIds?.length) return null

  let done = 0
  let pending = 0
  let failed = 0
  for (const id of songIds) {
    if (state.tracks[id]) done += 1
    else if (state.jobs[id]?.status === 'failed') failed += 1
    else if (state.jobs[id]) pending += 1
  }
  return { total: songIds.length, done, pending, failed }
}

function coverIdOf(song: Song): string | undefined {
  return song.coverArt || song.albumId
}

function withRef(refs: string[], ref: string): string[] {
  return refs.includes(ref) ? refs : [...refs, ref]
}

function qualityRank(q: DownloadQuality): number {
  if (q === 'original') return 100
  if (q === 'mp3-320') return 80
  return 60
}

function trackMeetsQuality(track: DownloadedTrack, target: DownloadQuality): boolean {
  // Local AAC upgrades are stored as the target mp3-* tier they approximate
  return qualityRank(track.quality) >= qualityRank(target)
}

function stubSong(id: string): Song {
  return { id, title: 'Recovered track' }
}

export function isStubSong(song: Song | null | undefined): boolean {
  return Boolean(song && song.title === 'Recovered track' && !song.artist && !song.album)
}

/** On-disk mirror of download catalogue fields that IDB alone used to hold */
type DiskTrackMeta = {
  song: Song
  quality: DownloadQuality
  refs: string[]
  addedAt: number
  lastAccessAt?: number
}

type DiskMetaFile = {
  v: 1
  tracks: Record<string, DiskTrackMeta>
}

let metaWriteTimer: ReturnType<typeof setTimeout> | null = null
let metaRefreshRunning = false

function scheduleTracksMetaWrite() {
  if (!offlineSupported()) return
  if (metaWriteTimer) clearTimeout(metaWriteTimer)
  metaWriteTimer = setTimeout(() => {
    metaWriteTimer = null
    void writeTracksMetaNow()
  }, 600)
}

async function writeTracksMetaNow() {
  if (!offlineSupported()) return
  const tracks = useDownloadsStore.getState().tracks
  const existing = await loadDiskTracksMeta()
  const payload: DiskMetaFile = { v: 1, tracks: { ...existing } }
  const live = new Set(Object.keys(tracks))
  // Drop entries for files no longer in the catalogue
  for (const id of Object.keys(payload.tracks)) {
    if (!live.has(id)) delete payload.tracks[id]
  }
  // Never replace real on-disk song info with a stub
  for (const [id, t] of Object.entries(tracks)) {
    if (isStubSong(t.song)) continue
    payload.tracks[id] = {
      song: t.song,
      quality: t.quality,
      refs: t.refs,
      addedAt: t.addedAt,
      lastAccessAt: t.lastAccessAt,
    }
  }
  try {
    await OfflineMedia.saveTracksMeta({ json: JSON.stringify(payload) })
  } catch (err) {
    console.warn('[cirrus] saveTracksMeta failed', err)
  }
}

async function loadDiskTracksMeta(): Promise<Record<string, DiskTrackMeta>> {
  if (!offlineSupported()) return {}
  try {
    const { json } = await OfflineMedia.loadTracksMeta()
    if (!json) return {}
    const parsed = JSON.parse(json) as DiskMetaFile
    if (parsed?.v !== 1 || !parsed.tracks || typeof parsed.tracks !== 'object') return {}
    return parsed.tracks
  } catch {
    return {}
  }
}

/** Re-fetch Subsonic metadata for stub recovered tracks (and refresh the disk mirror). */
async function refreshStubMetadata(config: ServerConfig | null | undefined) {
  if (!config || isOffline() || metaRefreshRunning) return
  const stubs = Object.entries(useDownloadsStore.getState().tracks).filter(([, t]) =>
    isStubSong(t.song),
  )
  if (!stubs.length) {
    scheduleTracksMetaWrite()
    return
  }
  metaRefreshRunning = true
  try {
    const CONCURRENCY = 4
    let cursor = 0
    const apply = async (id: string) => {
      try {
        const song = await getSong(config, id)
        if (!song || isStubSong(song)) return
        useDownloadsStore.setState((s) => {
          const t = s.tracks[id]
          if (!t) return s
          return { tracks: { ...s.tracks, [id]: { ...t, song } } }
        })
      } catch {
        /* keep stub — retry on next reconnect */
      }
    }
    const workers = Array.from({ length: Math.min(CONCURRENCY, stubs.length) }, async () => {
      while (cursor < stubs.length) {
        const i = cursor++
        const id = stubs[i]![0]
        await apply(id)
      }
    })
    await Promise.all(workers)
    persistDownloadsNow()
    await writeTracksMetaNow()
  } finally {
    metaRefreshRunning = false
  }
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
          const headers = nativeMediaHeaders(config, song.id)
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
        persistDownloadsNow()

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
        persistDownloadsNow()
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
        persistDownloadsNow()
        clearProgress(cancelIds)
        if (cancelIds.length) await OfflineMedia.cancel({ ids: cancelIds }).catch(() => {})
        if (deleteFiles.length) await OfflineMedia.removeTracks({ files: deleteFiles }).catch(() => {})
        const stillUsed = new Set(
          Object.values(tracks).map((t) => coverIdOf(t.song)).filter(Boolean) as string[],
        )
        await unpinCovers([...droppedCovers].filter((c) => !stillUsed.has(c)))
      }

      const rebuildCollectionsFromRefs = () => {
        const tracks = get().tracks
        const jobs = get().jobs
        const collections = { ...get().collections }
        const byKey = new Map<string, string[]>()

        const add = (key: string, id: string) => {
          const list = byKey.get(key) ?? []
          if (!list.includes(id)) list.push(id)
          byKey.set(key, list)
        }

        for (const [id, t] of Object.entries(tracks)) {
          for (const ref of t.refs) {
            if (parseCollectionRef(ref)) add(ref, id)
          }
        }
        for (const [id, j] of Object.entries(jobs)) {
          for (const ref of j.refs) {
            if (parseCollectionRef(ref)) add(ref, id)
          }
        }

        let changed = false
        for (const [key, songIds] of byKey) {
          if (collections[key]) {
            // Keep existing metadata; refresh songIds if empty
            if (!collections[key].songIds.length && songIds.length) {
              collections[key] = { ...collections[key], songIds }
              changed = true
            }
            continue
          }
          const parsed = parseCollectionRef(key)
          if (!parsed) continue
          const sample =
            tracks[songIds[0]!]?.song ?? jobs[songIds[0]!]?.song ?? stubSong(songIds[0]!)
          collections[key] = {
            key,
            kind: parsed.kind,
            id: parsed.id,
            name:
              parsed.kind === 'liked'
                ? 'Liked songs'
                : parsed.kind === 'album'
                  ? sample.album || 'Downloaded album'
                  : 'Downloaded playlist',
            subtitle: sample.artist,
            coverArt: sample.coverArt || sample.albumId,
            songIds,
            addedAt: Date.now(),
          }
          changed = true
        }
        if (changed) {
          set({ collections })
          persistDownloadsNow()
        }
      }

      /** Evict oldest cache-only tracks until under budget; never touch keepIds or manual refs */
      const trimPlaybackCache = async (keepIds: Set<string>) => {
        const maxBytes = Math.max(0.25, get().cacheMaxGb) * 1024 ** 3
        let tracks = { ...get().tracks }
        let used = playbackCacheBytes(tracks)
        if (used <= maxBytes) return

        const victims = Object.entries(tracks)
          .filter(([id, t]) => isPlaybackCacheOnly(t.refs) && !keepIds.has(id))
          .sort(
            (a, b) =>
              (a[1].lastAccessAt ?? a[1].addedAt) - (b[1].lastAccessAt ?? b[1].addedAt),
          )

        const deleteFiles: string[] = []
        for (const [id, t] of victims) {
          if (used <= maxBytes) break
          used -= t.size
          deleteFiles.push(t.file)
          delete tracks[id]
        }
        if (!deleteFiles.length) return
        set({ tracks })
        persistDownloadsNow()
        await OfflineMedia.removeTracks({ files: deleteFiles }).catch(() => {})
      }

      const runCacheUpgrades = async (config: ServerConfig, preferIds: string[]) => {
        const mode = get().cacheUpgradeMode
        if (mode === 'off' || isOffline()) return
        const target = get().cacheUpgradeQuality
        const wifiOnly = get().wifiOnly

        const candidates = [
          ...preferIds,
          ...Object.keys(get().tracks).filter((id) => !preferIds.includes(id)),
        ]
        for (const id of candidates) {
          if (pendingUpgrades.has(id) || get().jobs[id]) continue
          const track = get().tracks[id]
          if (!track || !isPlaybackCacheOnly(track.refs)) continue
          if (trackMeetsQuality(track, target)) continue

          if (mode === 'server') {
            if (wifiOnly) {
              // Respect wifi-only for upgrades (ahead warm stays cellular elsewhere)
              const { expensive } = await OfflineMedia.networkStatus().catch(() => ({
                expensive: false,
              }))
              if (expensive) return
            }
            const { url, ext } = offlineTrackSource(config, track.song, target)
            const file = `${safeFileStem(id)}.up.${ext}`
            pendingUpgrades.set(id, { oldFile: track.file, quality: target, via: 'server' })
            const headers = nativeMediaHeaders(config, id)
            try {
              await OfflineMedia.download({
                items: [{ id, file, url, headers, wifiOnly }],
              })
            } catch (err) {
              pendingUpgrades.delete(id)
              console.warn('[cirrus] cache upgrade enqueue failed', err)
            }
            return // one at a time
          }

          // local → AAC m4a (iOS has no MP3 encoder)
          if (mode === 'local') {
            const bitrate = target === 'mp3-192' ? 192 : 320
            const outFile = `${safeFileStem(id)}.up.m4a`
            pendingUpgrades.set(id, {
              oldFile: track.file,
              quality: target === 'original' ? 'mp3-320' : target,
              via: 'local',
            })
            try {
              const result = await OfflineMedia.transcodeTrack({
                file: track.file,
                outFile,
                bitrateKbps: bitrate,
              })
              const up = pendingUpgrades.get(id)
              pendingUpgrades.delete(id)
              if (!up) continue
              const oldFile = up.oldFile
              set((s) => {
                const t = s.tracks[id]
                if (!t) return s
                return {
                  tracks: {
                    ...s.tracks,
                    [id]: {
                      ...t,
                      file: result.file,
                      size: result.size,
                      quality: up.quality,
                      lastAccessAt: Date.now(),
                    },
                  },
                }
              })
              persistDownloadsNow()
              if (oldFile !== result.file) {
                void OfflineMedia.removeTracks({ files: [oldFile] }).catch(() => {})
              }
            } catch (err) {
              pendingUpgrades.delete(id)
              console.warn('[cirrus] local cache transcode failed', err)
            }
            return
          }
        }
      }

      let initPromise: Promise<void> | null = null

      return {
        tracks: {},
        collections: {},
        jobs: {},
        quality: 'mp3-320',
        wifiOnly: false,
        cacheMaxGb: DEFAULT_CACHE_MAX_GB,
        cacheUpgradeMode: 'off' as CacheUpgradeMode,
        cacheUpgradeQuality: 'mp3-320' as DownloadQuality,
        initialized: false,

        init: () => {
          if (!initPromise) initPromise = initialize()
          return initPromise
        },

        setQuality: (quality) => {
          set({ quality })
          persistDownloadsNow()
        },

        setWifiOnly: (wifiOnly) => {
          if (wifiOnly === get().wifiOnly) return
          set({ wifiOnly })
          persistDownloadsNow()
          const config = useConfigStore.getState().server
          if (!config || !offlineSupported()) return
          const items: DownloadItem[] = Object.values(get().jobs)
            .filter((j) => j.status === 'queued')
            .map((j) => ({
              id: j.song.id,
              file: j.file,
              url: offlineTrackSource(config, j.song, j.quality).url,
              headers: nativeMediaHeaders(config, j.song.id),
              wifiOnly: j.refs.includes(PLAYBACK_CACHE_REF) ? false : wifiOnly,
            }))
          for (let i = 0; i < items.length; i += ENQUEUE_CHUNK) {
            void OfflineMedia.download({ items: items.slice(i, i + ENQUEUE_CHUNK) }).catch(() => {})
          }
        },

        setCacheMaxGb: (gb) => {
          const cacheMaxGb = Math.min(64, Math.max(0.25, Number.isFinite(gb) ? gb : DEFAULT_CACHE_MAX_GB))
          set({ cacheMaxGb })
          persistDownloadsNow()
          void trimPlaybackCache(new Set())
        },

        setCacheUpgradeMode: (cacheUpgradeMode) => {
          set({ cacheUpgradeMode })
          persistDownloadsNow()
        },

        setCacheUpgradeQuality: (cacheUpgradeQuality) => {
          set({ cacheUpgradeQuality })
          persistDownloadsNow()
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
          persistDownloadsNow()
          await enqueue(config, playable, key)
        },

        ensureCollectionRecord: (meta, songIds) => {
          const key = collectionKey(meta.kind, meta.id)
          const existing = get().collections[key]
          if (existing) {
            const nextIds = songIds.length ? songIds : existing.songIds
            const sameIds =
              nextIds.length === existing.songIds.length &&
              nextIds.every((sid, i) => sid === existing.songIds[i])
            if (
              (meta.name && meta.name !== existing.name) ||
              (meta.subtitle !== undefined && meta.subtitle !== existing.subtitle) ||
              (meta.coverArt !== undefined && meta.coverArt !== existing.coverArt) ||
              !sameIds
            ) {
              set((s) => ({
                collections: {
                  ...s.collections,
                  [key]: {
                    ...existing,
                    name: meta.name || existing.name,
                    subtitle: meta.subtitle ?? existing.subtitle,
                    coverArt: meta.coverArt ?? existing.coverArt,
                    songIds: nextIds,
                  },
                },
              }))
              persistDownloadsNow()
            }
            return
          }
          const hasRef =
            songIds.some(
              (id) =>
                get().tracks[id]?.refs.includes(key) || get().jobs[id]?.refs.includes(key),
            ) ||
            Object.values(get().tracks).some((t) => t.refs.includes(key)) ||
            Object.values(get().jobs).some((j) => j.refs.includes(key))
          if (!hasRef && !songIds.some((id) => get().tracks[id] || get().jobs[id])) return
          set((s) => ({
            collections: {
              ...s.collections,
              [key]: {
                ...meta,
                key,
                songIds: songIds.length
                  ? songIds
                  : Object.entries(s.tracks)
                      .filter(([, t]) => t.refs.includes(key))
                      .map(([id]) => id),
                addedAt: Date.now(),
              },
            },
          }))
          persistDownloadsNow()
        },

        syncCollection: (config, kind, id, songs, meta) => {
          const key = collectionKey(kind, id)
          let c = get().collections[key]
          if (isOffline()) return
          const playable = songs.filter((s) => !s.isDir && !s.isVideo)

          // Empty server list while we already track songs — treat as fetch failure
          if (playable.length === 0) {
            if (c?.songIds.length) return
            const hasRefs =
              Object.values(get().tracks).some((t) => t.refs.includes(key)) ||
              Object.values(get().jobs).some((j) => j.refs.includes(key))
            if (hasRefs) return
            return
          }

          if (!c) {
            const hasRefs =
              Object.values(get().tracks).some((t) => t.refs.includes(key)) ||
              Object.values(get().jobs).some((j) => j.refs.includes(key)) ||
              playable.some((s) => get().tracks[s.id]?.refs.includes(key))
            if (!hasRefs) return
            const sample = playable[0]!
            c = {
              key,
              kind,
              id,
              name: meta?.name || (kind === 'liked' ? 'Liked songs' : sample.album || 'Downloads'),
              subtitle: meta?.subtitle ?? sample.artist,
              coverArt: meta?.coverArt ?? sample.coverArt ?? sample.albumId,
              songIds: playable.map((s) => s.id),
              addedAt: Date.now(),
            }
            set((s) => ({ collections: { ...s.collections, [key]: c! } }))
            persistDownloadsNow()
          } else if (meta && (meta.name || meta.subtitle || meta.coverArt)) {
            set((s) => ({
              collections: {
                ...s.collections,
                [key]: {
                  ...c!,
                  name: meta.name || c!.name,
                  subtitle: meta.subtitle ?? c!.subtitle,
                  coverArt: meta.coverArt ?? c!.coverArt,
                },
              },
            }))
          }

          const nextIds = playable.map((s) => s.id)
          const nextSet = new Set(nextIds)
          const removed = c.songIds.filter((sid) => !nextSet.has(sid))
          const missing = playable.filter((s) => !get().tracks[s.id] && !get().jobs[s.id])
          const changed =
            removed.length > 0 ||
            nextIds.length !== c.songIds.length ||
            nextIds.some((sid, i) => c!.songIds[i] !== sid)
          if (changed) {
            set((s) => ({
              collections: { ...s.collections, [key]: { ...get().collections[key]!, songIds: nextIds } },
            }))
            persistDownloadsNow()
          }
          if (removed.length) void dropRefs(removed, key)
          if (missing.length) void enqueue(config, missing, key)
        },

        removeCollection: async (key) => {
          const c = get().collections[key]
          if (!c) {
            // Still drop refs if the row is gone but tracks keep the key
            const ids = [
              ...Object.entries(get().tracks)
                .filter(([, t]) => t.refs.includes(key))
                .map(([id]) => id),
              ...Object.entries(get().jobs)
                .filter(([, j]) => j.refs.includes(key))
                .map(([id]) => id),
            ]
            if (ids.length) await dropRefs(ids, key)
            return
          }
          set((s) => {
            const collections = { ...s.collections }
            delete collections[key]
            return { collections }
          })
          persistDownloadsNow()
          await dropRefs(c.songIds, key)
        },

        removeSongs: async (ids) => {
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
          persistDownloadsNow()
          if (ids.length) await OfflineMedia.cancel({ ids }).catch(() => {})
        },

        removeAll: async () => {
          const ids = Object.keys(get().jobs)
          set({ tracks: {}, collections: {}, jobs: {} })
          clearProgress(ids)
          persistDownloadsNow()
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
                const now = Date.now()

                // Touch access time for the warm window; do NOT drop cache refs when leaving it
                const tracks = { ...get().tracks }
                const jobs = { ...get().jobs }
                let touched = false
                for (const song of playable) {
                  if (tracks[song.id]) {
                    const next = withRef(tracks[song.id].refs, PLAYBACK_CACHE_REF)
                    tracks[song.id] = {
                      ...tracks[song.id],
                      refs: next,
                      lastAccessAt: now,
                    }
                    touched = true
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
                if (touched) {
                  set({ tracks, jobs })
                  persistDownloadsNow()
                }

                // Trim cache-only tracks over budget (keep warm window)
                await trimPlaybackCache(want)

                // Fetch missing as mp3-320 — allow cellular for the ahead window
                const items: DownloadItem[] = []
                const jobsNext = { ...get().jobs }
                for (const song of playable) {
                  if (get().tracks[song.id]) continue
                  const existing = jobsNext[song.id]
                  if (existing && existing.status !== 'failed') continue
                  const { url, ext } = offlineTrackSource(config, song, 'mp3-320')
                  const file = `${safeFileStem(song.id)}.${ext}`
                  const headers = nativeMediaHeaders(config, song.id)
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
                const coverIds = new Set(playable.map(coverIdOf).filter(Boolean) as string[])
                for (const id of coverIds) {
                  void ensureCoverCached(config, id, PINNED_COVER_SIZE).catch(() => {})
                }

                if (items.length) {
                  set({ jobs: jobsNext })
                  persistDownloadsNow()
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
                }

                void runCacheUpgrades(config, playable.map((s) => s.id))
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
          if (!get().jobs[id] && !pendingUpgrades.has(id)) return
          useDownloadProgress.setState({ [id]: { written, total } })
        })
        void OfflineMedia.addListener('downloadComplete', ({ id, file, size }) => {
          clearProgress([id])
          const upgrade = pendingUpgrades.get(id)
          if (upgrade) {
            pendingUpgrades.delete(id)
            const oldFile = upgrade.oldFile
            set((s) => {
              const t = s.tracks[id]
              if (!t) return s
              return {
                tracks: {
                  ...s.tracks,
                  [id]: {
                    ...t,
                    file,
                    size,
                    quality: upgrade.quality,
                    lastAccessAt: Date.now(),
                  },
                },
              }
            })
            persistDownloadsNow()
            if (oldFile && oldFile !== file) {
              void OfflineMedia.removeTracks({ files: [oldFile] }).catch(() => {})
            }
            return
          }
          const job = get().jobs[id]
          if (!job) {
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
                  lastAccessAt: job.refs.includes(PLAYBACK_CACHE_REF) ? Date.now() : undefined,
                  refs: job.refs,
                },
              },
            }
          })
          persistDownloadsNow()
        })
        void OfflineMedia.addListener('downloadFailed', ({ id, error, cancelled }) => {
          if (pendingUpgrades.has(id)) {
            pendingUpgrades.delete(id)
            clearProgress([id])
            return
          }
          if (cancelled) {
            clearProgress([id])
            return
          }
          markFailed([id], error)
        })

        try {
          const [{ files }, { ids: activeIds }, diskMeta] = await Promise.all([
            OfflineMedia.listTracks(),
            OfflineMedia.activeDownloads(),
            loadDiskTracksMeta(),
          ])
          const onDisk = new Map(files.map((f) => [f.file, f.size]))
          const active = new Set(activeIds)
          const tracks = { ...get().tracks }
          const jobs = { ...get().jobs }
          const known = new Set<string>()

          for (const [id, t] of Object.entries(tracks)) {
            if (onDisk.has(t.file)) {
              known.add(t.file)
              // Fill stub holes from the on-disk mirror when IDB came back empty-ish
              if (isStubSong(t.song) && diskMeta[id]?.song && !isStubSong(diskMeta[id].song)) {
                tracks[id] = {
                  ...t,
                  song: diskMeta[id].song,
                  quality: diskMeta[id].quality || t.quality,
                  refs: diskMeta[id].refs?.length ? diskMeta[id].refs : t.refs,
                  addedAt: diskMeta[id].addedAt || t.addedAt,
                  lastAccessAt: diskMeta[id].lastAccessAt ?? t.lastAccessAt,
                }
              }
            } else delete tracks[id]
          }
          for (const [id, j] of Object.entries(jobs)) {
            const size = onDisk.get(j.file)
            if (size && !active.has(id) && !tracks[id]) {
              tracks[id] = {
                song: j.song,
                file: j.file,
                size,
                quality: j.quality,
                addedAt: Date.now(),
                lastAccessAt: j.refs.includes(PLAYBACK_CACHE_REF) ? Date.now() : undefined,
                refs: j.refs,
              }
              delete jobs[id]
              known.add(j.file)
            } else if (!active.has(id) && j.status === 'queued') {
              jobs[id] = { ...j, status: 'failed', error: 'interrupted' }
            } else {
              known.add(j.file)
            }
          }

          // Adopt unknown on-disk files instead of mass-deleting (IDB loss recovery)
          for (const [file, size] of onDisk) {
            if (known.has(file)) continue
            // Skip in-progress upgrade temps still referenced
            const id = songIdFromFile(file)
            if (!id) continue
            if (tracks[id] || jobs[id]) {
              // Different file for same id — keep store's file; leave the extra for now
              // unless it's clearly an upgrade leftover with the track already pointing elsewhere
              if (tracks[id] && tracks[id].file !== file) {
                // Prefer keeping the tracked file; delete the orphan alternate
                void OfflineMedia.removeTracks({ files: [file] }).catch(() => {})
              }
              known.add(file)
              continue
            }
            const saved = diskMeta[id]
            tracks[id] = {
              song: saved?.song && !isStubSong(saved.song) ? saved.song : stubSong(id),
              file,
              size,
              quality: saved?.quality || 'mp3-320',
              addedAt: saved?.addedAt || Date.now(),
              lastAccessAt: saved?.lastAccessAt,
              refs: saved?.refs?.length ? saved.refs : [SINGLE_REF],
            }
            known.add(file)
          }

          set({ tracks, jobs })
          rebuildCollectionsFromRefs()
          persistDownloadsNow()
          scheduleTracksMetaWrite()
        } catch (err) {
          console.warn('[cirrus] downloads reconcile failed', err)
        }

        set({ initialized: true })
        resumePending()
        void refreshStubMetadata(useConfigStore.getState().server)
        onReconnect(() => {
          resumePending()
          void refreshStubMetadata(useConfigStore.getState().server)
        })
        watchLiked()
      }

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

      function watchLiked() {
        let last = useLikedStore.getState().songs
        useLikedStore.subscribe((s) => {
          if (s.songs === last) return
          last = s.songs
          const config = useConfigStore.getState().server
          if (!config || !get().collections[LIKED_KEY] || !s.hydrated) return
          get().syncCollection(config, 'liked', LIKED_KEY, s.songs, { name: 'Liked songs' })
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
        cacheMaxGb: s.cacheMaxGb,
        cacheUpgradeMode: s.cacheUpgradeMode,
        cacheUpgradeQuality: s.cacheUpgradeQuality,
      }),
    },
  ),
)
