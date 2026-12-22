/**
 * In-memory search index + dictionary for library search.
 * Rows hold only the searchable columns; callers hydrate final hits from SQLite.
 */
import { getLibraryDb, metaGet } from './db.js'
import {
  editDistance,
  fuzzyNorm,
  fuzzyScore,
  fuzzyWords,
  isExactOnlyToken,
  sharedPrefixLen,
  suggestionWorthy,
  tokenFuzzyOk,
} from './fuzzy-match.js'

export type SearchTable = 'artists' | 'albums' | 'songs'
export type IndexRow = { id: string } & Record<string, string | null>

const TABLE_COLUMNS: Record<SearchTable, string[]> = {
  artists: ['name'],
  albums: ['name', 'artist_name'],
  songs: ['title', 'artist_name', 'album_name'],
}

interface TableIndex {
  rows: IndexRow[]
  /** Per row: lowercase, & → and, spaces removed, columns joined by \u0001 (the old SQL LIKE haystack) */
  hay: string[]
  /** Whole word → ascending row indices */
  postings: Map<string, number[]>
  /** Sorted posting keys for prefix lookups */
  sortedWords: string[]
}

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

const MEMO_CAP = 500

let cachedAt: string | null = null
let buckets: WordBuckets | null = null
let dictionary: Set<string> | null = null
let tables: Record<SearchTable, TableIndex> | null = null
const expandMemo = new Map<string, string[]>()
const fuzzyWordMemo = new Map<string, string[]>()
const suggestMemo = new Map<string, string[]>()

function memo<T>(map: Map<string, T>, key: string, make: () => T): T {
  const hit = map.get(key)
  if (hit !== undefined) return hit
  const value = make()
  if (map.size >= MEMO_CAP) map.delete(map.keys().next().value!)
  map.set(key, value)
  return value
}

function haystack(s: string | null): string {
  return (s || '').toLowerCase().replace(/&/g, 'and').replace(/\s+/g, '')
}

function buildTable(table: SearchTable): TableIndex {
  const cols = TABLE_COLUMNS[table]
  const rows = getLibraryDb()
    .prepare(`SELECT id, ${cols.join(', ')} FROM ${table}`)
    .all() as IndexRow[]
  const hay = new Array<string>(rows.length)
  const postings = new Map<string, number[]>()
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]!
    hay[i] = cols.map((c) => haystack(row[c] ?? null)).join('\u0001')
    for (const c of cols) {
      for (const w of fuzzyWords(row[c])) {
        const list = postings.get(w)
        if (!list) postings.set(w, [i])
        else if (list[list.length - 1] !== i) list.push(i)
      }
    }
  }
  return { rows, hay, postings, sortedWords: [...postings.keys()].sort() }
}

function rebuild() {
  tables = {
    artists: buildTable('artists'),
    albums: buildTable('albums'),
    songs: buildTable('songs'),
  }
  const map: WordBuckets = new Map()
  const dict = new Set<string>()
  for (const t of Object.values(tables)) {
    for (const w of t.postings.keys()) {
      if (w.length < 3 || dict.has(w)) continue
      dict.add(w)
      const list = map.get(w.length)
      if (list) list.push(w)
      else map.set(w.length, [w])
    }
  }
  buckets = map
  dictionary = dict
  expandMemo.clear()
  fuzzyWordMemo.clear()
  suggestMemo.clear()
  cachedAt = metaGet('last_scan_at') || 'none'
}

function ensureIndex() {
  const stamp = metaGet('last_scan_at') || 'none'
  if (!buckets || !tables || cachedAt !== stamp) rebuild()
}

/** Current index generation — changes after every completed scan. */
export function searchIndexStamp(): string {
  ensureIndex()
  return cachedAt!
}

/** Build the index off the request path (startup / after a scan). */
export function warmWordIndex() {
  try {
    ensureIndex()
  } catch (err) {
    console.warn('[cirrus-library] search index warm failed', err)
  }
}

/** Clear cache (tests / after forced rebuild). */
export function invalidateWordIndex() {
  buckets = null
  dictionary = null
  tables = null
  cachedAt = null
}

