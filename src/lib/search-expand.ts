import type { Album, Artist, SearchResult, Song } from '../api/types'
import {
  fieldFuzzyHasToken,
  fieldsFuzzyMatchTokens,
  fuzzyScore,
  fuzzyWords,
  isExactOnlyToken,
  tokenFuzzyOk,
} from './fuzzy-match'

/** Treat & as "and", then collapse whitespace so "Sky Walker" ≡ "skywalker". */
export function spaceless(s: string | null | undefined): string {
  return (s || '')
    .toLowerCase()
    .replace(/&/g, 'and')
    .replace(/\s+/g, '')
}

/**
 * Split a glued token into spaced candidates so FTS servers that index
 * "Sky Walker" as two words still match a query of "skywalker".
 * CamelCase gets one split; otherwise every cut with both sides ≥3 letters.
 */
export function splitCompoundToken(token: string): string[] {
  const raw = token.trim()
  if (raw.length < 7) return []
  const out: string[] = []
  const camel = raw.replace(/([a-z0-9])([A-Z])/g, '$1 $2')
  if (camel !== raw && /\s/.test(camel)) out.push(camel)

  // Only invent splits for plain alphabetic tokens (skip already-spaced / punctuated).
  // Min length 7 avoids splitting short names like "miguel" → "mig uel".
  if (!/^[a-zA-Z]{7,}$/.test(raw)) return unique(out)

  const t = raw.toLowerCase()
  for (let i = 3; i <= t.length - 3; i++) {
    out.push(`${t.slice(0, i)} ${t.slice(i)}`)
  }
  return unique(out)
}

/** Alternate queries that insert spaces into glued tokens (excludes the original). */
export function compoundQueryExpansions(query: string, limit = 6): string[] {
  const tokens = query.trim().split(/\s+/).filter(Boolean)
  if (!tokens.length) return []
  const expansions: string[] = []
  for (let i = 0; i < tokens.length; i++) {
    const splits = splitCompoundToken(tokens[i]!)
    for (const split of splits) {
      const next = [...tokens]
      next[i] = split
      expansions.push(next.join(' '))
      if (expansions.length >= limit) return unique(expansions)
    }
  }
  return unique(expansions)
}

function unique(xs: string[]): string[] {
  return [...new Set(xs)]
}

function fieldsOf(item: {
  name?: string
  title?: string
  artist?: string
  album?: string
}): (string | undefined)[] {
  return [item.name, item.title, item.artist, item.album]
}

/** Every query token must appear (exact/spaceless or fuzzy) — mirrors local searchRows. */
export function matchesSpacelessTokens(
  item: { name?: string; title?: string; artist?: string; album?: string },
  query: string,
): boolean {
  const tokens = normMatch(query).split(' ').filter(Boolean)
  if (!tokens.length) return false
  const fields = fieldsOf(item)
  const spacelessFields = fields.map(spaceless)
  const exact = tokens.every((t) => {
    const st = spaceless(t)
    return spacelessFields.some((f) => f.includes(st))
  })
  if (exact) return true
  return fieldsFuzzyMatchTokens(fields, tokens)
}

export type SearchEntityKind = 'artist' | 'album' | 'song' | 'playlist'

/** Lowercase, treat & as "and", collapse whitespace — mirrors server searchRows. */
const normMatch = (s: string | null | undefined) =>
  (s || '')
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/\s+/g, ' ')
    .trim()

/** True when any whitespace/punct-separated word starts with `q`. */
function wordPrefixMatch(main: string, q: string): boolean {
  return main.split(/[\s\-_/.,:;+]+/).some((w) => w.startsWith(q))
}

function fieldHasToken(field: string, token: string): boolean {
  return fieldFuzzyHasToken(field, token)
}

/**
 * Keep only real hits for a result type — strips Navidrome FTS false positives
 * like "Patchwork" for query "park", or "Le Jour J" for "Lem".
 *
 * Single token → must appear in the entity's own name/title (short tokens
 * require a word/title prefix so "lem" does not match random "le …" FTS noise).
 * Multi-token ("meteora linkin park") → all tokens across name+artist, and
 * the primary name/title must carry at least one token.
 */
