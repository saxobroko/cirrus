/**
 * Lyrics helpers for the local library:
 * - parse embedded tags from music-metadata
 * - OpenSubsonic structured / plain responses
 * - LRCLIB fallback (self-hosted via CIRRUS_LRCLIB_URL, then public)
 */
import { readFile } from 'node:fs/promises'
import type { ILyricsTag } from 'music-metadata'
import { cleanLyricsText, type LyricsHints } from './lyrics-junk.js'

export type StoredLyrics = {
  /** Plain text or LRC ([mm:ss.xx]line) */
  text: string
  synced: boolean
  source: 'embedded' | 'sidecar' | 'lrclib'
}

export type StructuredLine = { start?: number; value: string }

export type StructuredLyrics = {
  lang: string
  /** OpenSubsonic songLyrics v2 layer role */
  kind?: 'main' | 'translation' | 'pronunciation'
  synced: boolean
  displayArtist?: string
  displayTitle?: string
  offset?: number
  line: StructuredLine[]
}

const LRCLIB_CLIENT = 'Cirrus-Server/1.0 (https://github.com/err-no-response/cirrus)'
const PUBLIC_LRCLIB_BASE = 'https://lrclib.net'

/** Normalize CIRRUS_LRCLIB_URL / user URL to origin (+ path), no trailing /api. */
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

function lrclibBases(): string[] {
  const custom = normalizeLrclibBase(process.env.CIRRUS_LRCLIB_URL)
  if (custom && custom !== PUBLIC_LRCLIB_BASE) {
    return [custom, PUBLIC_LRCLIB_BASE]
  }
  return [PUBLIC_LRCLIB_BASE]
}

