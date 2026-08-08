import { create } from 'zustand'
import { persist } from 'zustand/middleware'

interface TrackNotesState {
  notes: Record<string, string>
  get: (songId: string) => string
  set: (songId: string, note: string) => void
  remove: (songId: string) => void
}

export const useTrackNotesStore = create<TrackNotesState>()(
  persist(
    (set, get) => ({
      notes: {},
      get: (songId) => get().notes[songId] ?? '',
      set: (songId, note) => {
        const t = note.trim()
        const next = { ...get().notes }
        if (!t) delete next[songId]
        else next[songId] = t
        set({ notes: next })
      },
      remove: (songId) => {
        const next = { ...get().notes }
        delete next[songId]
        set({ notes: next })
      },
    }),
    { name: 'cirrus-track-notes' },
  ),
)
