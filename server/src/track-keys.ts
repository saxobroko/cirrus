export function normKey(s: string): string {
  return s.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim()
}

/** Title without "(Remastered)", "- Radio Edit", "[feat. X]" — for matching across services */
export function titleCore(s: string): string {
  return normKey(s)
    .replace(/\s*[([].*?[)\]]/g, '')
    .replace(/\s+-\s+.*$/, '')
    .trim()
}
