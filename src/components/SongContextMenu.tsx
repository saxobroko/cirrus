import { useEffect, useRef, type CSSProperties, type ReactNode } from 'react'
import type { Song } from '../api/types'
import { useConfigStore } from '../stores/config'
import { useLikedStore } from '../stores/liked'
import {
  playSong,
  playNext,
  addToQueue,
  toggleLike,
  goToAlbum,
  goToArtist,
  startRadio,
} from '../lib/media-actions'
import {
  IconPlay,
  IconPlus,
  IconPlusCircle,
  IconHeart,
  IconRadio,
  IconDisc,
  IconUsers,
  IconQueue,
  IconX,
  IconDownload,
  IconTrash,
} from './Icons'
import { useDownloadsStore } from '../stores/downloads'
import { useNetworkStore } from '../lib/network'
import { offlineSupported } from '../lib/offline-media'

export type SongMenuAction = 'add-playlist'

export function SongContextMenu({
  song,
  songsContext,
  x,
  y,
  onClose,
  onAddToPlaylist,
}: {
  song: Song
  /** Full list context for “play from here” */
  songsContext?: Song[]
  x: number
  y: number
  onClose: () => void
  onAddToPlaylist: (song: Song) => void
}) {
  const ref = useRef<HTMLDivElement>(null)
  const server = useConfigStore((s) => s.server)
  const isLiked = useLikedStore((s) => s.isLiked)
  const likedIds = useLikedStore((s) => s.ids)
  const liked = Boolean(likedIds[song.id]) || isLiked(song.id) || Boolean(song.starred)
  const downloadState = useDownloadsStore((s) =>
    s.tracks[song.id] ? 'done' : s.jobs[song.id] ? 'pending' : null,
  )
  const offline = useNetworkStore((s) => s.offline)

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
    }
    const onDown = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) onClose()
    }
    window.addEventListener('keydown', onKey)
    window.addEventListener('mousedown', onDown)
    return () => {
      window.removeEventListener('keydown', onKey)
      window.removeEventListener('mousedown', onDown)
    }
  }, [onClose])

  const style: CSSProperties = {
    position: 'fixed',
    left: Math.min(x, window.innerWidth - 240),
    top: Math.min(y, window.innerHeight - 360),
    zIndex: 80,
  }

  const item = (
    label: string,
    icon: ReactNode,
    fn: () => void,
    danger = false,
  ) => (
    <button
      type="button"
      className={`ctx-item ${danger ? 'danger' : ''}`}
      onClick={() => {
        fn()
        onClose()
      }}
    >
      {icon}
      <span>{label}</span>
    </button>
  )

  return (
    <div className="ctx-menu" ref={ref} style={style} role="menu">
      <div className="ctx-head">
        <div className="ctx-title">{song.title}</div>
        <div className="ctx-sub">{song.artist}</div>
        <button type="button" className="icon-btn ctx-close" onClick={onClose}>
          <IconX size={14} />
        </button>
      </div>
      {item('Play', <IconPlay size={16} />, () =>
        playSong(song, songsContext, { source: 'manual' }),
      )}
      {item('Play next', <IconQueue size={16} />, () => playNext(song))}
      {item('Add to queue', <IconPlus size={16} />, () => addToQueue(song))}
      {item(
        liked ? 'Unlike' : 'Like',
        <IconHeart size={16} filled={liked} />,
        () => {
          void toggleLike(server, song).catch(() => {})
        },
      )}
      {item('Add to playlist…', <IconPlusCircle size={16} />, () =>
        onAddToPlaylist(song),
      )}
      {song.albumId &&
        item('Go to album', <IconDisc size={16} />, () =>
          goToAlbum(server, song.albumId),
        )}
      {song.artistId &&
        item('Go to artist', <IconUsers size={16} />, () =>
          goToArtist(server, song.artistId),
        )}
      {item('Start radio', <IconRadio size={16} />, () => {
        void startRadio(server, song).catch(() => {})
      })}
      {offlineSupported() &&
        (downloadState
          ? item(
              downloadState === 'done' ? 'Remove download' : 'Cancel download',
              <IconTrash size={16} />,
              () => void useDownloadsStore.getState().removeSongs([song.id]),
              true,
            )
          : !offline &&
            item('Download', <IconDownload size={16} />, () => {
              if (server) void useDownloadsStore.getState().downloadSongs(server, [song])
            }))}
    </div>
  )
}
