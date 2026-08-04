/**
 * Lyrics helpers for the local library:
 * - parse embedded tags from music-metadata
 * - OpenSubsonic structured / plain responses
 * - LRCLIB fallback (server-side, no browser CORS)
 */
import type { ILyricsTag } from 'music-metadata'

export type StoredLyrics = {
  /** Plain text or LRC ([mm:ss.xx]line) */
  text: string
  synced: boolean
  source: 'embedded' | 'lrclib'
}

export type StructuredLine = { start?: number; value: string }

export type StructuredLyrics = {
  lang: string
  synced: boolean
  displayArtist?: string
  displayTitle?: string
  offset?: number
  line: StructuredLine[]
}

const LRCLIB_CLIENT = 'Cirrus-Server/1.0 (https://github.com/err-no-response/cirrus)'

/** Extract best lyrics from music-metadata common.lyrics tags. */
export function extractEmbeddedLyrics(
  tags: ILyricsTag[] | undefined,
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
      if (lrc.trim()) {
        return { text: lrc, synced: true, source: 'embedded' }
      }
    }
  }

  // Plain / unsynced
  for (const tag of tags) {
    const plain = (tag.text || '').trim()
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
    synced: Boolean(syncedHint || anyTimed),
    line: lines,
  }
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

/** Fetch lyrics from LRCLIB (get → search). Returns stored form or null. */
export async function fetchLrclibLyrics(
  title: string,
  artist: string,
  album: string,
  duration: number,
): Promise<StoredLyrics | null> {
  if (!title?.trim()) return null

  const tryGet = async (): Promise<LrcLibHit | null> => {
    const params = new URLSearchParams({
      track_name: title,
      artist_name: artist || ' ',
      album_name: album || ' ',
    })
    if (duration > 0) params.set('duration', String(Math.round(duration)))
    try {
      const res = await fetch(`https://lrclib.net/api/get?${params}`, {
        headers: { 'Lrclib-Client': LRCLIB_CLIENT },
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
      const res = await fetch(`https://lrclib.net/api/search?${params}`, {
        headers: { 'Lrclib-Client': LRCLIB_CLIENT },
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
  if (!hit) return null

  if (hit.instrumental) {
    return { text: '♪ Instrumental', synced: false, source: 'lrclib' }
  }
  if (hit.syncedLyrics?.trim()) {
    return { text: hit.syncedLyrics.trim(), synced: true, source: 'lrclib' }
  }
  if (hit.plainLyrics?.trim()) {
    return { text: hit.plainLyrics.trim(), synced: false, source: 'lrclib' }
  }
  return null
}
