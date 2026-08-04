import type { Song } from '../api/types'
import { useConfigStore } from '../stores/config'
import { useLikedStore } from '../stores/liked'
import {
  playNext,
  addToQueue,
  toggleLike,
  startRadio,
  goToAlbum,
  goToArtist,
} from '../lib/media-actions'
import {
  IconPlus,
  IconPlusCircle,
  IconHeart,
  IconRadio,
  IconDisc,
  IconUsers,
  IconMore,
  IconQueue,
} from './Icons'

/**
 * Compact action cluster for search rows / cards.
 * Keep labels via title + aria-label for keyboard and screen readers.
 */
export function MediaActionBar({
  song,
  onMore,
  onAddPlaylist,
  compact = false,
}: {
  song: Song
  onMore?: (e: React.MouseEvent) => void
  onAddPlaylist?: () => void
  compact?: boolean
}) {
  const server = useConfigStore((s) => s.server)
  const likedIds = useLikedStore((s) => s.ids)
  const isLiked = useLikedStore((s) => s.isLiked)
  const liked = Boolean(likedIds[song.id]) || isLiked(song.id) || Boolean(song.starred)

  const stop = (e: React.MouseEvent) => e.stopPropagation()

  return (
    <div className={`media-action-bar ${compact ? 'media-action-bar--compact' : ''}`}>
      <button
        type="button"
        className="icon-btn"
        title="Play next"
        aria-label={`Play next: ${song.title}`}
        onClick={(e) => {
          stop(e)
          playNext(song)
        }}
      >
        <IconQueue size={compact ? 14 : 16} />
      </button>
      <button
        type="button"
        className="icon-btn"
        title="Add to queue"
        aria-label={`Add to queue: ${song.title}`}
        onClick={(e) => {
          stop(e)
          addToQueue(song)
        }}
      >
        <IconPlus size={compact ? 14 : 16} />
      </button>
      <button
        type="button"
        className={`icon-btn ${liked ? 'liked' : ''}`}
        title={liked ? 'Unlike' : 'Like'}
        aria-label={liked ? `Unlike ${song.title}` : `Like ${song.title}`}
        onClick={(e) => {
          stop(e)
          void toggleLike(server, song).catch(() => {})
        }}
      >
        <IconHeart size={compact ? 14 : 16} filled={liked} />
      </button>
      {!compact && (
        <button
          type="button"
          className="icon-btn"
          title="Start radio"
          aria-label={`Radio from ${song.title}`}
          onClick={(e) => {
            stop(e)
            void startRadio(server, song).catch(() => {})
          }}
        >
          <IconRadio size={16} />
        </button>
      )}
      {song.albumId && !compact && (
        <button
          type="button"
          className="icon-btn"
          title="Go to album"
          aria-label={`Go to album ${song.album || ''}`}
          onClick={(e) => {
            stop(e)
            goToAlbum(server, song.albumId)
          }}
        >
          <IconDisc size={16} />
        </button>
      )}
      {song.artistId && !compact && (
        <button
          type="button"
          className="icon-btn"
          title="Go to artist"
          aria-label={`Go to artist ${song.artist || ''}`}
          onClick={(e) => {
            stop(e)
            goToArtist(server, song.artistId)
          }}
        >
          <IconUsers size={16} />
        </button>
      )}
      {onAddPlaylist && (
        <button
          type="button"
          className="icon-btn"
          title="Add to playlist"
          aria-label={`Add ${song.title} to playlist`}
          onClick={(e) => {
            stop(e)
            onAddPlaylist()
          }}
        >
          <IconPlusCircle size={compact ? 14 : 16} />
        </button>
      )}
      {onMore && (
        <button
          type="button"
          className="icon-btn"
          title="More"
          aria-label={`More actions for ${song.title}`}
          onClick={(e) => {
            stop(e)
            onMore(e)
          }}
        >
          <IconMore size={compact ? 14 : 16} />
        </button>
      )}
    </div>
  )
}
