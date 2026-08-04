/**
 * Explainable discovery mixes — client-side over history + Subsonic APIs.
 */
import type { Album, ServerConfig, Song } from '../api/types'
import {
  getAlbumList2,
  getRandomSongs,
  getSimilarSongs2,
} from '../api/subsonic'
import type { HistorySongEntry } from '../stores/history'

export interface DiscoverRail<T> {
  id: string
  title: string
  reason: string
  items: T[]
}

export async function loadBecauseYouPlayed(
  config: ServerConfig,
  history: HistorySongEntry[],
): Promise<DiscoverRail<Song> | null> {
  const seed = history[0]?.song
  if (!seed) return null
  let similar = await getSimilarSongs2(config, seed.id, 24).catch(() => [] as Song[])
  if (!similar.length) {
    similar = await getRandomSongs(config, 24).catch(() => [] as Song[])
  }
  const items = similar.filter((s) => s.id !== seed.id).slice(0, 20)
  if (!items.length) return null
  return {
    id: 'becauseYouPlayed',
    title: 'Because you played…',
    reason: `Because you played “${seed.title}”${seed.artist ? ` — ${seed.artist}` : ''}`,
    items,
  }
}

export async function loadNewInLibrary(
  config: ServerConfig,
): Promise<DiscoverRail<Album>> {
  const items = await getAlbumList2(config, 'newest', 24).catch(() => [] as Album[])
  return {
    id: 'recentlyAdded',
    title: 'New in your library',
    reason: 'Recently added to your server',
    items,
  }
}

export async function loadHeavyRotation(
  config: ServerConfig,
): Promise<DiscoverRail<Album>> {
  const items = await getAlbumList2(config, 'frequent', 18).catch(() => [] as Album[])
  return {
    id: 'heavyRotation',
    title: 'Heavy rotation',
    reason: 'Most played on your server',
    items,
  }
}

export async function loadDeepCuts(
  config: ServerConfig,
): Promise<DiscoverRail<Song>> {
  const pool = await getRandomSongs(config, 80).catch(() => [] as Song[])
  const deep = pool
    .filter((s) => s.playCount == null || s.playCount <= 2)
    .slice(0, 20)
  const items = deep.length >= 6 ? deep : pool.slice(0, 16)
  return {
    id: 'deepCuts',
    title: 'Deep cuts',
    reason: deep.length >= 6
      ? 'Low play count on your server'
      : 'Lesser-heard tracks from your library',
    items,
  }
}

/** Albums you used to play that haven’t shown up in recent history */
export function loadRediscoverAlbums(
  history: HistorySongEntry[],
  recentAlbumIds: Set<string>,
): DiscoverRail<Album> | null {
  // Older half of history → albums not in last 8 plays
  const older = history.slice(8)
  const seen = new Set<string>()
  const albums: Album[] = []
  for (const e of older) {
    const s = e.song
    if (!s.albumId || recentAlbumIds.has(s.albumId) || seen.has(s.albumId)) continue
    seen.add(s.albumId)
    albums.push({
      id: s.albumId,
      name: s.album || 'Album',
      artist: s.artist,
      coverArt: s.coverArt,
      artistId: s.artistId,
    })
    if (albums.length >= 16) break
  }
  if (albums.length < 3) return null
  return {
    id: 'rediscover',
    title: 'Rediscover',
    reason: 'From earlier in your listening history',
    items: albums,
  }
}
