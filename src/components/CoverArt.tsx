import { useEffect, useRef, useState, type Ref } from 'react'
import type { Album, Song } from '../api/types'
import { useConfigStore } from '../stores/config'
import { useEnrichmentStore } from '../stores/enrichment'
import { coverArtUrl } from '../api/subsonic'
import {
  bestCachedCover,
  coverCacheEnabled,
  ensureCoverCached,
  forgetCachedCoverSrc,
  hasCoverAtLeast,
  THUMB_COVER_SIZE,
  useCoverCacheStore,
} from '../lib/cover-cache'
import { useNetworkStore } from '../lib/network'
import { IconMusic } from './Icons'

/**
 * Cap request size to a Subsonic-friendly bucket.
 * Oversized requests used to pull multi‑MB originals for tiny grid thumbs.
 */
export function coverRequestSize(displaySize: number): number {
  if (displaySize <= 80) return 128
  if (displaySize <= 160) return 200
  if (displaySize <= 280) return 300
  if (displaySize <= 420) return 400
  if (displaySize <= 640) return 600
  if (displaySize <= 900) return 800
  return 1200
}

interface CoverArtProps {
  id?: string
  size?: number
  className?: string
  alt?: string
  /**
   * Song context — used for online track/album art lookup when the server
   * has no real cover (404 / tiny placeholder).
   */
  song?: Song | null
  /**
   * Album context — for Albums page grids / album detail.
   */
  album?: Pick<Album, 'id' | 'name' | 'artist'> | null
  /**
   * Force external art first (e.g. lightbox after enrichment already found a cover).
   * Default is server/embedded first.
   */
  preferExternal?: boolean
  /**
   * Eager load (player bar / now playing). Grids stay lazy.
   */
  priority?: boolean
  /**
   * Optional letter / short label when no art is available (artist grid).
   */
  fallbackLabel?: string
}

type SizedSrc = { src: string; size: number }

