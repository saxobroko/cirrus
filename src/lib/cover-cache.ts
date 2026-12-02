/**
 * Native cover-art cache (iOS). The service worker that caches covers on the
 * web is disabled in the app shell, so covers are fetched natively into the
 * app's storage and shown from there — once seen, a cover never needs the
 * network again. Covers for downloaded music are "pinned" outside Caches so
 * iOS can't purge them.
 */

import { create } from 'zustand'
import type { ServerConfig } from '../api/types'
import { coverArtUrl, nativeMediaHeaders } from '../api/subsonic'
import {
  loadOfflineDirs,
  offlineDirs,
  offlineFileSrc,
  OfflineMedia,
  offlineSupported,
  safeFileStem,
} from './offline-media'

/** Size buckets CoverArt requests (see coverRequestSize) */
const SIZES = [128, 200, 300, 400, 600, 800, 1200]
/** Tiny first paint while the display-sized cover is still downloading */
export const THUMB_COVER_SIZE = 128
export const PINNED_COVER_SIZE = 600
const CACHE_MAX_FILES = 2000
const MAX_CONCURRENT = 4

const cached = new Set<string>()
const pinned = new Set<string>()

/** Bumps when the cache becomes usable so covers re-resolve */
export const useCoverCacheStore = create<{ ready: boolean }>(() => ({ ready: false }))

export function coverCacheEnabled(): boolean {
  return offlineSupported()
}

function coverFile(id: string, size: number): string {
  return `${safeFileStem(id)}_${size}.jpg`
}

let initPromise: Promise<void> | null = null

export function initCoverCache(): Promise<void> {
  if (!coverCacheEnabled()) return Promise.resolve()
  if (!initPromise) {
    initPromise = (async () => {
      const dirs = await loadOfflineDirs()
      if (!dirs) {
        // Covers fall back to the network (CoverArt treats a null fetch as a miss)
        useCoverCacheStore.setState({ ready: true })
        return
      }
      // The native listing queues behind other launch file work, so start from the
      // index saved last session (only valid while the container path is unchanged)
      const saved = loadIndex()
      const fromIndex = saved?.coversDir === dirs.coversDir
      if (saved && fromIndex) {
        for (const f of saved.cached) cached.add(f)
        for (const f of saved.pinned) pinned.add(f)
        useCoverCacheStore.setState({ ready: true })
      }
      try {
        const list = await OfflineMedia.listCovers()
        const onDisk = new Set([...list.cached, ...list.pinned])
        if (saved && fromIndex) {
          for (const f of saved.cached) if (!onDisk.has(f)) cached.delete(f)
          for (const f of saved.pinned) if (!onDisk.has(f)) pinned.delete(f)
        }
        for (const f of list.cached) cached.add(f)
        for (const f of list.pinned) pinned.add(f)
        saveIndex()
      } catch (err) {
        console.warn('[cirrus] cover cache init failed', err)
      }
      useCoverCacheStore.setState({ ready: true })
      // Trimming re-scans and sorts the whole folder — keep it off the launch path
      window.setTimeout(trimCache, TRIM_DELAY_MS)
    })()
  }
  return initPromise
}

const TRIM_DELAY_MS = 30_000

function trimCache() {
  void OfflineMedia.trimCoverCache({ max: CACHE_MAX_FILES })
    .then(({ removed }) => {
      for (const f of removed) cached.delete(f)
      if (removed.length) saveIndex()
    })
    .catch(() => {})
}

/* ── Saved index ─────────────────────────────────────────────── */

const INDEX_KEY = 'cirrus-cover-index'

interface CoverIndex {
  coversDir: string
  cached: string[]
  pinned: string[]
}

function loadIndex(): CoverIndex | null {
  try {
    const raw = localStorage.getItem(INDEX_KEY)
    return raw ? (JSON.parse(raw) as CoverIndex) : null
  } catch {
    return null
  }
}

let indexTimer: ReturnType<typeof setTimeout> | null = null

function saveIndex() {
  if (indexTimer) clearTimeout(indexTimer)
  indexTimer = setTimeout(() => {
    indexTimer = null
    const dirs = offlineDirs()
    if (!dirs) return
    try {
      const index: CoverIndex = {
        coversDir: dirs.coversDir,
        cached: [...cached],
        pinned: [...pinned],
      }
      localStorage.setItem(INDEX_KEY, JSON.stringify(index))
    } catch {
      /* quota — the native listing still works, just later */
    }
  }, 2000)
}

function srcFor(file: string): string | null {
  const dirs = offlineDirs()
  if (!dirs) return null
  if (pinned.has(file)) return offlineFileSrc(dirs.pinnedCoversDir, file)
  if (cached.has(file)) return offlineFileSrc(dirs.coversDir, file)
  return null
}

/**
 * Best on-disk cover for `id` toward `preferSize`: exact first, then a larger
 * one, then any smaller. Preferring disk over network stops downloaded/pinned
 * art from re-streaming when the UI asks for a bigger bucket.
 */
