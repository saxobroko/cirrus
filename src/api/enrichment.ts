/**
 * External metadata enrichment for poorly tagged local files.
 *
 * Sources (no API keys, browser-friendly):
 * - Cover art: Apple iTunes Search API (rewrite artwork size for hi-res)
 * - Lyrics: LRCLIB — optional self-hosted instance first, then public lrclib.net
 *
 * Genius.com is not used directly — official API needs a key, and HTML
 * scraping is blocked by CORS / ToS from a pure browser client. LRCLIB
 * covers most popular catalog with good matching by duration.
 */

import type { Album, Song } from '../api/types'
import {
  durationScore,
  isUnknownAlbum,
  isUnknownArtist,
  normalizeTag,
  resolveSearchIdentity,
  stringSimilarity,
} from '../lib/metadata'

/** Public crowdsourced LRCLIB (always used as final fallback). */
export const PUBLIC_LRCLIB_BASE = 'https://lrclib.net'

export type LrclibSource = 'lrclib' | 'lrclib-self'

export interface EnrichedLyrics {
  lines: { start?: number; text: string; translation?: string }[]
  synced: boolean
  source: 'navidrome' | LrclibSource
  matchedTitle?: string
  matchedArtist?: string
}

export interface EnrichLyricsOptions {
  /** Self-hosted LRCLIB origin (e.g. https://lyrics.home). Tried before public. */
  lrclibBaseUrl?: string | null
  /** Restrict to these LRCLIB sources, tried in this order. */
  sources?: LrclibSource[]
}

/** Normalize a user/env LRCLIB base to origin (+ optional path), no trailing slash /api. */
export function normalizeLrclibBase(
  raw: string | null | undefined,
): string | null {
  const t = (raw || '').trim()
  if (!t) return null
  try {
    const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(t) ? t : `https://${t}`
    const u = new URL(withScheme)
    let path = u.pathname.replace(/\/+$/, '')
    if (path.endsWith('/api')) path = path.slice(0, -4).replace(/\/+$/, '')
    const base = `${u.origin}${path === '/' ? '' : path}`.replace(/\/+$/, '')
    return base || null
  } catch {
    return null
  }
}

export function hasSelfHostedLrclib(preferred?: string | null): boolean {
  const custom = normalizeLrclibBase(preferred)
  return !!custom && custom !== PUBLIC_LRCLIB_BASE
}

/** Ordered bases to try: self-hosted (if set and distinct), then public. */
export function lrclibBases(preferred?: string | null): string[] {
  const custom = normalizeLrclibBase(preferred)
  if (custom && custom !== PUBLIC_LRCLIB_BASE) {
    return [custom, PUBLIC_LRCLIB_BASE]
  }
  return [PUBLIC_LRCLIB_BASE]
}

export interface EnrichedCover {
  url: string
  source: 'itunes' | 'deezer'
  matchedTitle?: string
  matchedArtist?: string
  matchedAlbum?: string
  /**
   * Explicit flag from the matched catalogue entry, when the provider gave
   * one. Useful because a self-hosted library scanned by an older server
   * often has no explicitStatus tag of its own — see lib/explicit.
   * Only trusted because the match already passed the identity gate below.
   */
  explicit?: boolean
}

export interface TrackEnrichment {
  songId: string
  cover: EnrichedCover | null
  lyrics: EnrichedLyrics | null
  identity: { title: string; artist: string; album: string }
  fetchedAt: number
}

// ─── LRC parsing ──────────────────────────────────────

function parseLrc(lrc: string): { start?: number; text: string }[] {
  const lines: { start?: number; text: string }[] = []
  for (const raw of lrc.split(/\r?\n/)) {
    const matches = [...raw.matchAll(/\[(\d{1,2}):(\d{2})(?:[.:](\d{1,3}))?\]/g)]
    const text = raw.replace(/\[\d{1,2}:\d{2}(?:[.:]\d{1,3})?\]/g, '').trim()
    if (!matches.length) {
      if (text) lines.push({ text })
      continue
    }
    for (const m of matches) {
      const min = Number(m[1])
      const sec = Number(m[2])
      let frac = 0
      if (m[3]) {
        frac = m[3].length === 3 ? Number(m[3]) / 1000 : Number(m[3]) / 100
      }
      lines.push({ start: min * 60 + sec + frac, text: text || ' ' })
    }
  }
  return lines.sort((a, b) => (a.start ?? 0) - (b.start ?? 0))
}