/**
 * Rows where every token group has a synonym in some column — same rule as the
 * old SQL LIKE scan. Primary-column exact / prefix matches come first, the rest
 * keep library order, capped at `limit`.
 */
export function substringCandidates(
  table: SearchTable,
  query: string,
  tokenGroups: string[][],
  limit: number,
): IndexRow[] {
  ensureIndex()
  const idx = tables![table]
  const primary = TABLE_COLUMNS[table][0]!
  const q = query.trim().toLowerCase()
  const groups = tokenGroups.map((syns) => [...new Set(syns.map(haystack).filter(Boolean))])
  if (!groups.length || groups.some((g) => !g.length)) return []
  // Fewest / longest synonyms first so most rows fail on the cheapest check.
  const minLen = (g: string[]) => Math.min(...g.map((s) => s.length))
  groups.sort((a, b) => a.length - b.length || minLen(b) - minLen(a))

  const exact: IndexRow[] = []
  const prefix: IndexRow[] = []
  const rest: IndexRow[] = []
  const { hay, rows } = idx
  for (let i = 0; i < rows.length; i++) {
    const h = hay[i]!
    let all = true
    for (const syns of groups) {
      let any = false
      for (const s of syns) {
        if (h.includes(s)) {
          any = true
          break
        }
      }
      if (!any) {
        all = false
        break
      }
    }
    if (!all) continue
    const row = rows[i]!
    const p = (row[primary] || '').toLowerCase()
    if (p === q) exact.push(row)
    else if (p.startsWith(q)) prefix.push(row)
    else if (rest.length < limit) rest.push(row)
  }
  return [...exact, ...prefix, ...rest].slice(0, limit)
}

/**
 * Mild typo synonyms for SQL. Always includes the original token.
 * Longer tokens also allow 2-edit stem matches (escatosm→escapism).
 */
export function expandSearchToken(token: string, limit = 8): string[] {
  const t = token.toLowerCase().trim()
  if (!t) return []
  if (t.length <= 2 || NO_EXPAND.has(t)) return [t]

  ensureIndex()
  return memo(expandMemo, `${t}|${limit}`, () => {
    const out: string[] = [t]
    const seen = new Set([t])
    const map = buckets!
    const minLen = Math.max(3, t.length - 2)
    const maxLen = t.length + 2
    // Short tokens have many 1-edit neighbors; keep enough that "ten" isn't
    // crowded out of "tin" by fin/gin/tim/…
    const cap = t.length <= 4 ? Math.max(limit, 24) : limit
    type Hit = { w: string; score: number }
    const hits: Hit[] = []
    for (let len = minLen; len <= maxLen; len++) {
      const list = map.get(len)
      if (!list) continue
      for (const w of list) {
        if (seen.has(w)) continue
        const ed = editDistance(t, w)
        // 1-edit always; 2-edit only with a shared stem so Escape≠escatosm.
        if (ed > 2) continue
        if (ed === 2 && (t.length < 6 || sharedPrefixLen(t, w) < 3)) continue
        if (!tokenFuzzyOk(t, w)) continue
        hits.push({ w, score: fuzzyScore(t, w) })
      }
    }
    hits.sort((a, b) => a.score - b.score || a.w.localeCompare(b.w))
    for (const h of hits) {
      if (out.length >= cap) break
      if (seen.has(h.w)) continue
      seen.add(h.w)
      out.push(h.w)
    }
    return out
  })
}

function wordExistsExact(token: string): boolean {
  ensureIndex()
  return dictionary!.has(token.toLowerCase())
}

/** Closest dictionary word for a typo token, or null. */
export function bestFuzzyWord(token: string): string | null {
  const t = token.toLowerCase().trim()
  if (!t || isExactOnlyToken(t)) return null
  ensureIndex()
  if (wordExistsExact(t)) return t

  const map = buckets!
  const minLen = Math.max(3, t.length - 2)
  const maxLen = t.length + 2
  let best: string | null = null
  let bestScore = Infinity
  for (let len = minLen; len <= maxLen; len++) {
    const list = map.get(len)
    if (!list) continue
    for (const w of list) {
      if (!suggestionWorthy(t, w)) continue
      const score = fuzzyScore(t, w)
      if (score < bestScore) {
        bestScore = score
        best = w
      }
    }
  }
  return best && best !== t ? best : null
}

