import type { Album, Artist, SearchResult, Song } from '../api/types'

/** Collapse whitespace so "Sky Walker" compares equal to "skywalker". */
export function spaceless(s: string | null | undefined): string {
  return (s || '').toLowerCase().replace(/\s+/g, '')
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

/** Every query token must appear (spaceless) in some field — mirrors local searchRows. */
export function matchesSpacelessTokens(
  item: { name?: string; title?: string; artist?: string; album?: string },
  query: string,
): boolean {
  const tokens = query
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .map((t) => t.replace(/\s+/g, ''))
    .filter(Boolean)
  if (!tokens.length) return false
  const fields = fieldsOf(item).map(spaceless)
  return tokens.every((t) => fields.some((f) => f.includes(t)))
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
    artist: (result.artist ?? []).filter((a) => matchesSpacelessTokens(a, query)),
    album: (result.album ?? []).filter((a) => matchesSpacelessTokens(a, query)),
    song: (result.song ?? []).filter((s) => matchesSpacelessTokens(s, query)),
  }
}

export function searchResultEmpty(r: SearchResult): boolean {
  return !(r.song?.length || r.album?.length || r.artist?.length)
}