function plainToLines(text: string): { text: string }[] {
  return text
    .split(/\r?\n/)
    .map((t) => t.trimEnd())
    .filter((t, i, arr) => t.length > 0 || (i > 0 && i < arr.length - 1))
    .map((t) => ({ text: t || ' ' }))
}

// ─── LRCLIB lyrics ────────────────────────────────────

interface LrcLibHit {
  id: number
  trackName: string
  artistName: string
  albumName?: string
  duration: number
  instrumental?: boolean
  plainLyrics?: string | null
  syncedLyrics?: string | null
}

function scoreLyricsHit(
  hit: LrcLibHit,
  title: string,
  artist: string,
  duration: number,
): number {
  const t = stringSimilarity(hit.trackName || '', title)
  const a = artist
    ? stringSimilarity(hit.artistName || '', artist)
    : 0.4
  const d = durationScore(hit.duration || 0, duration)
  // Prefer hits that actually have lyrics text
  const hasText = hit.syncedLyrics || hit.plainLyrics ? 0.1 : -0.5
  return t * 0.5 + a * 0.3 + d * 0.2 + hasText
}

const LRCLIB_CLIENT =
  'Cirrus/1.0 (https://github.com/err-no-response/cirrus)'

function hitToEnriched(
  hit: LrcLibHit,
  source: LrclibSource,
): EnrichedLyrics | null {
  if (hit.instrumental) {
    return {
      lines: [{ text: '♪ Instrumental' }],
      synced: false,
      source,
      matchedTitle: hit.trackName,
      matchedArtist: hit.artistName,
    }
  }
  if (hit.syncedLyrics?.trim()) {
    const lines = parseLrc(hit.syncedLyrics)
    if (lines.length) {
      return {
        lines,
        synced: lines.some((l) => l.start != null),
        source,
        matchedTitle: hit.trackName,
        matchedArtist: hit.artistName,
      }
    }
  }
  if (hit.plainLyrics?.trim()) {
    return {
      lines: plainToLines(hit.plainLyrics),
      synced: false,
      source,
      matchedTitle: hit.trackName,
      matchedArtist: hit.artistName,
    }
  }
  return null
}

async function fetchLrclibFromBase(
  base: string,
  title: string,
  artist: string,
  album: string,
  duration: number,
): Promise<LrcLibHit | null> {
  const root = base.replace(/\/+$/, '')
  const headers = { 'Lrclib-Client': LRCLIB_CLIENT }
  /** A request errored (network / 5xx) — a miss here isn't a real "no lyrics" */
  let failed = false

  const tryGet = async (): Promise<LrcLibHit | null> => {
    if (!title) return null
    const params = new URLSearchParams({
      track_name: title,
      artist_name: artist || ' ',
      album_name: album || ' ',
    })
    if (duration > 0) params.set('duration', String(Math.round(duration)))
    try {
      const res = await fetch(`${root}/api/get?${params}`, { headers })
      if (res.status === 404) return null
      if (!res.ok) {
        failed = true
        return null
      }
      return (await res.json()) as LrcLibHit
    } catch {
      failed = true
      return null
    }
  }

  const trySearch = async (): Promise<LrcLibHit | null> => {
    const q = [artist, title].filter(Boolean).join(' ').trim() || title
    if (!q) return null
    const params = new URLSearchParams()
    if (title) params.set('track_name', title)
    if (artist) params.set('artist_name', artist)
    if (album) params.set('album_name', album)
    if (!title) params.set('q', q)
    try {
      const res = await fetch(`${root}/api/search?${params}`, { headers })
      if (!res.ok) {
        failed = true
        return null
      }
      const hits = (await res.json()) as LrcLibHit[]
      if (!Array.isArray(hits) || !hits.length) return null
      let best: LrcLibHit | null = null
      let bestScore = 0.45 // minimum confidence
      for (const hit of hits) {
        const s = scoreLyricsHit(hit, title, artist, duration)
        if (s > bestScore) {
          bestScore = s
          best = hit
        }
      }
      return best
    } catch {
      failed = true
      return null
    }
  }

  let hit = await tryGet()
  if (!hit || (!hit.syncedLyrics && !hit.plainLyrics)) {
    hit = await trySearch()
  }
  if (!hit && failed) throw new LrclibUnavailableError(root)
  return hit
}

