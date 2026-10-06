import { useEffect, useRef, useState, type Ref } from 'react'
import type { Album, Song } from '../api/types'
import { useConfigStore } from '../stores/config'
import { useEnrichmentStore } from '../stores/enrichment'
import { coverArtUrl } from '../api/subsonic'
import {
  cachedCoverSrc,
  coverCacheEnabled,
  ensureCoverCached,
  forgetCachedCoverSrc,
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
}

export function CoverArt({
  id,
  size = 300,
  className = '',
  alt = '',
  song = null,
  album = null,
  preferExternal = false,
  priority = false,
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

  const [localFailed, setLocalFailed] = useState(false)
  const [visible, setVisible] = useState(priority)
  const rootRef = useRef<HTMLElement | null>(null)

  // iOS: covers load from the native on-disk cache (fetched natively on a miss)
  const nativeCache = coverCacheEnabled()
  const cacheReady = useCoverCacheStore((s) => s.ready)
  const offline = useNetworkStore((s) => s.offline)
  // Bumped when a purged disk file is forgotten so diskSrc is recomputed
  const [, setDiskRetry] = useState(0)
  const diskSrc =
    nativeCache && cacheReady && id ? cachedCoverSrc(id, requestSize) : null
  const [fetchedSrc, setFetchedSrc] = useState<string | null>(null)
  const [nativeFailed, setNativeFailed] = useState(false)

  useEffect(() => {
    setLocalFailed(false)
    setFetchedSrc(null)
    setNativeFailed(false)
  }, [id, song?.id, album?.id, requestSize])

  useEffect(() => {
    if (!nativeCache || !cacheReady || !visible || !server || !id) return
    if (diskSrc || offline) return
    let cancelled = false
    ensureCoverCached(server, id, requestSize)
      .then((src) => {
        if (cancelled) return
        if (src) setFetchedSrc(src)
        else setNativeFailed(true)
      })
      .catch(() => {
        if (!cancelled) setNativeFailed(true)
      })
    return () => {
      cancelled = true
    }
  }, [nativeCache, cacheReady, visible, server, id, requestSize, diskSrc, offline])

  // What to show for the server cover; null while the native fetch is pending
  const serverDisplay = nativeCache
    ? diskSrc || fetchedSrc || (nativeFailed && !offline ? serverSrc : null)
    : serverSrc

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
  useEffect(() => {
    if (!visible || !enabled) return
    if (externalUrl) return
    if (serverSrc && !localFailed && !preferExternal) return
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
    localFailed,
    preferExternal,
    song,
    album,
    ensureCover,
    ensureAlbumCover,
  ])

  // Prefer real server art; external only after local failure or preferExternal
  const src =
    preferExternal && externalUrl
      ? externalUrl
      : !localFailed && serverSrc
        ? serverDisplay
        : externalUrl

  const setRef: Ref<HTMLElement> = (node) => {
    rootRef.current = node
  }

  // On-disk covers are local reads — no need to wait for the viewport check
  if (!src || (!visible && src !== diskSrc)) {
    return (
      <div
        ref={setRef as Ref<HTMLDivElement>}
        className={`cover-art cover-art--placeholder ${className}`}
        aria-hidden
      >
        <IconMusic size={Math.min(40, size / 4)} />
      </div>
    )
  }

  return (
    <img
      ref={setRef as Ref<HTMLImageElement>}
      key={src}
      className={`cover-art ${className}`}
      src={src}
      alt={alt}
      loading={priority ? 'eager' : 'lazy'}
      decoding="async"
      // Hint the browser this is display-sized (not full album art)
      width={size}
      height={size}
      draggable={false}
      onError={() => {
        if (diskSrc && src === diskSrc && forgetCachedCoverSrc(diskSrc)) {
          setDiskRetry((n) => n + 1)
          return
        }
        if (src === serverDisplay && !localFailed) {
          setLocalFailed(true)
        }
      }}
      onLoad={(e) => {
        // Cirrus used to serve a 1×1 PNG for missing art; treat tiny images
        // as missing so enrichment can replace them.
        if (src !== serverDisplay || localFailed) return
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
