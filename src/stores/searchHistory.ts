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
  return la === lb
}

export const useSearchHistoryStore = create<SearchHistoryState>()(
  persist(
    (set, get) => ({
      recent: [],
      push: (q) => {
        const t = q.trim()
        if (!t || t.length < 1) return
        // Drop exact + near-duplicates (typos that normalise the same, case/spacing)
        const rest = get().recent.filter((x) => !isNearDuplicate(x, t))
        // Prefer cleaner display: keep new casing if previous was all-lower
        set({ recent: [t, ...rest].slice(0, MAX) })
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
          if (typeof item !== 'string' || !item.trim()) continue
          if (cleaned.some((c) => isNearDuplicate(c, item))) continue
          cleaned.push(item.trim())
        }
        return { ...current, recent: cleaned.slice(0, MAX) }
      },
    },
  ),
)