export function entityMatchesQuery(
  kind: SearchEntityKind,
  item: { name?: string; title?: string; artist?: string; album?: string },
  query: string,
): boolean {
  const tokens = normMatch(query).split(' ').filter(Boolean)
  if (!tokens.length) return false
  const primary = kind === 'song' ? item.title : item.name
  if (!primary) return false
  const primaryNorm = normMatch(primary)

  if (tokens.length === 1) {
    const t = tokens[0]!
    // Short prefixes: require title or a word to start with the query.
    // Stops FTS "Lem" ≈ "Le" noise like "Le Jour J" while keeping "Lemons".
    if (t.length <= 3) {
      return (
        primaryNorm.startsWith(t) ||
        wordPrefixMatch(primaryNorm, t) ||
        spaceless(primaryNorm).startsWith(spaceless(t))
      )
    }
    return fieldHasToken(primary, t)
  }

  const contextParts =
    kind === 'album'
      ? [primary, item.artist]
      : kind === 'song'
        ? [primary, item.artist, item.album]
        : [primary]
  const allInContext = tokens.every((t) =>
    contextParts.some((part) => part != null && fieldHasToken(part, t)),
  )
  const primaryHolds = tokens.some((t) => fieldHasToken(primary, t))
  return allInContext && primaryHolds
}

function byId<T extends { id: string }>(items: T[] | undefined): Map<string, T> {
  const m = new Map<string, T>()
  for (const x of items ?? []) m.set(x.id, x)
  return m
}

export function mergeSearchResults(...parts: SearchResult[]): SearchResult {
  const artists = byId<Artist>([])
  const albums = byId<Album>([])
  const songs = byId<Song>([])
  for (const p of parts) {
    for (const a of p.artist ?? []) artists.set(a.id, a)
    for (const a of p.album ?? []) albums.set(a.id, a)
    for (const s of p.song ?? []) songs.set(s.id, s)
  }
  return {
    artist: [...artists.values()],
    album: [...albums.values()],
    song: [...songs.values()],
  }
}

export function filterSearchResults(result: SearchResult, query: string): SearchResult {
  return {
    artist: (result.artist ?? []).filter((a) => entityMatchesQuery('artist', a, query)),
    album: (result.album ?? []).filter((a) => entityMatchesQuery('album', a, query)),
    song: (result.song ?? []).filter((s) => entityMatchesQuery('song', s, query)),
  }
}

export function searchResultEmpty(r: SearchResult): boolean {
  return !(r.song?.length || r.album?.length || r.artist?.length)
}

export type SearchSection = 'song' | 'album' | 'artist' | 'playlist'

/** Default All-results order when match quality is tied. */
export const DEFAULT_SEARCH_SECTIONS: SearchSection[] = [
  'song',
  'album',
  'artist',
  'playlist',
]

/**
 * How closely a primary name matches the query (lower = better).
 * Optional secondary (artist) covers "meteora linkin park" / "numb linkin park".
 * Prefix beats mid-word: "Lem" → "Lemons" before something that merely contains "lem".
 */
