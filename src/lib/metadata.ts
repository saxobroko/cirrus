import type { Song } from '../api/types'

const UNKNOWN_ARTISTS = new Set([
  '',
  'unknown',
  'unknown artist',
  'various artists',
  'various',
  '<unknown>',
  'n/a',
  'na',
  'none',
  'null',
  'undefined',
  'artist',
  'unknownartist',
])

const UNKNOWN_ALBUMS = new Set([
  '',
  'unknown',
  'unknown album',
  '<unknown>',
  'n/a',
  'na',
  'none',
  'album',
  'singles',
])

/** Titles that look like placeholder / track-number-only tags */
const GENERIC_TITLE =
  /^(track\s*\d+|audio\s*\d+|song\s*\d+|untitled|\d{1,3}|disc\s*\d+\s*track\s*\d+)$/i

export function normalizeTag(value?: string | null): string {
  return (value ?? '').trim().replace(/\s+/g, ' ')
}

export function isUnknownArtist(artist?: string | null): boolean {
  return UNKNOWN_ARTISTS.has(normalizeTag(artist).toLowerCase())
}

export function isUnknownAlbum(album?: string | null): boolean {
  return UNKNOWN_ALBUMS.has(normalizeTag(album).toLowerCase())
}

export function isGenericTitle(title?: string | null): boolean {
  const t = normalizeTag(title)
  if (!t) return true
  if (GENERIC_TITLE.test(t)) return true
  // Bare file-like names without spaces sometimes are OK; only flag pure track nums
  return false
}

export function needsCoverEnrichment(song: Pick<Song, 'coverArt' | 'albumId'>): boolean {
  // Navidrome always has some id-based cover art endpoint, but placeholder
  // art is still returned when the file has none. We treat missing coverArt
  // as needing enrichment; components also fall back when the image errors.
  return !song.coverArt && !song.albumId
}

/**
 * True when tags are missing/generic enough that external matching will help.
 */
export function needsMetadataEnrichment(song: Song): boolean {
  return (
    isUnknownArtist(song.artist) ||
    isGenericTitle(song.title) ||
    isUnknownAlbum(song.album) ||
    needsCoverEnrichment(song)
  )
}

/** Strip extension and common noise from a filename. */
export function cleanFilename(name: string): string {
  let s = name.replace(/\.[a-z0-9]{2,5}$/i, '')
  // Remove leading track numbers: "01 - ", "1.", "01_"
  s = s.replace(/^\s*\d{1,3}\s*[-._)\]]\s*/i, '')
  s = s.replace(/[_]+/g, ' ')
  s = s.replace(/\s+/g, ' ').trim()
  return s
}

/**
 * Best-effort identity for search when tags are weak.
 * Prefers real tags, then path/filename heuristics ("Artist - Title").
 */
export function resolveSearchIdentity(song: Song): {
  title: string
  artist: string
  album: string
  duration: number
  weak: boolean
} {
  let title = normalizeTag(song.title)
  let artist = normalizeTag(song.artist)
  let album = normalizeTag(song.album)
  let weak =
    isUnknownArtist(artist) || isGenericTitle(title) || isUnknownAlbum(album)

  const path = song.path || ''
  const file = path.split(/[/\\]/).pop() || ''
  const cleaned = cleanFilename(file)

  // "Artist - Title" or "Artist – Title"
  const dash = cleaned.match(/^(.+?)\s[-–—]\s(.+)$/)
  if (dash) {
    if (isUnknownArtist(artist)) artist = dash[1].trim()
    if (isGenericTitle(title)) title = dash[2].trim()
  } else if (isGenericTitle(title) && cleaned) {
    title = cleaned
  }

  // Parent folder sometimes is album or artist
  const parts = path.split(/[/\\]/).filter(Boolean)
  if (parts.length >= 2) {
    const parent = cleanFilename(parts[parts.length - 2] || '')
    const grand = cleanFilename(parts[parts.length - 3] || '')
    if (isUnknownAlbum(album) && parent && !/^\d+$/.test(parent)) {
      // Common layout: Artist/Album/track
      if (grand && isUnknownArtist(artist)) {
        artist = grand
        album = parent
      } else if (!isUnknownArtist(artist)) {
        album = parent
      }
    }
  }

  if (!title) title = cleaned || 'Unknown Title'
  if (isUnknownArtist(artist)) artist = ''
  if (isUnknownAlbum(album)) album = ''

  weak =
    !artist ||
    isGenericTitle(title) ||
    !album ||
    needsCoverEnrichment(song)

  return {
    title,
    artist,
    album,
    duration: song.duration ?? 0,
    weak,
  }
}

/** Simple similarity 0–1 (Dice coefficient on bigrams). */
export function stringSimilarity(a: string, b: string): number {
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

export function durationScore(aSec: number, bSec: number): number {
  if (!aSec || !bSec) return 0.5
  const diff = Math.abs(aSec - bSec)
  if (diff <= 2) return 1
  if (diff <= 5) return 0.85
  if (diff <= 12) return 0.6
  if (diff <= 30) return 0.3
  return 0.05
}