/** LRCLIB couldn't be asked (vs. answered "not found") — callers should retry later */
export class LrclibUnavailableError extends Error {
  constructor(base: string) {
    super(`LRCLIB unavailable: ${base}`)
    this.name = 'LrclibUnavailableError'
  }
}

async function fetchLrclib(
  title: string,
  artist: string,
  album: string,
  duration: number,
  preferredBase?: string | null,
  sources?: LrclibSource[],
): Promise<EnrichedLyrics | null> {
  const tagged = lrclibBases(preferredBase).map((base) => ({
    base,
    source: (base === PUBLIC_LRCLIB_BASE ? 'lrclib' : 'lrclib-self') as LrclibSource,
  }))
  const ordered = sources
    ? sources.flatMap((s) => tagged.filter((t) => t.source === s))
    : tagged
  let unavailable: unknown = null
  for (const { base, source } of ordered) {
    let hit: LrcLibHit | null
    try {
      hit = await fetchLrclibFromBase(base, title, artist, album, duration)
    } catch (err) {
      unavailable = err
      continue
    }
    if (!hit) continue
    const enriched = hitToEnriched(hit, source)
    if (enriched) return enriched
  }
  if (unavailable) throw unavailable
  return null
}

// ─── Cover art: iTunes + Deezer ───────────────────────

interface ITunesTrack {
  trackName?: string
  artistName?: string
  collectionName?: string
  artworkUrl100?: string
  artworkUrl60?: string
  trackTimeMillis?: number
  kind?: string
  /** "explicit" | "cleaned" | "notExplicit" */
  trackExplicitness?: string
}

function itunesHiRes(url: string, size: number): string {
  // Replace 100x100-75 / 60x60-50 style suffixes with requested size
  return url
    .replace(/\/\d+x\d+bb(\.[a-z]+)$/i, `/${size}x${size}bb$1`)
    .replace(/\d+x\d+([a-z-]*)\.(jpg|png|webp)/i, `${size}x${size}$1.$2`)
}

/** Reject hits that don't match known artist/album identity. */
function passesIdentityGate(
  artist: string,
  album: string,
  hitArtist: string,
  hitAlbum: string,
  opts?: { requireAlbum?: boolean },
): { artistScore: number; albumScore: number } | null {
  const artistScore = artist
    ? stringSimilarity(hitArtist || '', artist)
    : 0.5
  const albumScore = album
    ? stringSimilarity(hitAlbum || '', album)
    : 0.5

  // When we know the artist, never accept a clearly different artist
  // (stops "Greatest Hits" / common titles matching the wrong band).
  if (artist && artistScore < 0.5) return null
  if (opts?.requireAlbum && album && albumScore < 0.5) return null
  return { artistScore, albumScore }
}

