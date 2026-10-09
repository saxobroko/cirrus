import { useState, type ReactNode } from 'react'
import type { Album, Song } from '../api/types'
import type { HomeSectionSize } from '../stores/prefs'
import { CoverArt } from './CoverArt'
import { ExplicitBadge } from './ExplicitBadge'
import { isExplicit } from '../lib/explicit'
import { useLongPress } from '../lib/use-long-press'
import { openActionSheet, prefersSheet } from '../stores/actionSheet'
import { useLibraryStore } from '../stores/library'
import { useConfigStore } from '../stores/config'
import { usePlayerStore } from '../stores/player'
import { useHistoryStore } from '../stores/history'
import { useLikedStore } from '../stores/liked'
import { PlaylistEditor } from './PlaylistEditor'
import { SongContextMenu } from './SongContextMenu'
import {
  playAlbum,
  playNext,
  addToQueue,
  startRadio,
  goToArtist,
  queueAlbum,
  toggleLike,
} from '../lib/media-actions'
import {
  IconPlay,
  IconPlus,
  IconQueue,
  IconHeart,
  IconRadio,
  IconUsers,
  IconMore,
  IconShuffle,
} from './Icons'

function shuffled<T>(items: T[]): T[] {
  const out = [...items]
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1))
    ;[out[i], out[j]] = [out[j], out[i]]
  }
  return out
}

/** Spotify-style horizontal scrolling rail of albums or songs */
export function AlbumRail({
  title,
  albums,
  loading,
  action,
  reason,
  size = 'comfortable',
  onOpen,
}: {
  title: string
  albums: Album[]
  loading?: boolean
  action?: ReactNode
  /** Explainable discovery copy under the title */
  reason?: string | null
  size?: HomeSectionSize
  onOpen?: (album: Album) => void
}) {
  const server = useConfigStore((s) => s.server)
  const loadAlbum = useLibraryStore((s) => s.loadAlbum)
  const pushAlbum = useHistoryStore((s) => s.pushAlbum)
  const longPress = useLongPress<Album>((album) => openActionSheet({ kind: 'album', album }))

  if (!loading && albums.length === 0) return null

  return (
    <section className={`rail-section rail-section--${size}`}>
      <div className="section-title-row">
        <div>
          <h2 className="section-title">{title}</h2>
          {reason && <p className="rail-reason">{reason}</p>}
        </div>
        {action}
      </div>
      {loading && albums.length === 0 ? (
        <div className="loading">Loading…</div>
      ) : (
        <div className="h-rail" role="list">
          {albums.map((album) => (
            <div key={album.id} className="rail-card-wrap" role="listitem">
              <button
                type="button"
                className="rail-card"
                onClick={() => {
                  pushAlbum(album)
                  if (server) void loadAlbum(server, album.id)
                  onOpen?.(album)
                }}
                {...longPress(album)}
              >
                <div className="rail-card-art">
                  <CoverArt
                    album={album}
                    id={album.coverArt || album.id}
                    size={size === 'wide' ? 400 : 240}
                    alt={album.name}
                  />
                  <div className="card-actions" role="group" aria-label={`Actions for ${album.name}`}>
                    <button
                      type="button"
                      className="icon-btn card-action-primary"
                      title="Play"
                      aria-label={`Play ${album.name}`}
                      onClick={(e) => {
                        e.stopPropagation()
                        if (server) {
                          pushAlbum(album)
                          void playAlbum(server, album).catch(() => {})
                        }
                      }}
                    >
                      <IconPlay size={16} />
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
                <div className="rail-card-name">{album.name}</div>
                <div className="rail-card-meta">{album.artist}</div>
              </button>
            </div>
          ))}
        </div>
      )}
    </section>
  )
}

