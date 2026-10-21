import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import type { Album } from '../api/types'
import { CoverArt } from './CoverArt'
import { useLibraryStore } from '../stores/library'
import { useConfigStore } from '../stores/config'
import { playAlbum, queueAlbum, goToArtist } from '../lib/media-actions'
import { IconPlay, IconRefresh, IconPlus, IconUsers } from './Icons'
import { useLongPress } from '../lib/use-long-press'
import { openActionSheet } from '../stores/actionSheet'

/** First paint budget — mounting ~300 cover tiles at once jetsams iOS WKWebView. */
const RENDER_INITIAL = 36
const RENDER_CHUNK = 36

export function AlbumGrid({
  albums,
  title,
  loading,
  onSync,
  syncing,
  headerAction,
  compact = false,
}: {
  albums: Album[]
  title?: string
  loading?: boolean
  /** Optional sync/refresh handler (e.g. Recently added) */
  onSync?: () => void
  syncing?: boolean
  headerAction?: ReactNode
  /** Denser grid (smaller covers, more columns) */
  compact?: boolean
}) {
  const server = useConfigStore((s) => s.server)
  const loadAlbum = useLibraryStore((s) => s.loadAlbum)
  const longPress = useLongPress<Album>((album) => openActionSheet({ kind: 'album', album }))

  const showLoading = Boolean(loading && albums.length === 0)

  // Progressive mount (same idea as SongTable) so Albums doesn't black-screen
  // the Capacitor WebView under cover-decode + native cache pressure.
  const [renderLimit, setRenderLimit] = useState(RENDER_INITIAL)
  useEffect(() => {
    setRenderLimit(RENDER_INITIAL)
  }, [albums])
  const visibleAlbums = useMemo(
    () => albums.slice(0, renderLimit),
    [albums, renderLimit],
  )
  const hasMore = renderLimit < albums.length
  const sentinelRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!hasMore) return
    const el = sentinelRef.current
    if (!el) return
    const io = new IntersectionObserver(
      (entries) => {
        if (!entries.some((e) => e.isIntersecting)) return
        setRenderLimit((n) => Math.min(n + RENDER_CHUNK, albums.length))
      },
      { root: null, rootMargin: '800px 0px' },
    )
    io.observe(el)
    return () => io.disconnect()
  }, [hasMore, albums.length, renderLimit])

  // Prefer the 200px request bucket — full 280/300 tiles × dozens of cards
  // was a major contributor to the Albums WebView jetsam on device.
  const coverSize = compact ? 160 : 200

  return (
    <section className="content-section">
      {(title || onSync || headerAction) && (
        <div className="section-title-row">
          {title && <h2 className="section-title">{title}</h2>}
          <div className="section-title-actions">
            {headerAction}
            {onSync && (
              <button
                type="button"
                className={`btn btn-ghost btn-sm sync-btn ${syncing ? 'is-syncing' : ''}`}
                onClick={onSync}
                disabled={syncing}
                title="Refresh recently added"
                aria-label="Sync recently added"
              >
                <IconRefresh size={15} />
                <span>{syncing ? 'Syncing…' : 'Sync'}</span>
              </button>
            )}
          </div>
        </div>
      )}
      {showLoading && <div className="loading">Loading…</div>}
      {!showLoading && albums.length === 0 && (
        <div className="empty">No albums found</div>
      )}
      <div className={`album-grid ${compact ? 'album-grid--compact' : ''}`}>
        {visibleAlbums.map((album, i) => (
          <div
            key={album.id}
            className="album-card-wrap"
            style={{ ['--stagger' as string]: `${Math.min(i, 12) * 18}ms` }}
          >
            <button
              type="button"
              className="album-card"
              onClick={() => server && loadAlbum(server, album.id)}
              {...longPress(album)}
            >
              <div className="album-card-art">
                <CoverArt
                  album={album}
                  id={album.coverArt || album.id}
                  size={coverSize}
                  alt={album.name}
                />
                <div
                  className="card-actions"
                  role="group"
                  aria-label={`Actions for ${album.name}`}
                >
                  <button
                    type="button"
                    className="icon-btn card-action-primary"
                    title="Play"
                    aria-label={`Play ${album.name}`}
                    onClick={(e) => {
                      e.stopPropagation()
                      if (server) void playAlbum(server, album).catch(() => {})
                    }}
                  >
                    <IconPlay size={18} />
                  </button>
                  <button
                    type="button"
                    className="icon-btn"
                    title="Add to queue"
                    aria-label={`Queue ${album.name}`}
                    onClick={(e) => {
                      e.stopPropagation()
                      if (server) void queueAlbum(server, album.id).catch(() => {})
                    }}
                  >
                    <IconPlus size={14} />
                  </button>
                  {album.artistId && (
                    <button
                      type="button"
                      className="icon-btn"
                      title="Go to artist"
                      aria-label={`Artist ${album.artist || ''}`}
                      onClick={(e) => {
                        e.stopPropagation()
                        goToArtist(server, album.artistId)
                      }}
                    >
                      <IconUsers size={14} />
                    </button>
                  )}
                </div>
              </div>
              <div className="album-card-name">{album.name}</div>
              <div className="album-card-artist">{album.artist}</div>
            </button>
          </div>
        ))}
      </div>
      {hasMore && <div ref={sentinelRef} className="album-grid-sentinel" aria-hidden />}
    </section>
  )
}
