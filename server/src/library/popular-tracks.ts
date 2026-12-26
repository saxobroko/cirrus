/**
 * Artist popular tracks via Deezer catalogue + local library match.
 * Free public Deezer API (no key). Cached ~24h per artist name.
 */
import {
  getLibraryDb,
  libraryEnabled,
  type SongRow,
} from './db.js'

const DEEZER = 'https://api.deezer.com'
const CACHE_TTL_MS = 24 * 60 * 60 * 1000
const USER_AGENT = 'Cirrus/1.0 (https://github.com/saxobroko/cirrus; self-hosted music)'

export type PopularSongPayload = {
  id: string
  parent?: string
  title: string
  album?: string
  albumId?: string
  artist?: string
  artistId?: string
  track?: number
  year?: number
  genre?: string
  size?: number
  contentType?: string
  suffix?: string
  duration?: number
  bitRate?: number
  samplingRate?: number
  bitDepth?: number
  channelCount?: number
  path?: string
  coverArt?: string
  playCount?: number
  discNumber?: number
  created?: string
  type?: string
  isDir?: boolean
}

export type PopularTrack = {
  rank: number
  title: string
  album?: string
  artist: string
  duration?: number
  coverUrl?: string
  deezerTrackId?: number
  song: PopularSongPayload | null
}

export type ArtistPopularResponse = {
  source: 'deezer' | 'local'
  tracks: PopularTrack[]
}

type CacheEntry = { at: number; value: ArtistPopularResponse }

const cache = new Map<string, CacheEntry>()

type DeezerArtist = { id: number; name: string }
type DeezerTrack = {
  id: number
  title: string
  title_short?: string
  duration?: number
  artist?: { name?: string }
  album?: {
    title?: string
    cover_medium?: string
    cover_big?: string
    cover_xl?: string
  }
}

function songPayload(s: SongRow): PopularSongPayload {
  return {
    id: s.id,
    parent: s.album_id || undefined,
    title: s.title,
    album: s.album_name || undefined,
    albumId: s.album_id || undefined,
    artist: s.artist_name || undefined,
    artistId: s.artist_id || undefined,
    track: s.track ?? undefined,
    year: s.year ?? undefined,
    genre: s.genre || undefined,
    size: s.size,
    contentType: s.content_type || undefined,
    suffix: s.suffix || undefined,
    duration: s.duration || undefined,
    bitRate: s.bit_rate ?? undefined,
    samplingRate: s.sample_rate ?? undefined,
    bitDepth: s.bit_depth ?? undefined,
    channelCount: s.channels ?? undefined,
    path: s.path,
    coverArt: s.cover_art_id || s.album_id || s.id,
    playCount: s.play_count,
    discNumber: s.disc ?? undefined,
    created: s.created || undefined,
    type: 'music',
    isDir: false,
  }
}

/** Normalize for fuzzy title match: lowercase, drop feat/parens/punct. */
export function normalizeTitle(raw: string): string {
  return raw
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\([^)]*\)|\[[^\]]*\]/g, ' ')
    .replace(/\b(feat|ft|featuring|with)\b\.?.*/g, ' ')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function stringSimilarity(a: string, b: string): number {
  const s1 = a.toLowerCase().trim()
  const s2 = b.toLowerCase().trim()
  if (!s1 || !s2) return 0
  if (s1 === s2) return 1
  if (s1.includes(s2) || s2.includes(s1)) return 0.85
  const bigrams = (s: string) => {
    const g = new Map<string, number>()
    for (let i = 0; i < s.length - 1; i++) {
      const bg = s.slice(i, i + 2)
      g.set(bg, (g.get(bg) || 0) + 1)
    }
    return g
  }
  const g1 = bigrams(s1)
  const g2 = bigrams(s2)
  let intersection = 0
  for (const [k, v] of g1) {
    intersection += Math.min(v, g2.get(k) || 0)
  }
  return (2 * intersection) / (s1.length + s2.length - 2 || 1)
}

async function deezerJson<T>(path: string): Promise<T | null> {
  try {
    const res = await fetch(`${DEEZER}${path}`, {
      headers: { Accept: 'application/json', 'User-Agent': USER_AGENT },
      signal: AbortSignal.timeout(12_000),
    })
    if (!res.ok) return null
    return (await res.json()) as T
  } catch {
    return null
  }
}

function pickDeezerArtist(artists: DeezerArtist[], query: string): DeezerArtist | null {
  if (!artists.length) return null
  const q = query.trim().toLowerCase()
  const exact = artists.find((a) => a.name.trim().toLowerCase() === q)
  if (exact) return exact
  let best: DeezerArtist | null = null
  let bestScore = 0.55
  for (const a of artists) {
    const score = stringSimilarity(a.name, query)
    if (score > bestScore) {
      bestScore = score
      best = a
    }
  }
  return best ?? artists[0] ?? null
}

