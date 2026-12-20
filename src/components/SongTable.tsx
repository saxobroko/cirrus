import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { Song } from '../api/types'
import { useConfigStore } from '../stores/config'
import { usePlayerStore, type PlayQueueOpts } from '../stores/player'
import { useLikedStore } from '../stores/liked'
import { useLibraryStore } from '../stores/library'
import { formatDuration } from '../lib/format'
import { resolveSearchIdentity } from '../lib/metadata'
import {
  IconPlay,
  IconPlusCircle,
  IconHeart,
  IconMore,
  IconSearch,
  IconX,
  IconDownloaded,
} from './Icons'
import { useDownloadsStore } from '../stores/downloads'
import { useNetworkStore } from '../lib/network'
import { PlaylistEditor } from './PlaylistEditor'
import { SongContextMenu } from './SongContextMenu'
import { CoverArt } from './CoverArt'
import { ExplicitBadge } from './ExplicitBadge'
import { isExplicit } from '../lib/explicit'
import { useLongPress } from '../lib/use-long-press'
import { addToQueue } from '../lib/media-actions'
import { openActionSheet, prefersSheet } from '../stores/actionSheet'
import { ArtistCredits } from './ArtistCredits'

type SortColumn = 'num' | 'title' | 'album' | 'duration'

/** First paint budget — large smart playlists (1k–2k tracks) jetsam WKWebView if all rows mount. */
const RENDER_INITIAL = 120
const RENDER_CHUNK = 100