export function matchRank(
  primary: string | null | undefined,
  query: string,
  secondary?: string | null,
): number {
  const main = normMatch(primary)
  const q = normMatch(query)
  if (!main || !q) return 99
  if (main === q) return 0
  const rest = normMatch(secondary)
  if (rest && (`${rest} ${main}` === q || `${main} ${rest}` === q)) return 1
  // Dual titles ("Angel Numbers / Ten Toes") — segment equals the query.
  const segments = main.split(/\s*\/\s*/).map((s) => s.trim()).filter(Boolean)
  if (segments.some((s) => s === q)) return 2
  // Title/name begins with the query ("Lemons" for "lem")
  if (main.startsWith(q)) {
    const restTitle = main.slice(q.length).trim()
    if (!restTitle || restTitle.startsWith('(') || restTitle.startsWith('[')) return 2
    return 3
  }
  // Typed past a full name ("lemons remix" while title is "Lemons") — not
  // q.startsWith(main) alone, which wrongly boosted "Le" for query "Lem".
  if (q.startsWith(`${main} `)) return 2
  // A word begins with the query ("The Lemons")
  if (wordPrefixMatch(main, q)) return 3
  const tokens = q.split(' ').filter(Boolean)
  if (tokens.every((t) => fieldHasToken(main, t))) return 4
  if (rest) {
    if (tokens.every((t) => fieldHasToken(main, t) || fieldHasToken(rest, t))) {
      return tokens.some((t) => fieldHasToken(main, t)) ? 5 : 7
    }
  }
  if (main.includes(q)) return 6
  // Typo-tolerant: below exact contains ranks; closer typos sort first.
  if (fieldsFuzzyMatchTokens([primary, secondary], tokens)) {
    const content = tokens.filter((t) => !isExactOnlyToken(t))
    let typo = 0
    for (const t of content) {
      let best = 40
      for (const w of fuzzyWords(`${primary || ''} ${secondary || ''}`)) {
        if (w === t) {
          best = 0
          break
        }
        if (!tokenFuzzyOk(t, w)) continue
        best = Math.min(best, fuzzyScore(t, w))
      }
      typo += best
    }
    // 8.0–8.9 band so Escapism (low typo) beats Escape (high/no match).
    return 8 + Math.min(0.9, typo / 50)
  }
  return 99
}

function bestRank<T>(items: T[] | undefined, rank: (item: T) => number): number {
  if (!items?.length) return 99
  let best = 99
  for (const item of items) {
    const r = rank(item)
    if (r < best) best = r
    if (best === 0) break
  }
  return best
}

export type SearchSectionResults = {
  song?: { title: string; artist?: string }[]
  album?: { name: string; artist?: string }[]
  artist?: { name: string }[]
  playlist?: { name: string }[]
}

/**
 * Order result sections by how likely the query targets that type:
 * "linkin park" → artists, "meteora" / "meteora linkin park" → albums,
 * "numb" / "numb linkin park" → songs. Ties keep the default song→album→artist order.
 */
export function orderedSearchSections(
  query: string,
  results: SearchSectionResults,
): SearchSection[] {
  const present = DEFAULT_SEARCH_SECTIONS.filter((s) => (results[s]?.length ?? 0) > 0)
  if (present.length <= 1) return present

  const scores: Record<SearchSection, number> = {
    song: bestRank(results.song, (s) => matchRank(s.title, query, s.artist)),
    album: bestRank(results.album, (a) => matchRank(a.name, query, a.artist)),
    artist: bestRank(results.artist, (a) => matchRank(a.name, query)),
    playlist: bestRank(results.playlist, (p) => matchRank(p.name, query)),
  }

  return [...present].sort((a, b) => {
    const da = scores[a]
    const db = scores[b]
    if (da !== db) return da - db
    return DEFAULT_SEARCH_SECTIONS.indexOf(a) - DEFAULT_SEARCH_SECTIONS.indexOf(b)
  })
}

/**
 * Stable re-sort: better match first, then higher popularity (play/album
 * count), then original index. Keeps "Lin" from burying Linkin Park under
 * dozens of equally weak prefix hits.
 */
export function sortSearchHitsByMatch<T>(
  items: T[],
  rank: (item: T) => number,
  popularity: (item: T) => number = () => 0,
): T[] {
  if (items.length <= 1) return items
  return items
    .map((item, i) => ({ item, r: rank(item), p: popularity(item), i }))
    .sort((a, b) => a.r - b.r || b.p - a.p || a.i - b.i)
    .map((x) => x.item)
}

/** How many hits to show per section on the All results tab. */
export const SEARCH_ALL_PREVIEW = 3
