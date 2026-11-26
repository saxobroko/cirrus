/**
 * Shared media actions — used by context menu, search, palette, card overlays.
 */
import type { Album, ServerConfig, Song } from '../api/types'
import { getAlbum, getRandomSongs, getSimilarSongs2 } from '../api/subsonic'
import { audioEngine } from './audio-engine'
import { useLibraryStore } from '../stores/library'
import { useLikedStore } from '../stores/liked'
import { usePlayerStore, type QueueSource } from '../stores/player'
import { useToastStore } from '../stores/toast'

function toast(msg: string) {
  useToastStore.getState().show(msg)
}

export function playSongs(
  songs: Song[],
  startIndex = 0,
  source?: { source: QueueSource; label?: string },
) {
  if (!songs.length) return
  // Same user gesture that started playback — unlock iOS AudioContext early
  audioEngine.unlockFromGesture()
  usePlayerStore.getState().playQueue(songs, startIndex, {
    source: source?.source,
    sourceLabel: source?.label,
  })
}

export function playSong(song: Song, context?: Song[], source?: { source: QueueSource; label?: string }) {
  if (context?.length) {
    const i = context.findIndex((s) => s.id === song.id)
    playSongs(context, i >= 0 ? i : 0, source)
  } else {
    playSongs([song], 0, source ?? { source: 'manual' })
  }
}

export function playNext(song: Song | Song[]) {
  usePlayerStore.getState().playNext(song)
  toast(Array.isArray(song) && song.length > 1 ? `Playing ${song.length} next` : 'Playing next')
}

export function addToQueue(song: Song | Song[]) {
  usePlayerStore.getState().appendToQueue(song)
  toast(Array.isArray(song) && song.length > 1 ? `Added ${song.length} to queue` : 'Added to queue')
}

export async function playAlbum(
  server: ServerConfig,
  album: Pick<Album, 'id' | 'name'>,
) {
  const full = await getAlbum(server, album.id)
  const songs = full?.song ?? []
  if (!songs.length) {
    toast('Album has no songs')
    return
  }
  playSongs(songs, 0, { source: 'album', label: album.name || full?.name })
}

export async function queueAlbum(server: ServerConfig, albumId: string) {
  const full = await getAlbum(server, albumId)
  const songs = full?.song ?? []
  if (!songs.length) {
    toast('Album has no songs')
    return
  }
  addToQueue(songs)
}

export function goToAlbum(server: ServerConfig | null, albumId?: string) {
  if (!server || !albumId) return
  void useLibraryStore.getState().loadAlbum(server, albumId)
}

export function goToArtist(server: ServerConfig | null, artistId?: string) {
  if (!server || !artistId) return
  void useLibraryStore.getState().loadArtist(server, artistId)
}

/**
 * Resolve an artist id from a song when Subsonic/queue payloads omit artistId
 * (common on some album tracks). Falls back to album.artistId, then name search.
 */
export async function resolveArtistId(
  server: ServerConfig,
  song: Pick<Song, 'id' | 'artistId' | 'artist' | 'albumId'>,
  albumArtistId?: string | null,
): Promise<string | null> {
  if (song.artistId) return song.artistId
  if (albumArtistId) return albumArtistId
  // Path-stable song id → fresh tags after a local rescan
  if (song.id) {
    const { getSong } = await import('../api/subsonic')
    const fresh = await getSong(server, song.id).catch(() => null)
    if (fresh?.artistId) return fresh.artistId
    if (fresh?.albumId) {
      const album = await getAlbum(server, fresh.albumId).catch(() => null)
      if (album?.artistId) return album.artistId
    }
  }
  if (song.albumId) {
    const album = await getAlbum(server, song.albumId).catch(() => null)
    if (album?.artistId) return album.artistId
  }
  const name = song.artist?.trim()
  if (!name) return null
  const { matchArtist } = await import('./listenbrainz-match')
  const hit = await matchArtist(server, name).catch(() => null)
  return hit?.id ?? null
}

/** Navigate to an artist page, resolving id when the song lacks artistId. */
export async function openArtistPage(
  server: ServerConfig | null,
  song: Pick<Song, 'id' | 'artistId' | 'artist' | 'albumId'>,
  albumArtistId?: string | null,
): Promise<boolean> {
  if (!server) return false
  const id = await resolveArtistId(server, song, albumArtistId)
  if (!id) {
    toast('Artist not found in library')
    return false
  }
  goToArtist(server, id)
  return true
}

export function goToPlaylist(server: ServerConfig | null, playlistId?: string) {
  if (!server || !playlistId) return
  void useLibraryStore.getState().loadPlaylist(server, playlistId)
}

export async function toggleLike(server: ServerConfig | null, song: Song) {
  if (!server) return
  const liked = useLikedStore.getState().isLiked(song.id) || Boolean(song.starred)
  await useLikedStore.getState().toggle(server, song)
  toast(liked ? 'Removed from likes' : 'Liked')
}

export async function startRadio(server: ServerConfig | null, song: Song) {
  if (!server) return
  let similar = await getSimilarSongs2(server, song.id, 40)
  if (!similar.length) similar = await getRandomSongs(server, 40)
  const queue = [song, ...similar.filter((s) => s.id !== song.id)]
  usePlayerStore.getState().playQueue(queue, 0, {
    autoplay: true,
    source: 'radio',
    sourceLabel: song.artist || song.title,
  })
  toast('Radio started')
}
