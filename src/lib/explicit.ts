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
 * Results are cached by song id. Song rows re-render often and every miss
 * runs several regexes over the joined tags, which is real work once a list
 * is a few hundred rows long.
 */
const cache = new Map<string, boolean>()

export function isExplicit(song: ExplicitInput | null | undefined): boolean {
  if (!song) return false
  const key = song.id
  if (key != null) {
    const hit = cache.get(key)
    if (hit !== undefined) return hit
  }
  const result = detectExplicit(song)
  if (key != null) cache.set(key, result)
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

  const blob = [
    song.title,
    song.album,
    song.artist,
    song.path,
    song.genre,
  ]
    .filter(Boolean)
    .join(' ')

  if (!blob) return false
  if (CLEAN_EDIT.test(blob) && !PACKAGING.test(blob)) return false
  if (PACKAGING.test(blob)) return true
  if (STRONG.test(blob)) return true
  return false
}
