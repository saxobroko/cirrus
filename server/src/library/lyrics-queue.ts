/**
 * On-demand lrcsmith queue: when a listener hits a track with no synced lyrics,
 * its library path is appended to a queue file. A separate lrcsmith worker
 * (docker/lrcsmith-worker.sh) drains the file and writes `.lrc` sidecars, which
 * Navidrome and resolveSongLyrics() pick up on the next lookup.
 *
 * Cirrus never runs lrcsmith itself — the worker owns the GPU and the models.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { getLibraryDb, libraryEnabled } from './db.js'

const QUEUE_DIR = process.env.CIRRUS_LRCSMITH_QUEUE_DIR || ''
const QUEUE_FILE = QUEUE_DIR ? join(QUEUE_DIR, 'queue.txt') : ''
const ATTEMPTS_FILE = QUEUE_DIR ? join(QUEUE_DIR, 'attempts.json') : ''
/** A failed generation is retried after this long (new LRCLIB data, newer lrcsmith) */
const RETRY_AFTER_MS = 14 * 24 * 60 * 60 * 1000
const DURATION_SLACK_S = 3

export interface GenerationRequest {
  title: string
  artist?: string
  duration?: number
}

export type GenerationOutcome =
  | 'queued'
  | 'already-queued'
  | 'has-lyrics'
  | 'not-in-library'
  | 'disabled'

type SongMatch = {
  id: string
  path: string
  title: string
  artist_name: string | null
  duration: number | null
  lyrics_synced: number
}

let attempts: Record<string, number> | null = null

function loadAttempts(): Record<string, number> {
  if (attempts) return attempts
  try {
    attempts = JSON.parse(readFileSync(ATTEMPTS_FILE, 'utf8')) as Record<string, number>
  } catch {
    attempts = {}
  }
  return attempts
}

function saveAttempts() {
  const now = Date.now()
  const all = loadAttempts()
  for (const [path, at] of Object.entries(all)) {
    if (now - at > RETRY_AFTER_MS) delete all[path]
  }
  writeFileSync(ATTEMPTS_FILE, JSON.stringify(all), 'utf8')
}

export function lyricsQueueEnabled(): boolean {
  return Boolean(QUEUE_DIR) && libraryEnabled()
}

function norm(s: string | null | undefined): string {
  return (s || '').toLowerCase().normalize('NFKD').replace(/[^\p{L}\p{N}]+/gu, '')
}

/** "A • B", "A feat. B", "A, B" → each credited name, normalised */
function artistNames(s: string | null | undefined): string[] {
  return (s || '')
    .split(/\s*(?:•|·|;|,|&|\/|\bfeat\.?|\bft\.?|\bwith\b|\bx\b)\s*/i)
    .map(norm)
    .filter(Boolean)
}

function sameArtist(a: string | null | undefined, b: string | null | undefined): boolean {
  const left = artistNames(a)
  const right = artistNames(b)
  if (!left.length || !right.length) return true
  return left.some((x) => right.includes(x))
}

/** The library file for a track played via another server (Navidrome ids differ). */
function findLibrarySong(req: GenerationRequest): SongMatch | null {
  const title = req.title.trim()
  if (!title) return null
  const rows = getLibraryDb()
    .prepare(
      `SELECT id, path, title, artist_name, duration, lyrics_synced FROM songs
       WHERE title = ? COLLATE NOCASE LIMIT 25`,
    )
    .all(title) as SongMatch[]
  const fits = rows.filter(
    (r) =>
      r.path &&
      sameArtist(r.artist_name, req.artist) &&
      !(req.duration && r.duration && Math.abs(req.duration - r.duration) > DURATION_SLACK_S),
  )
  const cost = (r: SongMatch) =>
    (req.duration ? Math.abs((r.duration || 0) - req.duration) : 0) + (r.title === title ? 0 : 0.5)
  return fits.reduce<SongMatch | null>((best, r) => (!best || cost(r) < cost(best) ? r : best), null)
}

function hasSyncedSidecar(audioPath: string): boolean {
  const lrc = audioPath.replace(/\.[^./\\]+$/, '') + '.lrc'
  try {
    const text = readFileSync(lrc, 'utf8')
    return (text.match(/^\[\d{1,2}:\d{2}(?:[.:]\d{1,3})?\]\s*\S/gm) || []).length >= 3
  } catch {
    return false
  }
}

export function requestLyricsGeneration(req: GenerationRequest): GenerationOutcome {
  if (!lyricsQueueEnabled()) return 'disabled'
  const song = findLibrarySong(req)
  if (!song) return 'not-in-library'
  if (song.lyrics_synced || hasSyncedSidecar(song.path)) return 'has-lyrics'

  const tried = loadAttempts()[song.path]
  if (tried && Date.now() - tried < RETRY_AFTER_MS) return 'already-queued'

  if (!existsSync(QUEUE_DIR)) mkdirSync(QUEUE_DIR, { recursive: true })
  appendFileSync(QUEUE_FILE, song.path + '\n', 'utf8')
  loadAttempts()[song.path] = Date.now()
  saveAttempts()
  console.log(`[lyrics] queued for lrcsmith: ${song.path}`)
  return 'queued'
}
