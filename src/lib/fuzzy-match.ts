/**
 * Typo-tolerant token matching for library search.
 * Keyboard-adjacent substitutions cost 0.5 so "gina"≈"him" without
 * accepting arbitrary 3-edit nonsense.
 */

const QWERTY_ROWS = ['qwertyuiop', 'asdfghjkl', 'zxcvbnm']

const NEIGHBORS: Record<string, Set<string>> = (() => {
  const map: Record<string, Set<string>> = {}
  const ensure = (c: string) => {
    if (!map[c]) map[c] = new Set()
    return map[c]!
  }
  for (const row of QWERTY_ROWS) {
    for (let i = 0; i < row.length; i++) {
      const c = row[i]!
      const set = ensure(c)
      if (i > 0) set.add(row[i - 1]!)
      if (i + 1 < row.length) set.add(row[i + 1]!)
    }
  }
  // Vertical neighbors (rough)
  for (let r = 0; r < QWERTY_ROWS.length - 1; r++) {
    const a = QWERTY_ROWS[r]!
    const b = QWERTY_ROWS[r + 1]!
    const n = Math.min(a.length, b.length)
    for (let i = 0; i < n; i++) {
      ensure(a[i]!).add(b[i]!)
      ensure(b[i]!).add(a[i]!)
      if (i + 1 < a.length) {
        ensure(a[i + 1]!).add(b[i]!)
        ensure(b[i]!).add(a[i + 1]!)
      }
    }
  }
  return map
})()

export function adjacent(a: string, b: string): boolean {
  if (a === b) return true
  return NEIGHBORS[a]?.has(b) ?? false
}

/** Lowercase, &→and, collapse spaces — same idea as search norm. */
export function fuzzyNorm(s: string | null | undefined): string {
  return (s || '')
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/\s+/g, ' ')
    .trim()
}

/** Alphabetic/numeric words from normalized text. */
export function fuzzyWords(s: string | null | undefined): string[] {
  const n = fuzzyNorm(s)
  if (!n) return []
  return n.split(/[^a-z0-9]+/).filter(Boolean)
}

export function editDistance(a: string, b: string): number {
  if (a === b) return 0
  const m = a.length
  const n = b.length
  if (!m) return n
  if (!n) return m
  // Bound early when lengths differ too much for our thresholds.
  if (Math.abs(m - n) > 3) return Math.abs(m - n)
  const prev = new Array<number>(n + 1)
  const cur = new Array<number>(n + 1)
  for (let j = 0; j <= n; j++) prev[j] = j
  for (let i = 1; i <= m; i++) {
    cur[0] = i
    const ca = a[i - 1]!
    for (let j = 1; j <= n; j++) {
      const cb = b[j - 1]!
      const cost = ca === cb ? 0 : 1
      cur[j] = Math.min(prev[j]! + 1, cur[j - 1]! + 1, prev[j - 1]! + cost)
    }
    for (let j = 0; j <= n; j++) prev[j] = cur[j]!
  }
  return prev[n]!
}

/** Edit distance with adjacent-key substitutions costing 0.5. */
export function typoDistance(a: string, b: string): number {
  if (a === b) return 0
  const m = a.length
  const n = b.length
  if (!m) return n
  if (!n) return m
  if (Math.abs(m - n) > 3) return Math.abs(m - n)
  const prev = new Array<number>(n + 1)
  const cur = new Array<number>(n + 1)
  for (let j = 0; j <= n; j++) prev[j] = j
  for (let i = 1; i <= m; i++) {
    cur[0] = i
    const ca = a[i - 1]!
    for (let j = 1; j <= n; j++) {
      const cb = b[j - 1]!
      let sub = 1
      if (ca === cb) sub = 0
      else if (adjacent(ca, cb)) sub = 0.5
      cur[j] = Math.min(prev[j]! + 1, cur[j - 1]! + 1, prev[j - 1]! + sub)
    }
    for (let j = 0; j <= n; j++) prev[j] = cur[j]!
  }
  return prev[n]!
}

