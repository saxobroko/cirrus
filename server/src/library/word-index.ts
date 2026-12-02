/**
 * Lazy dictionary + row cache for fuzzy library search.
 */
import { getLibraryDb, metaGet, type AlbumRow, type ArtistRow, type SongRow } from './db.js'
import {
  editDistance,
  fieldFuzzyHasToken,
  fuzzyWords,
  isExactOnlyToken,
  tokenFuzzyOk,
  typoDistance,
} from './fuzzy-match.js'

type WordBuckets = Map<number, string[]>

/** Common glue words — keep exact; fuzzy synonyms here drown real titles. */
const NO_EXPAND = new Set([
  'and',
  'the',
  'for',
  'with',
  'from',
  'feat',
  'featuring',
  'vol',
  'mix',
  'remix',
])

let cachedAt: string | null = null
let buckets: WordBuckets | null = null
let songCache: SongRow[] | null = null
let albumCache: AlbumRow[] | null = null
let artistCache: ArtistRow[] | null = null

function addWord(map: WordBuckets, seen: Set<string>, raw: string) {
  const w = raw.toLowerCase()
  if (w.length < 3) return
  if (seen.has(w)) return
  seen.add(w)
  const list = map.get(w.length)
  if (list) list.push(w)
  else map.set(w.length, [w])
}

function ingest(map: WordBuckets, seen: Set<string>, text: string | null) {
  for (const w of fuzzyWords(text)) addWord(map, seen, w)
}

function rebuild() {
  const d = getLibraryDb()
  const map: WordBuckets = new Map()
  const seen = new Set<string>()

  songCache = d.prepare(`SELECT * FROM songs`).all() as SongRow[]
  for (const s of songCache) {
    ingest(map, seen, s.title)
    ingest(map, seen, s.artist_name)
    ingest(map, seen, s.album_name)
  }

  albumCache = d.prepare(`SELECT * FROM albums`).all() as AlbumRow[]
  for (const a of albumCache) {
    ingest(map, seen, a.name)
    ingest(map, seen, a.artist_name)
  }

  artistCache = d.prepare(`SELECT * FROM artists`).all() as ArtistRow[]
  for (const a of artistCache) ingest(map, seen, a.name)

  buckets = map
  cachedAt = metaGet('last_scan_at') || 'none'
}

function ensureIndex() {
  const stamp = metaGet('last_scan_at') || 'none'
  if (!buckets || !songCache || cachedAt !== stamp) rebuild()
}

/** Clear cache (tests / after forced rebuild). */
export function invalidateWordIndex() {
  buckets = null
  songCache = null
  albumCache = null
  artistCache = null
  cachedAt = null
}

/**
 * Mild typo synonyms (mostly 1-edit). Always includes the original token.
 * Caps extras so SQL stays small — deep typos use scanFuzzyRows instead.
 */
export function expandSearchToken(token: string, limit = 8): string[] {
  const t = token.toLowerCase().trim()
  if (!t) return []
  if (t.length <= 2 || NO_EXPAND.has(t)) return [t]

  ensureIndex()
  const out: string[] = [t]
  const seen = new Set([t])
  const map = buckets!
  const minLen = Math.max(3, t.length - 1)
  const maxLen = t.length + 1
  type Hit = { w: string; score: number }
  const hits: Hit[] = []
  for (let len = minLen; len <= maxLen; len++) {
    const list = map.get(len)
    if (!list) continue
    for (const w of list) {
      if (seen.has(w)) continue
      // Only mild typos in SQL expansion — keeps synonym lists small/precise.
      const ed = editDistance(t, w)
      if (ed > 1) continue
      if (!tokenFuzzyOk(t, w)) continue
      const score = typoDistance(t, w) * 10 + ed
      hits.push({ w, score })
    }
  }
  hits.sort((a, b) => a.score - b.score || a.w.localeCompare(b.w))
  for (const h of hits) {
    if (out.length >= limit) break
    if (seen.has(h.w)) continue
    seen.add(h.w)
    out.push(h.w)
  }
  return out
}

/**
 * Scan cached rows with keyboard-aware fuzzy token matching.
 * Used when exact/SQL-synonym search is weak (e.g. "gina and i" → "Him & I").
 */
export function scanFuzzyRows<T extends { id: string }>(
  table: 'artists' | 'albums' | 'songs',
  tokens: string[],
  fields: (row: T) => (string | null)[],
  limit: number,
): T[] {
  ensureIndex()
  const cache: { id: string }[] | null =
    table === 'songs' ? songCache : table === 'albums' ? albumCache : artistCache
  if (!cache?.length || !tokens.length) return []

  const gateTokens = tokens.filter((t) => isExactOnlyToken(t))
  const fuzzyTokens = tokens.filter((t) => !isExactOnlyToken(t))

  const hits: T[] = []
  for (const row of cache) {
    const typed = row as T
    const fieldVals = fields(typed)
    // Cheap gate: short/glue tokens must already be whole words somewhere.
    if (gateTokens.length) {
      const words = new Set(fieldVals.flatMap((f) => fuzzyWords(f)))
      if (!gateTokens.every((t) => words.has(t.toLowerCase()))) continue
    }
    if (!fuzzyTokens.every((t) => fieldVals.some((f) => fieldFuzzyHasToken(f, t)))) {
      continue
    }
    // Re-check gates via field helper when there were no fuzzy tokens.
    if (!fuzzyTokens.length) {
      if (!gateTokens.every((t) => fieldVals.some((f) => fieldFuzzyHasToken(f, t)))) continue
    }
    hits.push(typed)
  }
  void limit
  return hits
}
