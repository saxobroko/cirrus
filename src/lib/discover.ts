/**
 * Explainable discovery mixes — client-side over history + Subsonic APIs.
 */
import type { Album, ServerConfig, Song } from '../api/types'
import {
  getAlbumList2,
  getRandomSongs,
  getSimilarSongs2,
  getTopSongs,
} from '../api/subsonic'
import type { HistorySongEntry } from '../stores/history'

export interface DiscoverRail<T> {
  id: string
  title: string
  reason: string
  items: T[]
}

const QUICK_PICKS_TARGET = 20
const MAX_PER_ARTIST = 2
const MAX_PER_ALBUM = 1

function bump(map: Map<string, number>, key: string | undefined, amount: number) {
  if (!key) return
  const k = key.trim().toLowerCase()
  if (!k) return
  map.set(k, (map.get(k) ?? 0) + amount)
}

function shuffleInPlace<T>(arr: T[]): T[] {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1))
    ;[arr[i], arr[j]] = [arr[j], arr[i]]
  }
  return arr
}

/**
 * Quick picks from taste — history, likes, similar tracks, and top songs
 * from artists you actually play. Falls back to random when there's no signal.
 */
export async function loadQuickPicks(
  config: ServerConfig,
  history: HistorySongEntry[],
  likedSongs: Song[],
  opts?: { influence?: boolean },
): Promise<Song[]> {
  const influence = opts?.influence !== false
  const hasTaste = influence && (history.length > 0 || likedSongs.length > 0)

  if (!hasTaste) {
    return getRandomSongs(config, QUICK_PICKS_TARGET).catch(() => [] as Song[])
  }

  const artistWeight = new Map<string, number>()
  const genreWeight = new Map<string, number>()
  /** lowercase artist → best display name for API calls */
  const artistLabel = new Map<string, string>()
  const recentSongIds = new Set<string>()

  const noteArtist = (name: string | undefined, amount: number) => {
    if (!name?.trim()) return
    const key = name.trim().toLowerCase()
    bump(artistWeight, name, amount)
    if (!artistLabel.has(key) || name.trim().length > (artistLabel.get(key)?.length ?? 0)) {
      artistLabel.set(key, name.trim())
    }
  }

  // Recency-weighted taste from listening history
  history.slice(0, 80).forEach((e, i) => {
    const decay = Math.max(0.25, 1 - i / 100)
    noteArtist(e.song.artist, decay * 2)
    bump(genreWeight, e.song.genre, decay)
    if (i < 40) recentSongIds.add(e.song.id)
  })

  // Likes are a strong explicit signal
  for (const s of likedSongs.slice(0, 60)) {
    noteArtist(s.artist, 3)
    bump(genreWeight, s.genre, 1.5)
  }

  const topArtists = [...artistWeight.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 6)
    .map(([key]) => artistLabel.get(key) ?? key)

  // Seed similar-song fetches from recent plays + a couple of likes
  const seedIds: string[] = []
  const seenSeed = new Set<string>()
  for (const e of history.slice(0, 8)) {
    if (seenSeed.has(e.song.id)) continue
    seenSeed.add(e.song.id)
    seedIds.push(e.song.id)
    if (seedIds.length >= 4) break
  }
  for (const s of likedSongs.slice(0, 12)) {
    if (seenSeed.has(s.id)) continue
    seenSeed.add(s.id)
    seedIds.push(s.id)
    if (seedIds.length >= 6) break
  }

  const [similarBatches, topBatches, randomPool] = await Promise.all([
    Promise.all(
      seedIds.map((id) =>
        getSimilarSongs2(config, id, 20).catch(() => [] as Song[]),
      ),
    ),
    Promise.all(
      topArtists.map((artist) =>
        getTopSongs(config, artist, 10).catch(() => [] as Song[]),
      ),
    ),
    getRandomSongs(config, 80).catch(() => [] as Song[]),
  ])

  type Scored = { song: Song; score: number }
  const byId = new Map<string, Scored>()
  const likedIds = new Set(likedSongs.map((s) => s.id))

  const add = (song: Song | undefined, base: number) => {
    if (!song?.id || recentSongIds.has(song.id)) return
    let score = base
    const artistKey = song.artist?.trim().toLowerCase()
    if (artistKey && artistWeight.has(artistKey)) {
      score += Math.min(4, (artistWeight.get(artistKey) ?? 0) * 0.6)
    }
    const genreKey = song.genre?.trim().toLowerCase()
    if (genreKey && genreWeight.has(genreKey)) {
      score += Math.min(2.5, (genreWeight.get(genreKey) ?? 0) * 0.5)
    }
    if (song.starred || likedIds.has(song.id)) score += 1.5
    if ((song.userRating ?? 0) >= 4) score += 1.2
    else if ((song.userRating ?? 0) >= 3) score += 0.5
    // Prefer tracks that have been played at least a little (not total deep cuts)
    if ((song.playCount ?? 0) >= 3) score += 0.4
    // Tiny jitter so ties don't always pick the same order
    score += Math.random() * 0.35

    const prev = byId.get(song.id)
    if (!prev || score > prev.score) byId.set(song.id, { song, score })
  }

  for (const batch of similarBatches) {
    for (const s of batch) add(s, 5)
  }
  for (const batch of topBatches) {
    for (const s of batch) add(s, 4.5)
  }
  // Familiar likes you haven't spun recently
  for (const s of likedSongs) add(s, 3.5)
  // Soft fill from random, scored by taste overlap (genre/artist)
  for (const s of randomPool) add(s, 1)

  const ranked = [...byId.values()].sort((a, b) => b.score - a.score)

  // Diversity: cap per artist / album, mild shuffle within score bands
  const picks: Song[] = []
  const artistCount = new Map<string, number>()
  const albumCount = new Map<string, number>()

  // Take top band, shuffle lightly so refreshes feel fresh
  const band = ranked.slice(0, Math.min(ranked.length, QUICK_PICKS_TARGET * 3))
  shuffleInPlace(band)
  band.sort((a, b) => {
    // Re-sort after shuffle but keep close scores mixed
    const bucket = (s: number) => Math.floor(s)
    return bucket(b.score) - bucket(a.score)
  })

  for (const { song } of band) {
    const artist = song.artist?.trim().toLowerCase() || ''
    const album = song.albumId || song.album || ''
    if (artist && (artistCount.get(artist) ?? 0) >= MAX_PER_ARTIST) continue
    if (album && (albumCount.get(album) ?? 0) >= MAX_PER_ALBUM) continue
    picks.push(song)
    if (artist) artistCount.set(artist, (artistCount.get(artist) ?? 0) + 1)
    if (album) albumCount.set(album, (albumCount.get(album) ?? 0) + 1)
    if (picks.length >= QUICK_PICKS_TARGET) break
  }

  if (picks.length < QUICK_PICKS_TARGET) {
    for (const s of shuffleInPlace([...randomPool])) {
      if (recentSongIds.has(s.id) || picks.some((p) => p.id === s.id)) continue
      picks.push(s)
      if (picks.length >= QUICK_PICKS_TARGET) break
    }
  }

  return picks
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
