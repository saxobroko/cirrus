import { useState } from 'react'
import type { Song } from '../api/types'
import { useConfigStore } from '../stores/config'
import { usePlayerStore } from '../stores/player'
import { useLikedStore } from '../stores/liked'
import { useLibraryStore } from '../stores/library'
import { formatDuration } from '../lib/format'
import { resolveSearchIdentity } from '../lib/metadata'
import {
  IconPlay,
  IconPlusCircle,
  IconHeart,
  IconMore,
} from './Icons'
import { PlaylistEditor } from './PlaylistEditor'
import { SongContextMenu } from './SongContextMenu'
import { CoverArt } from './CoverArt'
import { ExplicitBadge } from './ExplicitBadge'
import { isExplicit } from '../lib/explicit'

export function SongTable({
  songs,
  showAlbum = true,
  showCover = false,
  allowAddToPlaylist = true,
  allowLike = true,
  /** When true, # column is list position (not album track numbers) */
  numberByPosition = false,
  /**
   * With numberByPosition: oldest (#1) is the last row, newest gets the
   * largest number at the top. Use for Liked Songs (newest-first display).
   */
  numberOldestAtBottom = false,
  emptyMessage = 'No songs',
  emptyAction,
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
  const loadArtist = useLibraryStore((s) => s.loadArtist)
  const loadAlbum = useLibraryStore((s) => s.loadAlbum)
  const [addSong, setAddSong] = useState<Song | null>(null)
  const [menu, setMenu] = useState<{
    song: Song
    x: number
    y: number
  } | null>(null)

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
    setMenu({ song, x: e.clientX, y: e.clientY })
  }

  return (
    <>
      <div className={`song-table ${showCover ? 'song-table--covers' : ''}`}>
        <div
          className={`song-row song-row--head ${showAlbum ? '' : 'no-album'} ${
            hasActions ? 'with-actions' : ''
          } ${showCover ? 'with-cover' : ''}`}
        >
          <span className="col-num">#</span>
          {showCover && <span className="col-cover" />}
          <span className="col-title">Title</span>
          {showAlbum && <span className="col-album">Album</span>}
          <span className="col-dur">Time</span>
          {hasActions && <span className="col-actions" />}
        </div>
        {songs.map((song, i) => {
          const identity = resolveSearchIdentity(song)
          const liked =
            Boolean(likedIds[song.id]) || isLiked(song.id) || Boolean(song.starred)
          return (
            <div
              key={`${song.id}-${i}`}
              className={`song-row-wrap ${currentId === song.id ? 'playing' : ''}`}
            >
              <button
                type="button"
                className={`song-row ${showAlbum ? '' : 'no-album'} ${
                  hasActions ? 'with-actions' : ''
                } ${showCover ? 'with-cover' : ''} ${
                  currentId === song.id ? 'playing' : ''
                }`}
                onClick={() => playQueue(songs, i)}
                onDoubleClick={() => playQueue(songs, i)}
                onContextMenu={(e) => openMenu(e, song)}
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
                            ? songs.length - i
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
                  </span>
                  <span className="song-artist">
                    {song.artistId ? (
                      <span
                        className="linkish"
                        onClick={(e) => {
                          e.stopPropagation()
                          if (server) void loadArtist(server, song.artistId!)
                        }}
                        onKeyDown={() => {}}
                        role="link"
                        tabIndex={-1}
                      >
                        {identity.artist || song.artist || 'Unknown artist'}
                      </span>
                    ) : (
                      identity.artist || song.artist || 'Unknown artist'
                    )}
                  </span>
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
        })}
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
          songsContext={songs}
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
