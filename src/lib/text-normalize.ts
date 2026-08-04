/**
 * Normalise free-text for dedupe / fuzzy match (search history, library health).
 */

export function collapseWhitespace(s: string): string {
  return s.replace(/\s+/g, ' ').trim()
}

/** NFKC + collapse spaces + lowercase — equality key, not display */
export function normalizeKey(s: string): string {
  try {
    return collapseWhitespace(s).normalize('NFKC').toLowerCase()
  } catch {
    return collapseWhitespace(s).toLowerCase()
  }
}

/** Strip combining marks (café → cafe) for near-duplicate matching */
export function stripDiacritics(s: string): string {
  try {
    return s.normalize('NFD').replace(/\p{M}/gu, '')
  } catch {
    return s
  }
}

export function normalizeLoose(s: string): string {
  return stripDiacritics(normalizeKey(s)).replace(/[^\p{L}\p{N}\s]/gu, '')
}