export function CoverArt({
  id,
  size = 300,
  className = '',
  alt = '',
  song = null,
  album = null,
  preferExternal = false,
  priority = false,
  fallbackLabel,
}: CoverArtProps) {
  const server = useConfigStore((s) => s.server)
  const enabled = useEnrichmentStore((s) => s.enabled)
  const ensureCover = useEnrichmentStore((s) => s.ensureCover)
  const ensureAlbumCover = useEnrichmentStore((s) => s.ensureAlbumCover)

  const songExternal = useEnrichmentStore((s) =>
    song?.id ? (s.cache[song.id]?.cover?.url ?? null) : null,
  )
  const albumExternal = useEnrichmentStore((s) =>
    album?.id ? (s.albumCovers[album.id]?.url ?? null) : null,
  )

  const externalUrl = songExternal || albumExternal
  const requestSize = coverRequestSize(size)
  const serverSrc = server && id ? coverArtUrl(server, id, requestSize) : null
  const thumbSrc = server && id ? coverArtUrl(server, id, THUMB_COVER_SIZE) : null
  const wantsProgressive = requestSize > THUMB_COVER_SIZE

  const [localFailed, setLocalFailed] = useState(false)
  const [visible, setVisible] = useState(priority)
  const rootRef = useRef<HTMLElement | null>(null)

  // iOS: covers load from the native on-disk cache (fetched natively on a miss)
  const nativeCache = coverCacheEnabled()
  const cacheReady = useCoverCacheStore((s) => s.ready)
  const offline = useNetworkStore((s) => s.offline)
  // Bumped when a purged disk file is forgotten so diskBest is recomputed
  const [, setDiskRetry] = useState(0)
  const diskBest =
    nativeCache && cacheReady && id ? bestCachedCover(id, requestSize) : null
  const [fetched, setFetched] = useState<SizedSrc | null>(null)
  const [webSrc, setWebSrc] = useState<SizedSrc | null>(null)
  const [nativeFailed, setNativeFailed] = useState(false)

  useEffect(() => {
    setLocalFailed(false)
    setFetched(null)
    setNativeFailed(false)
    setWebSrc(null)
  }, [id, song?.id, album?.id, requestSize])

  // Progressive native fetch: paint any on-disk size immediately, then pull a
  // tiny thumb (if needed) and finally the display bucket. Non-downloaded
  // covers stay in the browsing cache once seen — revisits should not blank.
  //
  // Deps intentionally omit diskBest: updating the in-memory index after the
  // thumb lands must not cancel the in-flight display-size download.
  useEffect(() => {
    if (!nativeCache || !cacheReady || !visible || !server || !id) return
    if (offline) return
    if (hasCoverAtLeast(id, requestSize)) return

    let cancelled = false
    ;(async () => {
      try {
        if (!hasCoverAtLeast(id, THUMB_COVER_SIZE) && wantsProgressive) {
          const thumb = await ensureCoverCached(server, id, THUMB_COVER_SIZE)
          if (cancelled) return
          if (thumb) setFetched({ src: thumb, size: THUMB_COVER_SIZE })
        }
        if (hasCoverAtLeast(id, requestSize)) return
        const full = await ensureCoverCached(server, id, requestSize)
        if (cancelled) return
        if (full) setFetched({ src: full, size: requestSize })
        else if (!bestCachedCover(id, requestSize)) setNativeFailed(true)
      } catch {
        if (!cancelled && !bestCachedCover(id, requestSize)) setNativeFailed(true)
      }
    })()

    return () => {
      cancelled = true
    }
  }, [
    nativeCache,
    cacheReady,
    visible,
    server,
    id,
    requestSize,
    wantsProgressive,
    offline,
  ])

  // Web progressive: paint the tiny URL first, swap when the display size loads.
  // The service worker is cache-first for getCoverArt, so revisits stay instant.
  // If the display URL is already in memory/HTTP cache, skip the thumb→blur path
  // (that flicker is obvious when remounting home after swipe-back).
  useEffect(() => {
    if (nativeCache || !visible) return
    if (!serverSrc) {
      setWebSrc(null)
      return
    }
    if (!wantsProgressive || !thumbSrc) {
      setWebSrc({ src: serverSrc, size: requestSize })
      return
    }

    let cancelled = false
    const probe = new Image()
    probe.src = serverSrc
    if (probe.complete && probe.naturalWidth > 2) {
      setWebSrc({ src: serverSrc, size: requestSize })
      return
    }

    setWebSrc({ src: thumbSrc, size: THUMB_COVER_SIZE })
    const img = new Image()
    img.decoding = 'async'
    img.onload = () => {
      if (!cancelled) setWebSrc({ src: serverSrc, size: requestSize })
    }
    img.onerror = () => {
      /* keep thumb */
    }
    img.src = serverSrc
    return () => {
      cancelled = true
      img.onload = null
      img.onerror = null
    }
  }, [nativeCache, visible, serverSrc, thumbSrc, wantsProgressive, requestSize])

  // Pick the sharpest local source we have (disk or progressive fetch).
  const nativeBest: SizedSrc | null = (() => {
    if (!nativeCache) return null
    if (diskBest && fetched) {
      return fetched.size >= diskBest.size ? fetched : diskBest
    }
    return fetched ?? diskBest
  })()

  // Native shell: only local file URLs — never put an http coverArt URL in <img>
  // (that would re-stream art that is already pinned/cached for downloads).
  const serverDisplay = nativeCache ? (nativeBest?.src ?? null) : (webSrc?.src ?? null)
  // Soft blur only for the tiny first paint — not for near-display upgrades (300→400)
  const lowRes = nativeCache
    ? Boolean(
        nativeBest &&
          nativeBest.size <= THUMB_COVER_SIZE &&
          requestSize > THUMB_COVER_SIZE,
      )
    : Boolean(webSrc && webSrc.size <= THUMB_COVER_SIZE && requestSize > THUMB_COVER_SIZE)

  // Only load / enrich when the cover is near the viewport (grids can be huge).
  // Always fall back to visible after a beat so IntersectionObserver edge-cases
  // never leave album tiles stuck as permanent placeholders.
  useEffect(() => {
    if (priority) {
      setVisible(true)
      return
    }
    const el = rootRef.current
    if (!el || typeof IntersectionObserver === 'undefined') {
      setVisible(true)
      return
    }
    let done = false
    const mark = () => {
      if (done) return
      done = true
      setVisible(true)
    }
    const io = new IntersectionObserver(
      ([entry]) => {
        if (entry?.isIntersecting) {
          mark()
          io.disconnect()
        }
      },
      { rootMargin: '400px 0px' },
    )
    io.observe(el)
    // Safety: if never observed (hidden tab, zero-size parent), still load
    const fallback = window.setTimeout(mark, 2500)
    return () => {
      io.disconnect()
      window.clearTimeout(fallback)
    }
  }, [song?.id, album?.id, id, priority])

  // Online art only when local is missing/failed (or explicitly preferred).
  // Keeps correct embedded covers; fills gaps for untagged files.
  const localCoverFailed =
    localFailed || (nativeCache && nativeFailed && !nativeBest)
  useEffect(() => {
    if (!visible || !enabled) return
    if (externalUrl) return
    if (serverDisplay && !localCoverFailed && !preferExternal) return
    if (!nativeCache && serverSrc && !localFailed && !preferExternal) return
    if (!song && !album) return

    let cancelled = false
    ;(async () => {
      if (song) {
        await ensureCover(song)
      } else if (album) {
        await ensureAlbumCover(album)
      }
      if (cancelled) return
    })()

    return () => {
      cancelled = true
    }
  }, [
    visible,
    enabled,
    externalUrl,
    serverSrc,
    serverDisplay,
    localFailed,
    localCoverFailed,
    preferExternal,
    nativeCache,
    song,
    album,
    ensureCover,
    ensureAlbumCover,
  ])

  // Prefer on-disk / native-cached server art; external only after failure
  const src =
    preferExternal && externalUrl
      ? externalUrl
      : serverDisplay && !localFailed
        ? serverDisplay
        : externalUrl

  const setRef: Ref<HTMLElement> = (node) => {
    rootRef.current = node
  }

  const diskSrc = diskBest?.src ?? null
  // Prefer a known URL over a placeholder flash while IntersectionObserver wakes
  const paintSrc = src || (!visible ? diskSrc : null) || null

  if (!paintSrc) {
    const label = fallbackLabel?.trim()
    return (
      <div
        ref={setRef as Ref<HTMLDivElement>}
        className={`cover-art cover-art--placeholder ${label ? 'cover-art--letter' : ''} ${className}`}
        aria-hidden
      >
        {label ? (
          <span className="cover-art-letter">{label.slice(0, 1).toUpperCase()}</span>
        ) : (
          <IconMusic size={Math.min(40, size / 4)} />
        )}
      </div>
    )
  }

  return (
    <img
      ref={setRef as Ref<HTMLImageElement>}
      // Stable key so thumb → full upgrades don't remount into a blank flash
      key={id || 'cover'}
      className={`cover-art ${lowRes ? 'cover-art--lowres' : 'cover-art--ready'} ${className}`}
      src={paintSrc}
      alt={alt}
      loading={priority ? 'eager' : 'lazy'}
      decoding="async"
      // Hint the browser this is display-sized (not full album art)
      width={size}
      height={size}
      draggable={false}
      onError={() => {
        if (diskSrc && paintSrc === diskSrc && forgetCachedCoverSrc(diskSrc)) {
          setDiskRetry((n) => n + 1)
          return
        }
        if (paintSrc === serverDisplay && !localFailed) {
          setLocalFailed(true)
        }
      }}
      onLoad={(e) => {
        // Cirrus used to serve a 1×1 PNG for missing art; treat tiny images
        // as missing so enrichment can replace them.
        if (paintSrc !== serverDisplay || localFailed) return
        const img = e.currentTarget
        if (
          img.naturalWidth > 0 &&
          img.naturalHeight > 0 &&
          img.naturalWidth <= 2 &&
          img.naturalHeight <= 2
        ) {
          setLocalFailed(true)
        }
      }}
    />
  )
}
