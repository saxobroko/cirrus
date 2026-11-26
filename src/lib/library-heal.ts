/**
 * Heal stale album/artist ids after local-library retags/rescans.
 *
 * Song ids are path-stable; album/artist ids are hashed from tags and can
 * move when beets rewrites metadata. Queue/history often still hold the old
 * ids — getAlbum/getArtist then 404 while search (fresh ids) still works.
 */

import type { ServerConfig, Song } from '../api/types'
import { getSong } from '../api/subsonic'
import { matchAlbum, matchArtist } from './listenbrainz-match'
import { usePlayerStore } from '../stores/player'

function patchQueueSong(id: string, patch: Partial<Song>) {
  usePlayerStore.getState().patchSongInQueue(id, patch)
}

function patchQueueByAlbumId(staleAlbumId: string, patch: Partial<Song>) {
  const { queue } = usePlayerStore.getState()
  for (const s of queue) {
    if (s.albumId === staleAlbumId) patchQueueSong(s.id, patch)
  }
}

function patchQueueByArtistId(staleArtistId: string, patch: Partial<Song>) {
  const { queue } = usePlayerStore.getState()
  for (const s of queue) {
    if (s.artistId === staleArtistId) patchQueueSong(s.id, patch)
  }
}

function queueSongsForAlbum(albumId: string): Song[] {
  return usePlayerStore.getState().queue.filter((s) => s.albumId === albumId)
}

function queueSongsForArtist(artistId: string): Song[] {
  return usePlayerStore.getState().queue.filter((s) => s.artistId === artistId)
}

/** Resolve a current album id when `staleId` no longer exists on the server. */
export async function healAlbumId(
  config: ServerConfig,
  staleId: string,
): Promise<string | null> {
  const candidates = queueSongsForAlbum(staleId)
  for (const s of candidates) {
    const fresh = await getSong(config, s.id).catch(() => null)
    if (!fresh) continue
    if (fresh.albumId && fresh.albumId !== staleId) {
      const patch: Partial<Song> = {
        albumId: fresh.albumId,
        artistId: fresh.artistId ?? s.artistId,
        album: fresh.album ?? s.album,
        artist: fresh.artist ?? s.artist,
        coverArt: fresh.coverArt ?? s.coverArt,
      }
      patchQueueByAlbumId(staleId, patch)
      return fresh.albumId
    }
    // Song still reports this album id — not a stale-id case
    if (fresh.albumId === staleId) return null
  }

  const named = candidates.find((s) => s.album?.trim())
  if (named?.album) {
    const hit = await matchAlbum(config, named.artist || '', named.album).catch(() => null)
    if (hit?.id && hit.id !== staleId) {
      patchQueueByAlbumId(staleId, {
        albumId: hit.id,
        artistId: hit.artistId ?? named.artistId,
      })
      return hit.id
    }
  }
  return null
}

/** Resolve a current artist id when `staleId` no longer exists on the server. */
export async function healArtistId(
  config: ServerConfig,
  staleId: string,
): Promise<string | null> {
  const candidates = queueSongsForArtist(staleId)
  for (const s of candidates) {
    const fresh = await getSong(config, s.id).catch(() => null)
    if (!fresh) continue
    if (fresh.artistId && fresh.artistId !== staleId) {
      const patch: Partial<Song> = {
        artistId: fresh.artistId,
        albumId: fresh.albumId ?? s.albumId,
        artist: fresh.artist ?? s.artist,
        album: fresh.album ?? s.album,
      }
      patchQueueByArtistId(staleId, patch)
      return fresh.artistId
    }
    if (fresh.artistId === staleId) return null
  }

  const named = candidates.find((s) => s.artist?.trim())
  if (named?.artist) {
    const hit = await matchArtist(config, named.artist).catch(() => null)
    if (hit?.id && hit.id !== staleId) {
      patchQueueByArtistId(staleId, { artistId: hit.id })
      return hit.id
    }
  }
  return null
}
