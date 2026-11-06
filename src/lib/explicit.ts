/**
 * Explicit-content detection for Subsonic / OpenSubsonic tracks.
 * Prefers server flag when present; falls back to title/path/album heuristics.
 */
import type { Song } from '../api/types'

/** Clear parental / explicit packaging markers */
const PACKAGING =
  /\b(explicit|uncensored|parental\s*advisory|dirty\s*version|uncut)\b|\[e\]|\(e\)|\*explicit\*|\(explicit\)|\[explicit\]|\{explicit\}|_explicit|[-_\s]explicit(?:[-_\s]|$)/i

/**
 * Common strong-language tokens in titles/filenames (self-hosted tags are messy).
 * Conservative list — false positives beat missing badges for a self-hosted player.
 */
const STRONG =
  /\b(fuck|fucking|fucked|fucks|shit|bullshit|bitch|bitches|asshole|motherfuck|nigga|nigger|cunt|cock\b|dick\b|pussy|whore|slut|faggot|retard)\w*/i

/** Clean edits should not be tagged */
const CLEAN_EDIT =
  /\b(clean(\s+version)?|radio\s+edit|edited|censored|no\s+swearing)\b/i

type ExplicitInput = Pick<
  Song,
  'title' | 'path' | 'genre' | 'explicitStatus' | 'album' | 'artist'
> &
  Partial<Pick<Song, 'id'>>

/**
 * Results are cached by song id + status. Song rows re-render often; every
 * miss used to join tags and run several regexes across the whole list.
 */
const cache = new Map<string, boolean>()
const CACHE_MAX = 4000

function cacheKey(song: ExplicitInput): string | null {
  if (song.id == null) return null
  return `${song.id}\0${song.explicitStatus ?? ''}`
}

function cacheSet(key: string, value: boolean) {
  if (cache.size >= CACHE_MAX) {
    // Drop oldest insertion — Map preserves order
    const first = cache.keys().next().value
    if (first !== undefined) cache.delete(first)
  }
  cache.set(key, value)
}

export function isExplicit(song: ExplicitInput | null | undefined): boolean {
  if (!song) return false
  const key = cacheKey(song)
  if (key != null) {
    const hit = cache.get(key)
    if (hit !== undefined) return hit
  }
  const result = detectExplicit(song)
  if (key != null) cacheSet(key, result)
  return result
}

function detectExplicit(song: ExplicitInput): boolean {
  const status = String(song.explicitStatus ?? '')
    .toLowerCase()
    .trim()
  if (
    status === 'explicit' ||
    status === 'e' ||
    status === 'true' ||
    status === '1' ||
    status === 'yes'
  ) {
    return true
  }
  if (
    status === 'clean' ||
    status === 'c' ||
    status === 'false' ||
    status === '0' ||
    status === 'no'
  ) {
    return false
  }

  // Title first (cheapest + where most markers live), then path/album/artist/genre.
  const fields = [song.title, song.path, song.album, song.artist, song.genre]
  let sawClean = false
  for (const field of fields) {
    if (!field) continue
    if (PACKAGING.test(field)) return true
    if (CLEAN_EDIT.test(field)) sawClean = true
  }
  // Clean edits suppress the strong-language heuristic (same as before)
  if (sawClean) return false
  for (const field of fields) {
    if (field && STRONG.test(field)) return true
  }
  return false
}
