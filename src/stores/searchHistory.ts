import { create } from 'zustand'
import { persist } from 'zustand/middleware'
import { normalizeKey, normalizeLoose } from '../lib/text-normalize'

const MAX = 16

interface SearchHistoryState {
  recent: string[]
  push: (q: string) => void
  remove: (q: string) => void
  clear: () => void
}

function isNearDuplicate(a: string, b: string): boolean {
  if (normalizeKey(a) === normalizeKey(b)) return true
  const la = normalizeLoose(a)
  const lb = normalizeLoose(b)
  if (!la || !lb) return false
  if (la === lb) return true
  // Collapse typing prefixes ("thru ur p" ⊂ "thru ur phone")
  return la.startsWith(lb) || lb.startsWith(la)
}

/** Prefer the longer / cleaner spelling when collapsing prefixes. */
function preferTerm(a: string, b: string): string {
  const ta = a.trim()
  const tb = b.trim()
  if (tb.length !== ta.length) return tb.length > ta.length ? tb : ta
  // Prefer mixed case over all-lower
  const aLower = ta === ta.toLowerCase()
  const bLower = tb === tb.toLowerCase()
  if (aLower !== bLower) return bLower ? ta : tb
  return tb
}

export const useSearchHistoryStore = create<SearchHistoryState>()(
  persist(
    (set, get) => ({
      recent: [],
      push: (q) => {
        const t = q.trim()
        // Ignore single-char / in-progress crumbs from accidental commits
        if (!t || t.length < 2) return
        const prev = get().recent
        const hit = prev.find((x) => isNearDuplicate(x, t))
        const kept = hit ? preferTerm(hit, t) : t
        const rest = prev.filter((x) => !isNearDuplicate(x, t))
        set({ recent: [kept, ...rest].slice(0, MAX) })
      },
      remove: (q) => {
        const key = normalizeKey(q)
        set({
          recent: get().recent.filter((x) => normalizeKey(x) !== key),
        })
      },
      clear: () => set({ recent: [] }),
    }),
    {
      name: 'cirrus-search-history',
      // One-time clean of legacy dupes on rehydrate
      merge: (persisted, current) => {
        const p = persisted as { recent?: string[] } | undefined
        const raw = Array.isArray(p?.recent) ? p!.recent! : current.recent
        const cleaned: string[] = []
        for (const item of raw) {
          if (typeof item !== 'string' || !item.trim() || item.trim().length < 2) continue
          const t = item.trim()
          const idx = cleaned.findIndex((c) => isNearDuplicate(c, t))
          if (idx >= 0) {
            cleaned[idx] = preferTerm(cleaned[idx]!, t)
            continue
          }
          cleaned.push(t)
        }
        return { ...current, recent: cleaned.slice(0, MAX) }
      },
    },
  ),
)