export function SongTable({
  songs,
  showAlbum = true,
  showCover = false,
  allowAddToPlaylist = true,
  allowLike = true,
  numberByPosition = false,
  numberOldestAtBottom = false,
  emptyMessage = 'No songs',
  emptyAction,
  renderSubtitle,
  renderRowActions,
  playOpts,
}: {
  songs: Song[]
  showAlbum?: boolean
  showCover?: boolean
  allowAddToPlaylist?: boolean
  allowLike?: boolean
  numberByPosition?: boolean
  numberOldestAtBottom?: boolean
  emptyMessage?: string
  emptyAction?: React.ReactNode
  /** Extra line under the artist (e.g. why a song was recommended) */
  renderSubtitle?: (song: Song) => React.ReactNode
  /** Buttons before the row's own actions; kept visible on phones */
  renderRowActions?: (song: Song) => React.ReactNode
  /** Queue source for row taps (e.g. the playlist this table belongs to) */
  playOpts?: PlayQueueOpts
}) {
  const server = useConfigStore((s) => s.server)
  const playQueue = usePlayerStore((s) => s.playQueue)
  const playNext = usePlayerStore((s) => s.playNext)
  const queue = usePlayerStore((s) => s.queue)
  const queueIndex = usePlayerStore((s) => s.queueIndex)
  const isPlaying = usePlayerStore((s) => s.isPlaying)
  const currentId = queue[queueIndex]?.id
  const isLiked = useLikedStore((s) => s.isLiked)
  const toggleLike = useLikedStore((s) => s.toggle)
  const likedIds = useLikedStore((s) => s.ids)
  const loadAlbum = useLibraryStore((s) => s.loadAlbum)
  const downloaded = useDownloadsStore((s) => s.tracks)
  const downloadJobs = useDownloadsStore((s) => s.jobs)
  const offline = useNetworkStore((s) => s.offline)

  const [filterText, setFilterText] = useState('')
  const [sortCol, setSortCol] = useState<SortColumn | null>(null)
  const [sortAsc, setSortAsc] = useState(true)
  const [addSong, setAddSong] = useState<Song | null>(null)
  const [menu, setMenu] = useState<{
    song: Song
    x: number
    y: number
  } | null>(null)
  const longPress = useLongPress<Song>((song) => openActionSheet({ kind: 'song', song }), {
    onSwipeLeft: (song) => addToQueue(song),
  })

  // Quick in-view filtering
  const filteredSongs = useMemo(() => {
    if (!filterText.trim()) return songs
    const q = filterText.toLowerCase().trim()
    return songs.filter((s) => {
      const title = (s.title || '').toLowerCase()
      const artist = (s.artist || '').toLowerCase()
      const album = (s.album || '').toLowerCase()
      return title.includes(q) || artist.includes(q) || album.includes(q)
    })
  }, [songs, filterText])

  // Dynamic column sorting
  const processedSongs = useMemo(() => {
    if (!sortCol) return filteredSongs
    return [...filteredSongs].sort((a, b) => {
      let valA: string | number = 0
      let valB: string | number = 0

      if (sortCol === 'num') {
        // Playlists use position in the list; albums keep disc track #.
        if (numberByPosition) {
          valA = filteredSongs.indexOf(a)
          valB = filteredSongs.indexOf(b)
        } else {
          valA = a.track ?? 0
          valB = b.track ?? 0
        }
      } else if (sortCol === 'title') {
        valA = (a.title || '').toLowerCase()
        valB = (b.title || '').toLowerCase()
      } else if (sortCol === 'album') {
        valA = (a.album || '').toLowerCase()
        valB = (b.album || '').toLowerCase()
      } else if (sortCol === 'duration') {
        valA = a.duration ?? 0
        valB = b.duration ?? 0
      }

      if (valA < valB) return sortAsc ? -1 : 1
      if (valA > valB) return sortAsc ? 1 : -1
      return 0
    })
  }, [filteredSongs, sortCol, sortAsc, numberByPosition])

  // Progressive mount: keep play-queue indices against the full list, but only
  // hydrate rows near the viewport. Opening "4 Star - Least Played" (~1800
  // tracks) was crashing the iOS WebView by creating every row up front.
  const [renderLimit, setRenderLimit] = useState(RENDER_INITIAL)
  useEffect(() => {
    setRenderLimit(RENDER_INITIAL)
  }, [songs, filterText, sortCol, sortAsc])
  const visibleSongs = useMemo(
    () => processedSongs.slice(0, renderLimit),
    [processedSongs, renderLimit],
  )
  const hasMore = renderLimit < processedSongs.length
  const sentinelRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!hasMore) return
    const el = sentinelRef.current
    if (!el) return
    const io = new IntersectionObserver(
      (entries) => {
        if (!entries.some((e) => e.isIntersecting)) return
        setRenderLimit((n) => Math.min(n + RENDER_CHUNK, processedSongs.length))
      },
      { root: null, rootMargin: '600px 0px' },
    )
    io.observe(el)
    return () => io.disconnect()
  }, [hasMore, processedSongs.length, renderLimit])

  // Row actions sit beside each row on desktop; the header needs the same inset
  // so Time lines up with the durations.
  const tableRef = useRef<HTMLDivElement>(null)
  const hasRows = visibleSongs.length > 0
  useLayoutEffect(() => {
    const table = tableRef.current
    const actions = table?.querySelector<HTMLElement>('.song-row-wrap .song-row-actions')
    if (!table || !actions) return
    const sync = () =>
      table.style.setProperty('--song-actions-w', `${actions.offsetWidth}px`)
    sync()
    const ro = new ResizeObserver(sync)
    ro.observe(actions)
    return () => ro.disconnect()
  }, [hasRows])

  const handleHeaderClick = (col: SortColumn) => {
    if (sortCol === col) {
      if (sortAsc) setSortAsc(false)
      else setSortCol(null)
    } else {
      setSortCol(col)
      setSortAsc(true)
    }
  }

  if (!songs.length) {
    return (
      <div className="empty empty--rich">
        <p>{emptyMessage}</p>
        {emptyAction}
      </div>
    )
  }

  const hasActions = allowAddToPlaylist || allowLike

  const openMenu = (e: React.MouseEvent, song: Song) => {
    e.preventDefault()
    e.stopPropagation()
    if (prefersSheet()) openActionSheet({ kind: 'song', song })
    else setMenu({ song, x: e.clientX, y: e.clientY })
  }

  return (
    <>
      {songs.length > 8 && (
        <div className="song-table-toolbar">
          <div className="song-table-search-box">
            <IconSearch size={14} className="search-icon" />
            <input
              type="text"
              className="song-table-search-input"
              placeholder={`Filter ${songs.length} tracks…`}
              value={filterText}
              onChange={(e) => setFilterText(e.target.value)}
            />
            {filterText && (
              <button
                type="button"
                className="icon-btn search-clear-btn"
                onClick={() => setFilterText('')}
                aria-label="Clear filter"
              >
                <IconX size={12} />
              </button>
            )}
          </div>
          {filterText && (
            <span className="filter-count-badge">
              {processedSongs.length} of {songs.length}
            </span>
          )}
        </div>
      )}

      <div ref={tableRef} className={`song-table ${showCover ? 'song-table--covers' : ''}`}>
        <div
          className={`song-row song-row--head ${showAlbum ? '' : 'no-album'} ${
            hasActions ? 'with-actions' : ''
          } ${showCover ? 'with-cover' : ''}`}
        >
          <span
            className={`col-num sortable ${sortCol === 'num' ? 'active' : ''}`}
            onClick={() => handleHeaderClick('num')}
            title={
              numberByPosition ? 'Sort by list position' : 'Sort by track number'
            }
          >
            # {sortCol === 'num' ? (sortAsc ? '▲' : '▼') : ''}
          </span>
          {showCover && <span className="col-cover" />}
          <span
            className={`col-title sortable ${sortCol === 'title' ? 'active' : ''}`}
            onClick={() => handleHeaderClick('title')}
            title="Sort by title"
          >
            Title {sortCol === 'title' ? (sortAsc ? '▲' : '▼') : ''}
          </span>
          {showAlbum && (
            <span
              className={`col-album sortable ${sortCol === 'album' ? 'active' : ''}`}
              onClick={() => handleHeaderClick('album')}
              title="Sort by album"
            >
              Album {sortCol === 'album' ? (sortAsc ? '▲' : '▼') : ''}
            </span>
          )}
          <span
            className={`col-dur sortable ${sortCol === 'duration' ? 'active' : ''}`}
            onClick={() => handleHeaderClick('duration')}
            title="Sort by duration"
          >
            Time {sortCol === 'duration' ? (sortAsc ? '▲' : '▼') : ''}
          </span>
          {hasActions && <span className="col-actions" />}
        </div>

        {processedSongs.length === 0 ? (
          <div className="empty empty--soft" style={{ padding: '24px' }}>
            <p>No tracks match "{filterText}"</p>
          </div>
        ) : (
          visibleSongs.map((song, i) => {
            const identity = resolveSearchIdentity(song)
            const liked =
              Boolean(likedIds[song.id]) || isLiked(song.id) || Boolean(song.starred)
            const isLocal = Boolean(downloaded[song.id])
            const job = downloadJobs[song.id]
            return (
              <div
                key={`${song.id}-${i}`}
                className={`song-row-wrap ${currentId === song.id ? 'playing' : ''} ${
                  offline && !isLocal ? 'unavailable' : ''
                }`}
              >
                <button
                  type="button"
                  className={`song-row ${showAlbum ? '' : 'no-album'} ${
                    hasActions ? 'with-actions' : ''
                  } ${showCover ? 'with-cover' : ''} ${
                    currentId === song.id ? 'playing' : ''
                  }`}
                  onClick={() => playQueue(processedSongs, i, playOpts)}
                  onDoubleClick={() => playQueue(processedSongs, i, playOpts)}
                  onContextMenu={(e) => openMenu(e, song)}
                  {...longPress(song)}
                >
                  <span className="col-num">
                    {currentId === song.id && isPlaying ? (
                      <span className="eq" aria-label="Playing">
                        <i />
                        <i />
                        <i />
                      </span>
                    ) : (
                      <>
                        <span className="num">
                          {numberByPosition
                            ? numberOldestAtBottom
                              ? processedSongs.length - i
                              : i + 1
                            : song.track || i + 1}
                        </span>
                        <span className="play-icon">
                          <IconPlay size={12} />
                        </span>
                      </>
                    )}
                  </span>
                  {showCover && (
                    <span className="col-cover">
                      <CoverArt
                        id={song.coverArt || song.albumId || song.id}
                        size={80}
                        className="song-row-cover"
                        alt=""
                      />
                    </span>
                  )}
                  <span className="col-title">
                    <span className="song-title">
                      <span className="title-text">
                        {identity.title || song.title}
                      </span>
                      {isExplicit(song) && (
                        <ExplicitBadge className="explicit-badge--sm" />
                      )}
                      {isLocal ? (
                        <IconDownloaded
                          size={13}
                          className="dl-glyph"
                          aria-label="Downloaded"
                        />
                      ) : job ? (
                        <span
                          className={`dl-glyph dl-glyph--${job.status === 'failed' ? 'failed' : 'pending'}`}
                          aria-label={job.status === 'failed' ? 'Download failed' : 'Downloading'}
                        />
                      ) : null}
                    </span>
                    <span className="song-artist">
                      {identity.artist || song.displayArtist || song.artist ? (
                        <ArtistCredits
                          display={
                            song.displayArtist ||
                            identity.artist ||
                            song.artist
                          }
                          artists={song.artists}
                          primaryId={song.artistId}
                          primaryName={song.artist || identity.artist}
                          linkClassName="linkish"
                        />
                      ) : (
                        'Unknown artist'
                      )}
                    </span>
                    {renderSubtitle && (
                      <span className="song-subtitle">{renderSubtitle(song)}</span>
                    )}
                  </span>
                  {showAlbum && (
                    <span className="col-album">
                      {song.albumId ? (
                        <span
                          className="linkish"
                          onClick={(e) => {
                            e.stopPropagation()
                            if (server) void loadAlbum(server, song.albumId!)
                          }}
                          role="link"
                          tabIndex={-1}
                        >
                          {identity.album || song.album}
                        </span>
                      ) : (
                        identity.album || song.album
                      )}
                    </span>
                  )}
                  <span className="col-dur">{formatDuration(song.duration)}</span>
                  {hasActions && <span className="col-actions" />}
                </button>
                <div className="song-row-actions">
                  {renderRowActions && (
                    <span className="song-row-extra">{renderRowActions(song)}</span>
                  )}
                  {allowLike && (
                    <button
                      type="button"
                      className={`icon-btn song-like-btn ${liked ? 'liked' : ''}`}
                      title={liked ? 'Unlike' : 'Like'}
                      onClick={(e) => {
                        e.stopPropagation()
                        if (!server) return
                        void toggleLike(server, song).catch(() => {})
                      }}
                    >
                      <IconHeart size={16} filled={liked} />
                    </button>
                  )}
                  <button
                    type="button"
                    className="icon-btn"
                    title="Play next"
                    onClick={(e) => {
                      e.stopPropagation()
                      playNext(song)
                    }}
                  >
                    <IconPlay size={14} />
                  </button>
                  {allowAddToPlaylist && (
                    <button
                      type="button"
                      className="icon-btn song-add-btn-inline"
                      title="Add to playlist"
                      onClick={(e) => {
                        e.stopPropagation()
                        setAddSong(song)
                      }}
                    >
                      <IconPlusCircle size={16} />
                    </button>
                  )}
                  <button
                    type="button"
                    className="icon-btn"
                    title="More"
                    onClick={(e) => openMenu(e, song)}
                  >
                    <IconMore size={16} />
                  </button>
                </div>
              </div>
            )
          })
        )}
        {hasMore && (
          <div
            ref={sentinelRef}
            className="song-table-more"
            aria-hidden
          >
            Loading more tracks… ({Math.min(renderLimit, processedSongs.length)} /{' '}
            {processedSongs.length})
          </div>
        )}
      </div>

      {addSong && (
        <PlaylistEditor
          mode="add-to"
          initialSongs={[addSong]}
          onClose={() => setAddSong(null)}
          onSaved={() => setAddSong(null)}
        />
      )}

      {menu && (
        <SongContextMenu
          song={menu.song}
          songsContext={processedSongs}
          x={menu.x}
          y={menu.y}
          onClose={() => setMenu(null)}
          onAddToPlaylist={(s) => {
            setMenu(null)
            setAddSong(s)
          }}
        />
      )}
    </>
  )
}