/** Glue words — exact whole-word only ("and" must not fuzzy-match "hand"). */
const EXACT_ONLY = new Set([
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

export function isExactOnlyToken(token: string): boolean {
  const t = token.toLowerCase()
  return t.length <= 2 || EXACT_ONLY.has(t)
}

export function sharedPrefixLen(a: string, b: string): number {
  const n = Math.min(a.length, b.length)
  let i = 0
  while (i < n && a[i] === b[i]) i++
  return i
}

/** Lower is closer — used to rank Escapism above Escape for "escatosm". */
export function fuzzyScore(queryToken: string, word: string): number {
  const t = queryToken.toLowerCase()
  const w = word.toLowerCase()
  if (t === w) return 0
  return typoDistance(t, w) * 10 + editDistance(t, w) + Math.abs(t.length - w.length) * 0.5
}

/**
 * Whether a query token is a close enough typo of a library word.
 * Short tokens (≤2) and glue words stay exact-only.
 * Len ≤4: one edit (tin→ten), or first-letter slip (gina→him).
 * Longer: shared stem (escatosm→escapism) or keyboard first-letter slip.
 */
export function tokenFuzzyOk(queryToken: string, word: string): boolean {
  const t = queryToken.toLowerCase()
  const w = word.toLowerCase()
  if (!t || !w) return false
  if (t === w) return true
  if (t.length <= 2 || EXACT_ONLY.has(t)) return false
  if (Math.abs(t.length - w.length) > 2) return false
  const d = editDistance(t, w)
  if (d <= 1) {
    // Short tokens: substitution only (tin→ten). Deleting a letter would
    // make "tin" match "in" and hit most of the library.
    if (t.length <= 4) return t.length === w.length
    return true
  }
  const td = typoDistance(t, w)
  if (td > 2) return false
  // 3-letter tokens: stop at 1-sub (tin→ten). A looser first-letter path
  // made "tin" match hundreds of neighbors (fan/fab/…) and flooded search.
  if (t.length <= 3) return false
  // 4-letter: real first-letter slip only (gina→him), not same-first (toes→the).
  if (t.length === 4) {
    const a = t[0]!
    const b = w[0]!
    return a !== b && adjacent(a, b) && Math.abs(t.length - w.length) <= 1
  }
  if (sharedPrefixLen(t, w) >= 3) return true
  return adjacent(t[0]!, w[0]!)
}

/** Stricter gate for Did-you-mean chips. */
export function suggestionWorthy(queryToken: string, word: string): boolean {
  const t = queryToken.toLowerCase()
  const w = word.toLowerCase()
  if (!tokenFuzzyOk(t, w) || t === w) return false
  if (Math.abs(t.length - w.length) > 2) return false
  if (t.length >= 5 && sharedPrefixLen(t, w) < 3) return false
  return fuzzyScore(t, w) <= 25
}

/** Whole-word / prefix / typo match — avoids "gina" hitting inside "original". */
export function fieldFuzzyHasToken(field: string | null | undefined, token: string): boolean {
  const t = fuzzyNorm(token)
  if (!t) return false
  const f = fuzzyNorm(field)
  if (!f) return false
  // Punctuated tokens ("i'm", "me?") never equal a field word — match their
  // alphanumeric parts instead (also bridges ' vs ’).
  if (/[^a-z0-9]/.test(t)) {
    if (f.includes(t)) return true
    const parts = fuzzyWords(t)
    // Bare punctuation ("-") is ignorable; non-Latin words ("東京") are not
    if (!parts.length) return !/[\p{L}\p{N}]/u.test(t)
    return parts.every((p) => fieldFuzzyHasToken(f, p))
  }
  const words = fuzzyWords(f)
  // Short / glue tokens must be whole words — not letters inside "him"/"hand".
  if (t.length <= 2 || EXACT_ONLY.has(t)) return words.includes(t)
  if (words.includes(t)) return true
  // Prefix on a word ("lem" → "lemons"), not mid-word ("gina" ⊄ "original").
  if (t.length >= 3 && words.some((w) => w.startsWith(t))) return true
  if (words.some((w) => tokenFuzzyOk(t, w))) return true
  // Glued queries ("skywalker" vs "sky walker") for longer tokens only.
  if (t.length >= 5) {
    const spacelessF = f.replace(/\s+/g, '')
    const spacelessT = t.replace(/\s+/g, '')
    if (spacelessF.includes(spacelessT)) return true
  }
  return false
}

/** Every query token must hit some field (exact or fuzzy). */
export function fieldsFuzzyMatchTokens(
  fields: (string | null | undefined)[],
  tokens: string[],
): boolean {
  if (!tokens.length) return false
  return tokens.every((t) => fields.some((f) => fieldFuzzyHasToken(f, t)))
}
