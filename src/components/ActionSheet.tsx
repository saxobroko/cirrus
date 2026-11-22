import { useEffect, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { useShallow } from 'zustand/react/shallow'
import type { ServerConfig, Song } from '../api/types'
import {
  deletePlaylist,
  getAlbum,
  getArtist,
  getPlaylist,
  setRating,
  star,
  unstar,
} from '../api/subsonic'
import { useActionSheetStore, type ActionSheetTarget } from '../stores/actionSheet'
import { useConfigStore } from '../stores/config'
import { useLikedStore } from '../stores/liked'
import { usePlayerStore } from '../stores/player'
import { useLibraryStore } from '../stores/library'
import { usePlaylistPinsStore } from '../stores/playlistPins'
import { usePlaylistPlaysStore } from '../stores/playlistPlays'
import { useToastStore } from '../stores/toast'
import {
  collectionKey,
  collectionStatus,
  useDownloadsStore,
  type CollectionKind,
} from '../stores/downloads'
import { useNetworkStore } from '../lib/network'
import { offlineSupported } from '../lib/offline-media'
import { isExplicit } from '../lib/explicit'
import {
  addToQueue,
  goToAlbum,
  goToArtist,
  openArtistPage,
  playNext,
  startRadio,
  toggleLike,
} from '../lib/media-actions'
import { BottomSheet } from './BottomSheet'
import { CoverArt } from './CoverArt'
import { ExplicitBadge } from './ExplicitBadge'
import { PlaylistEditor } from './PlaylistEditor'
import {
  IconDisc,
  IconDownload,
  IconHeart,
  IconPin,
  IconPlus,
  IconPlusCircle,
  IconQueue,
  IconRadio,
  IconRefresh,
  IconStar,
  IconTrash,
  IconUsers,
  IconX,
} from './Icons'

function toast(msg: string) {
  useToastStore.getState().show(msg)
}

/** Navigating from inside Now Playing must drop the overlay or the page opens behind it. */
function leaveNowPlaying() {
  usePlayerStore.getState().setNowPlayingOpen(false)
}

function confirmDuplicate(songs: Song[]): boolean {
  const queued = new Set(usePlayerStore.getState().queue.map((s) => s.id))
  if (!songs.some((s) => queued.has(s.id))) return true
  const what = songs.length === 1 ? `“${songs[0].title}” is` : 'Some of these songs are'
  return window.confirm(`${what} already in the queue. Add again?`)
}

export function ActionSheetHost() {
  const target = useActionSheetStore((s) => s.target)
  const close = useActionSheetStore((s) => s.close)
  const [addSongs, setAddSongs] = useState<Song[] | null>(null)
  const [shown, setShown] = useState<ActionSheetTarget | null>(target)

  // Keep the last target mounted while the sheet animates out
  useEffect(() => {
    if (target) setShown(target)
  }, [target])

  return createPortal(
    <>
      <BottomSheet
        open={Boolean(target)}
        onClose={close}
        fit
        header={shown ? <SheetHeader target={shown} onClose={close} /> : null}
        title={shown ? targetTitle(shown) : undefined}
      >
        {shown && (
          <SheetBody
            key={targetKey(shown)}
            target={shown}
            onClose={close}
            onAddToPlaylist={(songs) => {
              close()
              setAddSongs(songs)
            }}
          />
        )}
      </BottomSheet>
      {addSongs && (
        <PlaylistEditor
          mode="add-to"
          initialSongs={addSongs}
          onClose={() => setAddSongs(null)}
          onSaved={() => setAddSongs(null)}
        />
      )}
    </>,
    document.body,
  )
}

function targetKey(t: ActionSheetTarget): string {
  switch (t.kind) {
    case 'song':
      return `song:${t.song.id}`
    case 'album':
      return `album:${t.album.id}`
    case 'artist':
      return `artist:${t.artist.id}`
    case 'playlist':
      return `playlist:${t.playlist.id}`
  }
}

function targetTitle(t: ActionSheetTarget): string {
  switch (t.kind) {
    case 'song':
      return t.song.title
    case 'album':
      return t.album.name
    case 'artist':
      return t.artist.name
    case 'playlist':
      return t.playlist.name
  }
}

function SheetHeader({ target, onClose }: { target: ActionSheetTarget; onClose: () => void }) {
  let coverId: string | undefined
  let title: ReactNode
  let sub: string
  let round = false
  switch (target.kind) {
    case 'song': {
      const s = target.song
      coverId = s.coverArt || s.albumId || s.id
      title = (
        <>
          {s.title}
          {isExplicit(s) && <ExplicitBadge className="explicit-badge--sm" />}
        </>
      )
      sub = [s.album, s.artist, s.year].filter(Boolean).join(' • ')
      break
    }
    case 'album': {
      const a = target.album
      coverId = a.coverArt || a.id
      title = a.name
      sub = [
        a.artist,
        a.genre,
        a.year,
        a.songCount != null ? `${a.songCount} song${a.songCount === 1 ? '' : 's'}` : null,
      ]
        .filter(Boolean)
        .join(' • ')
      break
    }
    case 'artist': {
      const a = target.artist
      coverId = a.coverArt || a.id
      title = a.name
      round = true
      sub =
        a.albumCount != null ? `${a.albumCount} album${a.albumCount === 1 ? '' : 's'}` : ''
      break
    }
    case 'playlist': {
      const p = target.playlist
      coverId = p.coverArt || p.id
      title = p.name
      sub = [
        p.comment,
        p.songCount != null ? `${p.songCount} song${p.songCount === 1 ? '' : 's'}` : null,
      ]
        .filter(Boolean)
        .join(' • ')
      break
    }
  }
  return (
    <div className="action-sheet-head">
      <CoverArt
        id={coverId}
        size={120}
        className={`action-sheet-cover ${round ? 'is-round' : ''}`}
        alt=""
      />
      <div className="action-sheet-meta">
        <div className="action-sheet-title">{title}</div>
        {sub && <div className="action-sheet-sub">{sub}</div>}
      </div>
      <button type="button" className="icon-btn touch-44" onClick={onClose} aria-label="Close">
        <IconX size={18} />
      </button>
    </div>
  )
}

function Item({
  icon,
  label,
  onClick,
  danger = false,
  disabled = false,
}: {
  icon: ReactNode
  label: string
  onClick: () => void
  danger?: boolean
  disabled?: boolean
}) {
  return (
    <button
      type="button"
      className={`action-sheet-item ${danger ? 'danger' : ''}`}
      disabled={disabled}
      onClick={onClick}
    >
      {icon}
      <span>{label}</span>
    </button>
  )
}

function RatingRow({ value, onRate }: { value: number; onRate: (n: number) => void }) {
  return (
    <div className="action-sheet-rating np-star-row" role="group" aria-label={`Rating ${value} of 5`}>
      {[1, 2, 3, 4, 5].map((n) => (
        <button
          key={n}
          type="button"
          className={`np-star ${n <= value ? 'is-on' : ''}`}
          aria-label={n === value ? `Clear rating (${n} stars)` : `Rate ${n} stars`}
          aria-pressed={n <= value}
          onClick={() => onRate(n === value ? 0 : n)}
        >
          ★
        </button>
      ))}
    </div>
  )
}

function SheetBody({
  target,
  onClose,
  onAddToPlaylist,
}: {
  target: ActionSheetTarget
  onClose: () => void
  onAddToPlaylist: (songs: Song[]) => void
}) {
  switch (target.kind) {
    case 'song':
      return (
        <SongBody
          song={target.song}
          onClose={onClose}
          onAddToPlaylist={onAddToPlaylist}
        />
      )
    default:
      return <CollectionBody target={target} onClose={onClose} onAddToPlaylist={onAddToPlaylist} />
  }
}

function useRating(id: string, initial: number | undefined, onSaved?: (n: number) => void) {
  const server = useConfigStore((s) => s.server)
  const [rating, setLocal] = useState(initial ?? 0)
  const rate = (next: number) => {
    if (!server) return
    const prev = rating
    setLocal(next)
    setRating(server, id, next)
      .then(() => {
        onSaved?.(next)
        toast(next === 0 ? 'Rating cleared' : `Rated ${next}★`)
      })
      .catch(() => {
        setLocal(prev)
        toast('Could not save rating')
      })
  }
  return [rating, rate] as const
}

function SongBody({
  song,
  onClose,
  onAddToPlaylist,
}: {
  song: Song
  onClose: () => void
  onAddToPlaylist: (songs: Song[]) => void
}) {
  const server = useConfigStore((s) => s.server)
  const liked = useLikedStore(
    (s) => Boolean(s.ids[song.id]) || s.isLiked(song.id) || Boolean(song.starred),
  )
  const downloadState = useDownloadsStore((s) =>
    s.tracks[song.id] ? 'done' : s.jobs[song.id]?.status === 'failed' ? 'failed' : s.jobs[song.id] ? 'pending' : null,
  )
  const offline = useNetworkStore((s) => s.offline)
  const patchSongInQueue = usePlayerStore((s) => s.patchSongInQueue)
  const [rating, rate] = useRating(song.id, song.userRating, (n) => {
    song.userRating = n
    patchSongInQueue(song.id, { userRating: n })
  })

  const run = (fn: () => void) => () => {
    fn()
    onClose()
  }

  return (
    <>
      <RatingRow value={rating} onRate={rate} />
      <div className="action-sheet-list">
        <Item
          icon={<IconHeart size={18} filled={liked} />}
          label={liked ? 'Unlike' : 'Like'}
          onClick={run(() => void toggleLike(server, song).catch(() => {}))}
        />
        {offlineSupported() &&
          (downloadState === 'done' || downloadState === 'pending' ? (
            <Item
              icon={downloadState === 'done' ? <IconTrash size={18} /> : <IconX size={18} />}
              label={downloadState === 'done' ? 'Delete download' : 'Cancel download'}
              danger={downloadState === 'done'}
              onClick={run(() => void useDownloadsStore.getState().removeSongs([song.id]))}
            />
          ) : (
            <Item
              icon={downloadState === 'failed' ? <IconRefresh size={18} /> : <IconDownload size={18} />}
              label={downloadState === 'failed' ? 'Download failed — tap to retry' : 'Download'}
              danger={downloadState === 'failed'}
              disabled={offline}
              onClick={run(() => {
                if (server) void useDownloadsStore.getState().downloadSongs(server, [song])
              })}
            />
          ))}
        <Item
          icon={<IconQueue size={18} />}
          label="Play next"
          onClick={run(() => {
            if (confirmDuplicate([song])) playNext(song)
          })}
        />
        <Item
          icon={<IconPlus size={18} />}
          label="Add to queue"
          onClick={run(() => {
            if (confirmDuplicate([song])) addToQueue(song)
          })}
        />
        <Item
          icon={<IconPlusCircle size={18} />}
          label="Add to playlist"
          onClick={() => onAddToPlaylist([song])}
        />
        {song.albumId && (
          <Item
            icon={<IconDisc size={18} />}
            label="View album"
            onClick={run(() => {
              leaveNowPlaying()
              goToAlbum(server, song.albumId)
            })}
          />
        )}
        {(song.artistId || song.albumId || song.artist) && (
          <Item
            icon={<IconUsers size={18} />}
            label="View artist"
            onClick={run(() => {
              leaveNowPlaying()
              void openArtistPage(server, song)
            })}
          />
        )}
        <Item
          icon={<IconRadio size={18} />}
          label="Start radio"
          onClick={run(() => void startRadio(server, song).catch(() => {}))}
        />
      </div>
    </>
  )
}

type CollectionTarget = Exclude<ActionSheetTarget, { kind: 'song' }>

function collectionInfo(t: CollectionTarget) {
  switch (t.kind) {
    case 'album':
      return {
        id: t.album.id,
        name: t.album.name,
        starred: Boolean(t.album.starred),
        rating: t.album.userRating,
        coverArt: t.album.coverArt,
        subtitle: t.album.artist,
        dlKind: 'album' as CollectionKind | null,
      }
    case 'playlist':
      return {
        id: t.playlist.id,
        name: t.playlist.name,
        starred: null,
        rating: undefined,
        coverArt: t.playlist.coverArt,
        subtitle: t.playlist.comment,
        dlKind: 'playlist' as CollectionKind | null,
      }
    case 'artist':
      return {
        id: t.artist.id,
        name: t.artist.name,
        starred: Boolean(t.artist.starred),
        rating: undefined,
        coverArt: t.artist.coverArt,
        subtitle: undefined,
        dlKind: null,
      }
  }
}

async function loadCollectionSongs(
  server: ServerConfig,
  t: CollectionTarget,
): Promise<Song[]> {
  switch (t.kind) {
    case 'album':
      return t.album.song?.length ? t.album.song : ((await getAlbum(server, t.album.id))?.song ?? [])
    case 'playlist':
      return t.playlist.entry?.length
        ? t.playlist.entry
        : ((await getPlaylist(server, t.playlist.id))?.entry ?? [])
    case 'artist': {
      const albums = (await getArtist(server, t.artist.id))?.album ?? []
      const full = await Promise.all(albums.map((a) => getAlbum(server, a.id)))
      return full.flatMap((a) => a?.song ?? [])
    }
  }
}

function CollectionBody({
  target,
  onClose,
  onAddToPlaylist,
}: {
  target: CollectionTarget
  onClose: () => void
  onAddToPlaylist: (songs: Song[]) => void
}) {
  const server = useConfigStore((s) => s.server)
  const offline = useNetworkStore((s) => s.offline)
  const info = collectionInfo(target)
  const playlistPinned = usePlaylistPinsStore((s) =>
    target.kind === 'playlist' ? s.ids.includes(info.id) : false,
  )
  const [songs, setSongs] = useState<Song[] | null>(null)
  const [starred, setStarred] = useState(info.starred)
  const [rating, rate] = useRating(info.id, info.rating, (n) => {
    if (target.kind === 'album') target.album.userRating = n
  })
  const dlKey = info.dlKind ? collectionKey(info.dlKind, info.id) : null
  const dlSongIds = songs?.map((s) => s.id)
  const dl = useDownloadsStore(
    useShallow((s) => (dlKey ? collectionStatus(s, dlKey, dlSongIds) : null)),
  )

  // Artists are fetched lazily (one request per album), the rest up front like Navic
  useEffect(() => {
    if (!server || target.kind === 'artist') return
    let alive = true
    loadCollectionSongs(server, target)
      .then((s) => alive && setSongs(s))
      .catch(() => alive && setSongs([]))
    return () => {
      alive = false
    }
  }, [server, target])

  const withSongs = (fn: (songs: Song[]) => void) => () => {
    onClose()
    if (!server) return
    const go = (list: Song[]) => {
      if (!list.length) toast('Nothing to play')
      else fn(list)
    }
    if (songs) return go(songs)
    void loadCollectionSongs(server, target)
      .then(go)
      .catch(() => toast('Could not load songs'))
  }

  const empty = songs != null && songs.length === 0

  const toggleStar = () => {
    onClose()
    if (!server) return
    const next = !starred
    setStarred(next)
    if (target.kind === 'album') target.album.starred = next ? new Date().toISOString() : undefined
    if (target.kind === 'artist') target.artist.starred = next ? new Date().toISOString() : undefined
    ;(next ? star(server, info.id) : unstar(server, info.id))
      .then(() => toast(next ? 'Starred' : 'Removed star'))
      .catch(() => {
        setStarred(!next)
        toast('Could not update star')
      })
  }

  const downloadItem = () => {
    if (!offlineSupported() || !info.dlKind || !dlKey) return null
    const kind = info.dlKind
    if (dl && dl.pending > 0) {
      return (
        <Item
          icon={<IconX size={18} />}
          label={`Cancel download (${dl.done}/${dl.total})`}
          onClick={() => {
            onClose()
            void useDownloadsStore.getState().removeCollection(dlKey)
          }}
        />
      )
    }
    if (dl && dl.failed > 0) {
      return (
        <Item
          icon={<IconRefresh size={18} />}
          label="Download failed — tap to retry"
          danger
          disabled={offline}
          onClick={() => {
            onClose()
            if (server) void useDownloadsStore.getState().retryFailed(server)
          }}
        />
      )
    }
    if (dl) {
      return (
        <Item
          icon={<IconTrash size={18} />}
          label="Delete download"
          danger
          onClick={() => {
            onClose()
            void useDownloadsStore.getState().removeCollection(dlKey)
          }}
        />
      )
    }
    return (
      <Item
        icon={<IconDownload size={18} />}
        label="Download"
        disabled={offline || empty}
        onClick={withSongs((list) => {
          if (!server) return
          void useDownloadsStore
            .getState()
            .downloadCollection(
              server,
              { kind, id: info.id, name: info.name, subtitle: info.subtitle, coverArt: info.coverArt },
              list,
            )
          toast(`Downloading ${list.length} song${list.length === 1 ? '' : 's'}`)
        })}
      />
    )
  }

  return (
    <>
      {target.kind === 'album' && <RatingRow value={rating} onRate={rate} />}
      <div className="action-sheet-list">
        <Item
          icon={<IconQueue size={18} />}
          label="Play next"
          disabled={empty}
          onClick={withSongs((list) => {
            if (confirmDuplicate(list)) playNext(list)
          })}
        />
        <Item
          icon={<IconPlus size={18} />}
          label="Add to queue"
          disabled={empty}
          onClick={withSongs((list) => {
            if (confirmDuplicate(list)) addToQueue(list)
          })}
        />
        <Item
          icon={<IconPlusCircle size={18} />}
          label={target.kind === 'playlist' ? 'Add to another playlist' : 'Add to playlist'}
          disabled={empty}
          onClick={withSongs(onAddToPlaylist)}
        />
        {target.kind === 'album' && target.album.artistId && (
          <Item
            icon={<IconUsers size={18} />}
            label="View artist"
            onClick={() => {
              onClose()
              leaveNowPlaying()
              goToArtist(server, target.album.artistId)
            }}
          />
        )}
        {info.starred != null && (
          <Item
            icon={<IconStar size={18} />}
            label={starred ? 'Remove star' : 'Star'}
            onClick={toggleStar}
          />
        )}
        {downloadItem()}
        {target.kind === 'playlist' && (
          <Item
            icon={<IconPin size={18} filled={playlistPinned} />}
            label={playlistPinned ? 'Unpin' : 'Pin to top'}
            onClick={() => {
              usePlaylistPinsStore.getState().toggle(info.id)
              toast(playlistPinned ? 'Unpinned' : 'Pinned to top')
              onClose()
            }}
          />
        )}
        {target.kind === 'playlist' && (
          <Item
            icon={<IconTrash size={18} />}
            label="Delete"
            danger
            onClick={() => {
              onClose()
              if (!server) return
              if (!window.confirm(`Delete playlist “${info.name}” on the music server?`)) return
              deletePlaylist(server, info.id)
                .then(() => {
                  usePlaylistPlaysStore.getState().forget(info.id)
                  usePlaylistPinsStore.getState().forget(info.id)
                  toast('Playlist deleted')
                  void useLibraryStore.getState().loadPlaylists(server, { force: true })
                })
                .catch((err) => toast(err instanceof Error ? err.message : String(err)))
            }}
          />
        )}
      </div>
    </>
  )
}