/**
 * Spellcheck-style query rewrites from the library dictionary
 * ("escatism" → "escapism").
 */
export function suggestCorrections(query: string, limit = 3): string[] {
  const tokens = fuzzyNorm(query).split(' ').filter(Boolean)
  if (!tokens.length) return []
  ensureIndex()
  return memo(suggestMemo, `${limit}|${tokens.join(' ')}`, () =>
    computeSuggestions(query, tokens, limit),
  ).slice()
}

function computeSuggestions(query: string, tokens: string[], limit: number): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  const push = (s: string) => {
    const key = s.toLowerCase()
    if (!s.trim() || key === fuzzyNorm(query) || seen.has(key)) return
    seen.add(key)
    out.push(s)
  }

  // Prefer phrase-aware rewrites: "tin toes" → "ten toes" because a title
  // contains ten+toes, even though "tin" is itself a dictionary word.
  const phrase = phraseAwareCorrection(tokens)
  if (phrase) push(phrase)

  const corrected: string[] = []
  let changed = false
  for (const t of tokens) {
    if (isExactOnlyToken(t)) {
      corrected.push(t)
      continue
    }
    const best = bestFuzzyWord(t)
    if (best && best !== t) {
      corrected.push(best)
      changed = true
    } else {
      corrected.push(t)
    }
  }
  if (changed) push(corrected.join(' '))

  // Extra stem / 1-edit alternatives for longer content tokens.
  const content = [...tokens]
    .filter((t) => !isExactOnlyToken(t) && t.length >= 5)
    .sort((a, b) => b.length - a.length)
  for (const focus of content.slice(0, 1)) {
    const alts = nearEdits(focus)
      .filter((w) => suggestionWorthy(focus, w))
      .map((w) => ({ w, score: fuzzyScore(focus, w) }))
      .sort((a, b) => a.score - b.score || a.w.localeCompare(b.w))
    for (const a of alts.slice(0, 3)) {
      push(tokens.map((t) => (t === focus ? a.w : t)).join(' '))
      if (out.length >= limit) break
    }
  }

  return out.slice(0, limit)
}

/** Same-length (or ±1) dictionary words within edit distance 1. */
function nearEdits(token: string): string[] {
  const t = token.toLowerCase().trim()
  if (!t || t.length < 3) return []
  ensureIndex()
  const map = buckets!
  const out: string[] = []
  for (let len = Math.max(3, t.length - 1); len <= t.length + 1; len++) {
    for (const w of map.get(len) ?? []) {
      if (w === t) continue
      if (editDistance(t, w) === 1) out.push(w)
    }
  }
  return out
}

function intersectSorted(a: number[], b: number[]): number[] {
  const out: number[] = []
  let i = 0
  let j = 0
  while (i < a.length && j < b.length) {
    if (a[i]! === b[j]!) {
      out.push(a[i]!)
      i++
      j++
    } else if (a[i]! < b[j]!) i++
    else j++
  }
  return out
}

/**
 * If swapping one token for a 1-edit neighbor makes every token appear as a
 * whole word in some song title, use that rewrite ("tin toes" → "ten toes").
 */