async function fetchItunesCover(
  title: string,
  artist: string,
  album: string,
  duration: number,
): Promise<EnrichedCover | null> {
  // Prefer queries that include the artist so we don't land on the wrong release.
  // Only fall back to title/album alone when artist is unknown.
  const queries = (
    artist
      ? [
          [artist, title].filter(Boolean).join(' '),
          album ? [artist, album].filter(Boolean).join(' ') : '',
        ]
      : [title, album]
  ).filter((q) => q && q.trim().length > 1)

  let best: EnrichedCover | null = null
  // Higher bar when both artist + album are known
  let bestScore = artist && album ? 0.55 : 0.45

  for (const term of queries) {
    try {
      const url =
        `https://itunes.apple.com/search?` +
        new URLSearchParams({
          term,
          media: 'music',
          entity: 'song',
          limit: '12',
        })
      const res = await fetch(url)
      if (!res.ok) continue
      const data = (await res.json()) as { results?: ITunesTrack[] }
      for (const r of data.results ?? []) {
        if (!r.artworkUrl100 && !r.artworkUrl60) continue
        const gate = passesIdentityGate(
          artist,
          album,
          r.artistName || '',
          r.collectionName || '',
        )
        if (!gate) continue
        const t = stringSimilarity(r.trackName || '', title)
        const d = durationScore(
          (r.trackTimeMillis || 0) / 1000,
          duration,
        )
        // Weight artist + album enough that a title-only coincidence can't win
        const score =
          t * 0.3 +
          gate.artistScore * 0.35 +
          gate.albumScore * 0.2 +
          d * 0.15
        if (score > bestScore) {
          bestScore = score
          const base = r.artworkUrl100 || r.artworkUrl60 || ''
          best = {
            url: itunesHiRes(base, 600),
            source: 'itunes',
            matchedTitle: r.trackName,
            matchedArtist: r.artistName,
            matchedAlbum: r.collectionName,
            explicit: r.trackExplicitness === 'explicit',
          }
        }
      }
      if (bestScore >= 0.85) break
    } catch {
      /* try next query */
    }
  }
  return best
}

interface DeezerTrack {
  title?: string
  artist?: { name?: string }
  album?: { title?: string; cover_xl?: string; cover_big?: string; cover_medium?: string }
  duration?: number
  explicit_lyrics?: boolean
}

async function fetchDeezerCover(
  title: string,
  artist: string,
  album: string,
  duration: number,
): Promise<EnrichedCover | null> {
  // Always search with artist when known (and album when available)
  const q = (
    artist
      ? [artist, album || title].filter(Boolean).join(' ')
      : [title, album].filter(Boolean).join(' ')
  ).trim()
  if (!q) return null
  try {
    const res = await fetch(
      `https://api.deezer.com/search?` +
        new URLSearchParams({ q, limit: '10' }),
    )
    if (!res.ok) return null
    const data = (await res.json()) as { data?: DeezerTrack[] }
    let best: EnrichedCover | null = null
    let bestScore = artist && album ? 0.55 : 0.45
    for (const r of data.data ?? []) {
      const cover =
        r.album?.cover_xl || r.album?.cover_big || r.album?.cover_medium
      if (!cover) continue
      const gate = passesIdentityGate(
        artist,
        album,
        r.artist?.name || '',
        r.album?.title || '',
      )
      if (!gate) continue
      const t = stringSimilarity(r.title || '', title)
      const d = durationScore(r.duration || 0, duration)
      const score =
        t * 0.3 +
        gate.artistScore * 0.35 +
        gate.albumScore * 0.2 +
        d * 0.15
      if (score > bestScore) {
        bestScore = score
        best = {
          url: cover,
          source: 'deezer',
          matchedTitle: r.title,
          matchedArtist: r.artist?.name,
          matchedAlbum: r.album?.title,
          explicit: r.explicit_lyrics === true,
        }
      }
    }
    return best
  } catch {
    return null
  }
}

// ─── Album covers ─────────────────────────────────────

async function fetchItunesAlbumCover(
  albumName: string,
  artist: string,
): Promise<EnrichedCover | null> {
  // Require artist+album in the search term whenever both exist — album-name-only
  // queries are the main source of wrong covers ("Greatest Hits", "Live", etc.).
  const queries = (
    artist
      ? [[artist, albumName].filter(Boolean).join(' ')]
      : [albumName]
  ).filter((q) => q && q.trim().length > 1)

  let best: EnrichedCover | null = null
  let bestScore = artist ? 0.55 : 0.5

  for (const term of queries) {
    try {
      const url =
        `https://itunes.apple.com/search?` +
        new URLSearchParams({
          term,
          media: 'music',
          entity: 'album',
          limit: '12',
        })
      const res = await fetch(url)
      if (!res.ok) continue
      const data = (await res.json()) as {
        results?: {
          collectionName?: string
          artistName?: string
          artworkUrl100?: string
          artworkUrl60?: string
        }[]
      }
      for (const r of data.results ?? []) {
        if (!r.artworkUrl100 && !r.artworkUrl60) continue
        const gate = passesIdentityGate(
          artist,
          albumName,
          r.artistName || '',
          r.collectionName || '',
          { requireAlbum: true },
        )
        if (!gate) continue
        // Equal weight on artist + album when both are known
        const score = artist
          ? gate.albumScore * 0.55 + gate.artistScore * 0.45
          : gate.albumScore
        if (score > bestScore) {
          bestScore = score
          const base = r.artworkUrl100 || r.artworkUrl60 || ''
          best = {
            url: itunesHiRes(base, 600),
            source: 'itunes',
            matchedTitle: r.collectionName,
            matchedArtist: r.artistName,
            matchedAlbum: r.collectionName,
          }
        }
      }
      if (bestScore >= 0.85) break
    } catch {
      /* next */
    }
  }
  return best
}