function matchLibrarySong(
  artistName: string,
  title: string,
  durationSec?: number,
): SongRow | null {
  if (!libraryEnabled()) return null
  let rows: SongRow[] = []
  try {
    rows = getLibraryDb()
      .prepare(
        `SELECT * FROM songs WHERE artist_name = ? COLLATE NOCASE`,
      )
      .all(artistName) as SongRow[]
  } catch {
    return null
  }
  if (!rows.length) return null

  const want = normalizeTitle(title)
  if (!want) return null

  let best: SongRow | null = null
  let bestScore = 0.72
  for (const row of rows) {
    const got = normalizeTitle(row.title)
    if (!got) continue
    if (got === want) {
      // Exact normalized title — prefer closer duration when available
      if (durationSec && row.duration) {
        const diff = Math.abs(row.duration - durationSec)
        if (diff <= 5) return row
        if (!best || bestScore < 1) {
          best = row
          bestScore = 0.98
        }
        continue
      }
      return row
    }
    let score = stringSimilarity(got, want)
    if (durationSec && row.duration) {
      const diff = Math.abs(row.duration - durationSec)
      if (diff <= 2) score += 0.08
      else if (diff <= 5) score += 0.04
      else if (diff > 20) score -= 0.1
    }
    if (score > bestScore) {
      bestScore = score
      best = row
    }
  }
  return best
}

function localTopTracks(artistName: string, count: number): PopularTrack[] {
  if (!libraryEnabled()) return []
  try {
    const songs = getLibraryDb()
      .prepare(
        `SELECT * FROM songs WHERE artist_name = ? COLLATE NOCASE
         ORDER BY play_count DESC, title LIMIT ?`,
      )
      .all(artistName, count) as SongRow[]
    return songs.map((s, i) => ({
      rank: i + 1,
      title: s.title,
      album: s.album_name || undefined,
      artist: s.artist_name || artistName,
      duration: s.duration || undefined,
      song: songPayload(s),
    }))
  } catch {
    return []
  }
}

async function fetchDeezerPopular(
  artistName: string,
  count: number,
): Promise<PopularTrack[] | null> {
  const search = await deezerJson<{ data?: DeezerArtist[] }>(
    `/search/artist?${new URLSearchParams({ q: artistName, limit: '5' })}`,
  )
  const artist = pickDeezerArtist(search?.data ?? [], artistName)
  if (!artist) return null

  const top = await deezerJson<{ data?: DeezerTrack[] }>(
    `/artist/${artist.id}/top?${new URLSearchParams({ limit: String(count) })}`,
  )
  const tracks = top?.data ?? []
  if (!tracks.length) return null

  return tracks.slice(0, count).map((t, i) => {
    const title = (t.title_short || t.title || '').trim() || 'Unknown'
    const artistLabel = (t.artist?.name || artist.name || artistName).trim()
    const album = t.album?.title || undefined
    const duration = typeof t.duration === 'number' ? t.duration : undefined
    const coverUrl =
      t.album?.cover_medium || t.album?.cover_big || t.album?.cover_xl || undefined
    const matched = matchLibrarySong(artistName, title, duration)
    // Also try Deezer artist label if local tags differ slightly
    const song =
      matched ||
      (artistLabel !== artistName
        ? matchLibrarySong(artistLabel, title, duration)
        : null)
    return {
      rank: i + 1,
      title,
      album,
      artist: artistLabel,
      duration,
      coverUrl,
      deezerTrackId: t.id,
      song: song ? songPayload(song) : null,
    }
  })
}

export async function getArtistPopularTracks(
  artistName: string,
  count = 10,
): Promise<ArtistPopularResponse> {
  const name = artistName.trim()
  const limit = Math.min(Math.max(count || 10, 1), 25)
  if (!name) return { source: 'local', tracks: [] }

  const cacheKey = `${name.toLowerCase()}::${limit}`
  const hit = cache.get(cacheKey)
  if (hit && Date.now() - hit.at < CACHE_TTL_MS) {
    return hit.value
  }

  const deezerTracks = await fetchDeezerPopular(name, limit)
  let value: ArtistPopularResponse
  if (deezerTracks?.length) {
    value = { source: 'deezer', tracks: deezerTracks }
  } else {
    value = { source: 'local', tracks: localTopTracks(name, limit) }
  }

  cache.set(cacheKey, { at: Date.now(), value })
  // Bound cache size
  if (cache.size > 500) {
    const oldest = [...cache.entries()].sort((a, b) => a[1].at - b[1].at)
    for (const [k] of oldest.slice(0, 100)) cache.delete(k)
  }
  return value
}
