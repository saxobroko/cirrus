import { create } from 'zustand'

type SleepMinutes = 0 | 5 | 15 | 30 | 45 | 60 | 90

interface SleepState {
  /** Minutes selected; 0 = off */
  minutes: SleepMinutes
  /** Epoch ms when playback should pause; null if off */
  endsAt: number | null
  timerId: ReturnType<typeof setTimeout> | null
  setSleep: (minutes: SleepMinutes, onFire: () => void) => void
  clear: () => void
  remainingMs: () => number
}

export type { SleepMinutes }

export const useSleepStore = create<SleepState>((set, get) => ({
  minutes: 0,
  endsAt: null,
  timerId: null,

  setSleep: (minutes, onFire) => {
    const prev = get().timerId
    if (prev) clearTimeout(prev)
    if (!minutes) {
      set({ minutes: 0, endsAt: null, timerId: null })
      return
    }
    const endsAt = Date.now() + minutes * 60_000
    const timerId = setTimeout(() => {
      onFire()
      set({ minutes: 0, endsAt: null, timerId: null })
    }, minutes * 60_000)
    set({ minutes, endsAt, timerId })
  },

  clear: () => {
    const prev = get().timerId
    if (prev) clearTimeout(prev)
    set({ minutes: 0, endsAt: null, timerId: null })
  },

  remainingMs: () => {
    const { endsAt } = get()
    if (!endsAt) return 0
    return Math.max(0, endsAt - Date.now())
  },
}))