async function fetchDeezerAlbumCover(
  albumName: string,
  artist: string,
): Promise<EnrichedCover | null> {
  // Artist + album together; never search album name alone when artist is known
  const q = [artist, albumName].filter(Boolean).join(' ').trim()
  if (!q) return null
  try {
    const res = await fetch(
      `https://api.deezer.com/search/album?` +
        new URLSearchParams({ q, limit: '10' }),
    )
    if (!res.ok) return null
    const data = (await res.json()) as {
      data?: {
        title?: string
        artist?: { name?: string }
        cover_xl?: string
        cover_big?: string
        cover_medium?: string
      }[]
    }
    let best: EnrichedCover | null = null
    let bestScore = artist ? 0.55 : 0.5
    for (const r of data.data ?? []) {
      const cover = r.cover_xl || r.cover_big || r.cover_medium
      if (!cover) continue
      const gate = passesIdentityGate(
        artist,
        albumName,
        r.artist?.name || '',
        r.title || '',
        { requireAlbum: true },
      )
      if (!gate) continue
      const score = artist
        ? gate.albumScore * 0.55 + gate.artistScore * 0.45
        : gate.albumScore
      if (score > bestScore) {
        bestScore = score
        best = {
          url: cover,
          source: 'deezer',
          matchedAlbum: r.title,
          matchedArtist: r.artist?.name,
        }
      }
    }
    return best
  } catch {
    return null
  }
}

// ─── Public API ───────────────────────────────────────

export async function enrichCover(song: Song): Promise<EnrichedCover | null> {
  const id = resolveSearchIdentity(song)
  let cover = await fetchItunesCover(id.title, id.artist, id.album, id.duration)
  if (!cover) {
    cover = await fetchDeezerCover(
      id.title,
      id.artist,
      id.album,
      id.duration,
    )
  }
  return cover
}

/** Cover for an album row (Albums page / grids). */
export async function enrichAlbumCover(
  album: Pick<Album, 'id' | 'name' | 'artist'>,
): Promise<EnrichedCover | null> {
  const name = normalizeTag(album.name)
  const artist = isUnknownArtist(album.artist)
    ? ''
    : normalizeTag(album.artist)
  // Need a real album title; artist-alone lookups produce wrong covers often
  if (!name || isUnknownAlbum(name)) return null
  let cover = await fetchItunesAlbumCover(name, artist)
  if (!cover) {
    cover = await fetchDeezerAlbumCover(name, artist)
  }
  return cover
}

export async function enrichLyrics(
  song: Song,
  opts?: EnrichLyricsOptions,
): Promise<EnrichedLyrics | null> {
  const id = resolveSearchIdentity(song)
  return fetchLrclib(
    id.title,
    id.artist,
    id.album,
    id.duration,
    opts?.lrclibBaseUrl,
    opts?.sources,
  )
}

/** Full enrichment package for a track. */
export async function enrichTrack(
  song: Song,
  opts?: EnrichLyricsOptions,
): Promise<TrackEnrichment> {
  const identity = resolveSearchIdentity(song)
  const [cover, lyrics] = await Promise.all([
    enrichCover(song),
    enrichLyrics(song, opts).catch(() => null),
  ])
  return {
    songId: song.id,
    cover,
    lyrics,
    identity: {
      title: identity.title,
      artist: identity.artist,
      album: identity.album,
    },
    fetchedAt: Date.now(),
  }
}