/** Extract best lyrics from music-metadata common.lyrics tags. */
export function extractEmbeddedLyrics(
  tags: ILyricsTag[] | undefined,
  hints: LyricsHints = {},
): StoredLyrics | null {
  if (!tags?.length) return null

  // Prefer synchronised lyrics with timestamps
  for (const tag of tags) {
    const sync = tag.syncText?.filter((l) => l.text != null)
    if (sync?.length) {
      const lrc = sync
        .map((l) => {
          const ms = l.timestamp ?? 0
          const totalSec = ms / 1000
          const min = Math.floor(totalSec / 60)
          const sec = totalSec - min * 60
          const whole = Math.floor(sec)
          const frac = Math.round((sec - whole) * 100)
          const mm = String(min).padStart(2, '0')
          const ss = String(whole).padStart(2, '0')
          const ff = String(frac).padStart(2, '0')
          return `[${mm}:${ss}.${ff}]${l.text || ''}`
        })
        .join('\n')
      const cleaned = cleanLyricsText(lrc, hints)
      if (cleaned) {
        return { text: cleaned, synced: true, source: 'embedded' }
      }
    }
  }

  // Plain / unsynced
  for (const tag of tags) {
    const plain = cleanLyricsText(tag.text, hints)
    if (plain) {
      // Detect LRC-style plain text
      const looksLrc = /\[\d{1,2}:\d{2}/.test(plain)
      return {
        text: plain,
        synced: looksLrc,
        source: 'embedded',
      }
    }
  }

  return null
}

/** Read `song.lrc` next to the audio file (lrcsmith / other taggers). */
export async function readSidecarLyrics(
  audioPath: string,
  hints: LyricsHints = {},
): Promise<StoredLyrics | null> {
  const lrcPath = audioPath.replace(/\.[^./\\]+$/, '') + '.lrc'
  let raw: string
  try {
    raw = await readFile(lrcPath, 'utf8')
  } catch {
    return null
  }
  const text = cleanLyricsText(raw.replace(/^\uFEFF/, ''), hints)
  if (!text) return null
  return { text, synced: /\[\d{1,2}:\d{2}/.test(text), source: 'sidecar' }
}

/** Parse stored text into OpenSubsonic structured lines. start is ms. */
export function parseStoredToStructured(
  text: string,
  syncedHint: boolean,
): StructuredLyrics {
  const lines: StructuredLine[] = []
  let anyTimed = false

  for (const raw of text.split(/\r?\n/)) {
    const matches = [...raw.matchAll(/\[(\d{1,2}):(\d{2})(?:[.:](\d{1,3}))?\]/g)]
    const value = raw.replace(/\[\d{1,2}:\d{2}(?:[.:]\d{1,3})?\]/g, '').trim()
    if (!matches.length) {
      if (value || lines.length) lines.push({ value: value || ' ' })
      continue
    }
    for (const m of matches) {
      const min = Number(m[1])
      const sec = Number(m[2])
      let fracMs = 0
      if (m[3]) {
        fracMs =
          m[3].length === 3 ? Number(m[3]) : Number(m[3]) * (m[3].length === 1 ? 100 : 10)
      }
      const start = min * 60_000 + sec * 1000 + fracMs
      anyTimed = true
      lines.push({ start, value: value || ' ' })
    }
  }

  if (!lines.length && text.trim()) {
    for (const t of text.split(/\r?\n/)) {
      lines.push({ value: t || ' ' })
    }
  }

  return {
    lang: 'xxx',
    kind: 'main',
    synced: Boolean(syncedHint || anyTimed),
    line: anyTimed ? orderByStart(lines) : lines,
  }
}

/** Stable time order; untimed lines stay with the line before them. */
function orderByStart(lines: StructuredLine[]): StructuredLine[] {
  let key = -Infinity
  return lines
    .map((line, i) => {
      if (line.start != null) key = line.start
      return { line, key, i }
    })
    .sort((a, b) => (a.key === b.key ? a.i - b.i : a.key - b.key))
    .map((x) => x.line)
}

/**
 * Parse stored LRC/plain into one or more structured tracks.
 * Same-timestamp consecutive lines (or "a||b") become a translation layer.
 */
export function parseStoredToStructuredList(
  text: string,
  syncedHint: boolean,
): StructuredLyrics[] {
  const base = parseStoredToStructured(text, syncedHint)
  const main: StructuredLine[] = []
  const translation: StructuredLine[] = []

  const lines = base.line
  for (let i = 0; i < lines.length; i++) {
    const cur = lines[i]
    const raw = cur.value || ''
    if (raw.includes('||')) {
      const idx = raw.indexOf('||')
      const a = raw.slice(0, idx).trim()
      const b = raw.slice(idx + 2).trim()
      if (a && b) {
        main.push({ ...cur, value: a })
        translation.push({ start: cur.start, value: b })
        continue
      }
    }
    const next = lines[i + 1]
    if (
      next &&
      cur.start != null &&
      next.start != null &&
      cur.start === next.start &&
      cur.value.trim() &&
      next.value.trim() &&
      cur.value.trim() !== next.value.trim() &&
      !next.value.includes('||')
    ) {
      main.push(cur)
      translation.push({ start: next.start, value: next.value })
      i += 1
      continue
    }
    main.push(cur)
  }

  if (!translation.length) {
    return [{ ...base, line: main }]
  }

  return [
    { ...base, kind: 'main', line: main },
    {
      ...base,
      lang: 'xxx',
      kind: 'translation',
      line: translation,
    },
  ]
}

/** Flatten stored / LRC text to plain for classic getLyrics. */
export function toPlainLyrics(text: string): string {
  return text
    .split(/\r?\n/)
    .map((raw) => raw.replace(/\[\d{1,2}:\d{2}(?:[.:]\d{1,3})?\]/g, '').trimEnd())
    .join('\n')
    .trim()
}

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

function sim(a: string, b: string): number {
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
  for (const [k, v] of g1) intersection += Math.min(v, g2.get(k) || 0)
  return (2 * intersection) / (s1.length + s2.length - 2 || 1)
}

function scoreHit(
  hit: LrcLibHit,
  title: string,
  artist: string,
  duration: number,
): number {
  const t = sim(hit.trackName || '', title)
  const a = artist ? sim(hit.artistName || '', artist) : 0.4
  let d = 0.5
  if (duration > 0 && hit.duration > 0) {
    const diff = Math.abs(hit.duration - duration)
    if (diff <= 2) d = 1
    else if (diff <= 5) d = 0.85
    else if (diff <= 12) d = 0.6
    else if (diff <= 30) d = 0.3
    else d = 0.05
  }
  const hasText = hit.syncedLyrics || hit.plainLyrics ? 0.1 : -0.5
  return t * 0.5 + a * 0.3 + d * 0.2 + hasText
}

/** Fetch lyrics from LRCLIB (self-hosted first, then public; get → search). */
export async function fetchLrclibLyrics(
  title: string,
  artist: string,
  album: string,
  duration: number,
): Promise<StoredLyrics | null> {
  if (!title?.trim()) return null

  for (const base of lrclibBases()) {
    const hit = await fetchLrclibFromBase(base, title, artist, album, duration)
    if (!hit) continue
    if (hit.instrumental) {
      return { text: '♪ Instrumental', synced: false, source: 'lrclib' }
    }
    const hints = { title, artist }
    const synced = cleanLyricsText(hit.syncedLyrics, hints)
    if (synced) return { text: synced, synced: true, source: 'lrclib' }
    const plain = cleanLyricsText(hit.plainLyrics, hints)
    if (plain) return { text: plain, synced: false, source: 'lrclib' }
  }
  return null
}

/** Keep Subsonic getLyrics* under the client's overall lyrics budget (~10–15s). */
const LRCLIB_FETCH_MS = 3_500

async function fetchLrclibFromBase(
  base: string,
  title: string,
  artist: string,
  album: string,
  duration: number,
): Promise<LrcLibHit | null> {
  const root = base.replace(/\/+$/, '')

  const tryGet = async (): Promise<LrcLibHit | null> => {
    const params = new URLSearchParams({
      track_name: title,
      artist_name: artist || ' ',
      album_name: album || ' ',
    })
    if (duration > 0) params.set('duration', String(Math.round(duration)))
    try {
      const res = await fetch(`${root}/api/get?${params}`, {
        headers: { 'Lrclib-Client': LRCLIB_CLIENT },
        signal: AbortSignal.timeout(LRCLIB_FETCH_MS),
      })
      if (res.status === 404 || !res.ok) return null
      return (await res.json()) as LrcLibHit
    } catch {
      return null
    }
  }

  const trySearch = async (): Promise<LrcLibHit | null> => {
    const params = new URLSearchParams()
    if (title) params.set('track_name', title)
    if (artist) params.set('artist_name', artist)
    if (album) params.set('album_name', album)
    if (!title) {
      const q = [artist, title].filter(Boolean).join(' ')
      if (!q) return null
      params.set('q', q)
    }
    try {
      const res = await fetch(`${root}/api/search?${params}`, {
        headers: { 'Lrclib-Client': LRCLIB_CLIENT },
        signal: AbortSignal.timeout(LRCLIB_FETCH_MS),
      })
      if (!res.ok) return null
      const hits = (await res.json()) as LrcLibHit[]
      if (!Array.isArray(hits) || !hits.length) return null
      let best: LrcLibHit | null = null
      let bestScore = 0.45
      for (const hit of hits) {
        const s = scoreHit(hit, title, artist, duration)
        if (s > bestScore) {
          bestScore = s
          best = hit
        }
      }
      return best
    } catch {
      return null
    }
  }

  let hit = await tryGet()
  if (!hit || (!hit.syncedLyrics && !hit.plainLyrics)) {
    hit = await trySearch()
  }
  return hit
}