export function SongRail({
  title,
  songs,
  loading,
  action,
  reason,
  size = 'comfortable',
}: {
  title: string
  songs: Song[]
  loading?: boolean
  action?: ReactNode
  reason?: string | null
  size?: HomeSectionSize
}) {
  const server = useConfigStore((s) => s.server)
  const playSong = usePlayerStore((s) => s.playSong)
  const playQueue = usePlayerStore((s) => s.playQueue)
  const likedIds = useLikedStore((s) => s.ids)
  const [menu, setMenu] = useState<{ song: Song; x: number; y: number } | null>(
    null,
  )
  const [addSong, setAddSong] = useState<Song | null>(null)
  const longPress = useLongPress<Song>((song) => openActionSheet({ kind: 'song', song }))

  if (!loading && songs.length === 0) return null

  return (
    <section className={`rail-section rail-section--${size}`}>
      <div className="section-title-row">
        <div>
          <h2 className="section-title">{title}</h2>
          {reason && <p className="rail-reason">{reason}</p>}
        </div>
        <div className="section-title-actions">
          {songs.length > 0 && (
            <>
              <button
                type="button"
                className="glass-round glass-round--accent"
                aria-label={`Play ${title}`}
                title="Play all"
                onClick={() =>
                  playQueue(songs, 0, { source: 'manual', sourceLabel: title })
                }
              >
                <IconPlay size={16} />
              </button>
              <button
                type="button"
                className="glass-round"
                aria-label={`Shuffle ${title}`}
                title="Shuffle"
                onClick={() =>
                  playQueue(shuffled(songs), 0, { source: 'manual', sourceLabel: title })
                }
              >
                <IconShuffle size={16} />
              </button>
            </>
          )}
          {action}
        </div>
      </div>
      {loading && songs.length === 0 ? (
        <div className="loading">Loading…</div>
      ) : (
        <div className="h-rail h-rail--songs" role="list">
          {songs.map((song, i) => {
            const liked =
              Boolean(likedIds[song.id]) || Boolean(song.starred)
            return (
              <div key={`${song.id}-${i}`} className="rail-song-wrap" role="listitem">
                <button
                  type="button"
                  className="rail-song"
                  onClick={() => playSong(song, songs)}
                  onContextMenu={(e) => {
                    e.preventDefault()
                    setMenu({ song, x: e.clientX, y: e.clientY })
                  }}
                  {...longPress(song)}
                >
                  <CoverArt
                    id={song.coverArt || song.albumId || song.id}
                    size={100}
                    className="rail-song-art"
                    alt=""
                  />
                  <div className="rail-song-text">
                    <div className="rail-song-title">
                      <span className="title-text">{song.title}</span>
                      {isExplicit(song) && (
                        <ExplicitBadge className="explicit-badge--sm" />
                      )}
                    </div>
                    <div className="rail-song-artist">{song.artist}</div>
                  </div>
                </button>
                <div
                  className="card-actions card-actions--song"
                  role="group"
                  aria-label={`Actions for ${song.title}`}
                >
                  <button
                    type="button"
                    className="icon-btn"
                    title="Play next"
                    aria-label={`Play next: ${song.title}`}
                    onClick={() => playNext(song)}
                  >
                    <IconQueue size={13} />
                  </button>
                  <button
                    type="button"
                    className="icon-btn"
                    title="Add to queue"
                    aria-label={`Queue ${song.title}`}
                    onClick={() => addToQueue(song)}
                  >
                    <IconPlus size={13} />
                  </button>
                  <button
                    type="button"
                    className={`icon-btn ${liked ? 'liked' : ''}`}
                    title={liked ? 'Unlike' : 'Like'}
                    aria-label={liked ? `Unlike ${song.title}` : `Like ${song.title}`}
                    onClick={() => void toggleLike(server, song).catch(() => {})}
                  >
                    <IconHeart size={13} filled={liked} />
                  </button>
                  <button
                    type="button"
                    className="icon-btn"
                    title="Radio"
                    aria-label={`Radio from ${song.title}`}
                    onClick={() => void startRadio(server, song).catch(() => {})}
                  >
                    <IconRadio size={13} />
                  </button>
                  <button
                    type="button"
                    className="icon-btn"
                    title="More"
                    aria-label={`More for ${song.title}`}
                    onClick={(e) => {
                      if (prefersSheet()) openActionSheet({ kind: 'song', song })
                      else setMenu({ song, x: e.clientX, y: e.clientY })
                    }}
                  >
                    <IconMore size={13} />
                  </button>
                </div>
              </div>
            )
          })}
        </div>
      )}
      {menu && (
        <SongContextMenu
          song={menu.song}
          songsContext={songs}
          x={menu.x}
          y={menu.y}
          onClose={() => setMenu(null)}
          onAddToPlaylist={(s) => {
            setAddSong(s)
            setMenu(null)
          }}
        />
      )}
      {addSong && (
        <PlaylistEditor
          mode="add-to"
          initialSongs={[addSong]}
          onClose={() => setAddSong(null)}
          onSaved={() => setAddSong(null)}
        />
      )}
    </section>
  )
}
