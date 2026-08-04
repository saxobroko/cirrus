import type { ReactNode } from 'react'
import { normalizeKey } from './text-normalize'

/**
 * Highlight case-insensitive substring matches of `query` inside `text`.
 * Returns plain text when query is empty or not found.
 */
export function highlightMatch(text: string, query: string): ReactNode {
  const raw = text ?? ''
  const q = query.trim()
  if (!q || !raw) return raw

  const lower = raw.toLowerCase()
  const needle = q.toLowerCase()
  const parts: ReactNode[] = []
  let start = 0
  let idx = lower.indexOf(needle, start)
  let key = 0

  if (idx < 0) {
    // Fallback: try normalised match for display only when exact fails
    if (!normalizeKey(raw).includes(normalizeKey(q))) return raw
    return raw
  }

  while (idx >= 0) {
    if (idx > start) parts.push(raw.slice(start, idx))
    parts.push(
      <mark key={`h-${key++}`} className="hl-match">
        {raw.slice(idx, idx + needle.length)}
      </mark>,
    )
    start = idx + needle.length
    idx = lower.indexOf(needle, start)
  }
  if (start < raw.length) parts.push(raw.slice(start))
  return parts.length === 1 ? parts[0] : <>{parts}</>
}