export function bestCachedCover(
  id: string | undefined,
  preferSize: number,
): { src: string; size: number } | null {
  if (!id || !useCoverCacheStore.getState().ready) return null
  const exact = srcFor(coverFile(id, preferSize))
  if (exact) return { src: exact, size: preferSize }
  for (const s of SIZES) {
    if (s <= preferSize) continue
    const hit = srcFor(coverFile(id, s))
    if (hit) return { src: hit, size: s }
  }
  for (const s of [...SIZES].reverse()) {
    if (s >= preferSize) continue
    const hit = srcFor(coverFile(id, s))
    if (hit) return { src: hit, size: s }
  }
  return null
}

/** Cached cover URL for `id` at/near `size` (null when nothing is on disk). */
export function cachedCoverSrc(id: string | undefined, size: number): string | null {
  return bestCachedCover(id, size)?.src ?? null
}

/** True when any size of this cover is already on disk (pinned or cached). */
export function isCoverOnDisk(id: string | undefined): boolean {
  return Boolean(id && cachedCoverSrc(id, PINNED_COVER_SIZE))
}

/** True when disk already has this cover at `size` or larger. */
export function hasCoverAtLeast(id: string | undefined, size: number): boolean {
  const best = bestCachedCover(id, size)
  return Boolean(best && best.size >= size)
}

/** A cached file failed to load (iOS can purge Caches) — forget it so it's fetched again */
export function forgetCachedCoverSrc(src: string): boolean {
  const dirs = offlineDirs()
  if (!dirs) return false
  for (const f of cached) {
    if (offlineFileSrc(dirs.coversDir, f) === src) {
      cached.delete(f)
      saveIndex()
      return true
    }
  }
  return false
}

/* ── Fetch queue ─────────────────────────────────────────────── */

const inflight = new Map<string, Promise<string | null>>()
const waiting: (() => void)[] = []
let active = 0

function slot(): Promise<void> {
  if (active < MAX_CONCURRENT) {
    active += 1
    return Promise.resolve()
  }
  return new Promise((resolve) => waiting.push(() => resolve()))
}

function release() {
  const next = waiting.shift()
  if (next) next()
  else active -= 1
}

/** Fetch a cover into the native cache; resolves its file URL (null when unavailable) */
export function ensureCoverCached(
  config: ServerConfig,
  id: string,
  size: number,
  opts?: { pinned?: boolean },
): Promise<string | null> {
  if (!coverCacheEnabled()) return Promise.resolve(null)
  const file = coverFile(id, size)
  const want = Boolean(opts?.pinned)
  if (want ? pinned.has(file) : pinned.has(file) || cached.has(file)) {
    return Promise.resolve(srcFor(file))
  }
  const key = `${want ? 'p' : 'c'}:${file}`
  const existing = inflight.get(key)
  if (existing) return existing

  const url = coverArtUrl(config, id, size)
  if (!url) return Promise.resolve(null)
  const job = (async () => {
    await initCoverCache()
    await slot()
    try {
      await OfflineMedia.cacheCover({
        file,
        url,
        headers: nativeMediaHeaders(config, id),
        pinned: want,
      })
      ;(want ? pinned : cached).add(file)
      saveIndex()
      return srcFor(file)
    } finally {
      release()
      inflight.delete(key)
    }
  })()
  inflight.set(key, job)
  return job
}

/** Drop pinned art that no downloaded music references any more */
export async function unpinCovers(ids: string[]): Promise<void> {
  if (!coverCacheEnabled() || !ids.length) return
  const files = ids.map((id) => coverFile(id, PINNED_COVER_SIZE)).filter((f) => pinned.has(f))
  if (!files.length) return
  await OfflineMedia.removePinnedCovers({ files }).catch(() => {})
  for (const f of files) pinned.delete(f)
  saveIndex()
}

export function forgetAllPinnedCovers() {
  pinned.clear()
  saveIndex()
}

export async function clearCoverCache(): Promise<void> {
  if (!coverCacheEnabled()) return
  await OfflineMedia.clearCoverCache().catch(() => {})
  cached.clear()
  saveIndex()
}

/**
 * Quietly pin tiny thumbs for covers the user already cares about (recent
 * albums / songs). Runs after launch so Home / History / Jump-back-in paint
 * from disk instead of a blank placeholder — even for music that isn't
 * downloaded. Full display sizes still load progressively on first view.
 */
export async function warmFrequentCovers(
  config: ServerConfig,
  ids: Array<string | undefined | null>,
): Promise<void> {
  if (!coverCacheEnabled()) return
  await initCoverCache()
  const seen = new Set<string>()
  for (const id of ids) {
    if (!id || seen.has(id)) continue
    seen.add(id)
    if (seen.size > 64) break
    if (hasCoverAtLeast(id, THUMB_COVER_SIZE)) continue
    void ensureCoverCached(config, id, THUMB_COVER_SIZE).catch(() => {})
  }
}