function phraseAwareCorrection(tokens: string[]): string | null {
  if (tokens.length < 2) return null
  ensureIndex()
  const songs = tables!.songs
  if (!songs.rows.length) return null

  const contentIdx = tokens
    .map((t, i) => ({ t, i }))
    .filter(({ t }) => !isExactOnlyToken(t))
  if (!contentIdx.length) return null

  for (const { t, i } of contentIdx) {
    const others = tokens.filter((_, j) => j !== i).map((x) => x.toLowerCase())
    const alts = nearEdits(t).filter(
      (w) => w.length === t.length && suggestionWorthy(t, w),
    )
    if (!alts.length) continue

    // Songs holding every other token somewhere; titles are checked below.
    let candidates: number[] | null = null
    for (const o of others) {
      const list = songs.postings.get(o) ?? []
      candidates = candidates ? intersectSorted(candidates, list) : list
      if (!candidates.length) break
    }
    for (const r of candidates ?? []) {
      const words = new Set(fuzzyWords(songs.rows[r]!.title))
      if (!others.every((o) => words.has(o))) continue
      for (const alt of alts) {
        if (!words.has(alt)) continue
        const next = [...tokens]
        next[i] = alt
        const joined = next.join(' ')
        if (joined.toLowerCase() !== tokens.join(' ').toLowerCase()) return joined
      }
    }
  }
  return null
}

/** Dictionary words `tokenFuzzyOk` accepts for a content token. */
function fuzzyWordsFor(t: string): string[] {
  return memo(fuzzyWordMemo, t, () => {
    const out: string[] = []
    for (let len = Math.max(3, t.length - 2); len <= t.length + 2; len++) {
      for (const w of buckets!.get(len) ?? []) {
        if (w !== t && tokenFuzzyOk(t, w)) out.push(w)
      }
    }
    return out
  })
}

/** Rows where `fieldFuzzyHasToken` would hold for this token in some column. */
function markTokenRows(idx: TableIndex, token: string, marks: Uint8Array) {
  const t = fuzzyNorm(token)
  if (/[^a-z0-9]/.test(t)) {
    // Mirrors fieldFuzzyHasToken: literal hit, or every alphanumeric part matches
    const parts = fuzzyWords(t)
    if (!parts.length) {
      if (!/[\p{L}\p{N}]/u.test(t)) marks.fill(1)
      else markSubstring(idx, t, marks)
      return
    }
    let all: Uint8Array | null = null
    for (const p of parts) {
      const m = new Uint8Array(marks.length)
      markTokenRows(idx, p, m)
      if (all) for (let r = 0; r < m.length; r++) all[r] = all[r]! & m[r]!
      else all = m
    }
    for (let r = 0; r < marks.length; r++) if (all![r]) marks[r] = 1
    markSubstring(idx, t, marks)
    return
  }
  const mark = (w: string) => {
    for (const r of idx.postings.get(w) ?? []) marks[r] = 1
  }
  mark(t)
  if (isExactOnlyToken(t)) return
  const words = idx.sortedWords
  let lo = 0
  let hi = words.length
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (words[mid]! < t) lo = mid + 1
    else hi = mid
  }
  for (let k = lo; k < words.length && words[k]!.startsWith(t); k++) mark(words[k]!)
  for (const w of fuzzyWordsFor(t)) mark(w)
  // Glued queries ("skywalker" vs "sky walker") for longer tokens only.
  if (t.length >= 5) markSubstring(idx, t, marks)
}

function markSubstring(idx: TableIndex, t: string, marks: Uint8Array) {
  const glued = haystack(t)
  for (let r = 0; r < idx.hay.length; r++) {
    if (!marks[r] && idx.hay[r]!.includes(glued)) marks[r] = 1
  }
}

/**
 * Keyboard-aware fuzzy token match over every row.
 * Used when exact/SQL-synonym search is weak (e.g. "gina and i" → "Him & I").
 */
export function scanFuzzyRows(table: SearchTable, tokens: string[]): IndexRow[] {
  ensureIndex()
  const idx = tables![table]
  if (!idx.rows.length || !tokens.length) return []
  let hits: Uint8Array | null = null
  for (const t of tokens) {
    const marks = new Uint8Array(idx.rows.length)
    markTokenRows(idx, t, marks)
    if (hits) for (let r = 0; r < marks.length; r++) hits[r] = hits[r]! & marks[r]!
    else hits = marks
  }
  const out: IndexRow[] = []
  for (let r = 0; r < hits!.length; r++) if (hits![r]) out.push(idx.rows[r]!)
  return out
}
