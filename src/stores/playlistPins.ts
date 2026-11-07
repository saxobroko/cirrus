import { create } from 'zustand'
import { persist } from 'zustand/middleware'

interface PlaylistPinsState {
  /** Newest pin first — pinned playlists float above the active sort. */
  ids: string[]
  isPinned: (playlistId: string) => boolean
  toggle: (playlistId: string) => void
  pin: (playlistId: string) => void
  unpin: (playlistId: string) => void
  forget: (playlistId: string) => void
}

export const usePlaylistPinsStore = create<PlaylistPinsState>()(
  persist(
    (set, get) => ({
      ids: [],
      isPinned: (playlistId) => get().ids.includes(playlistId),
      toggle: (playlistId) => {
        if (get().ids.includes(playlistId)) get().unpin(playlistId)
        else get().pin(playlistId)
      },
      pin: (playlistId) =>
        set((s) => {
          if (s.ids.includes(playlistId)) return s
          return { ids: [playlistId, ...s.ids] }
        }),
      unpin: (playlistId) =>
        set((s) => {
          if (!s.ids.includes(playlistId)) return s
          return { ids: s.ids.filter((id) => id !== playlistId) }
        }),
      forget: (playlistId) => get().unpin(playlistId),
    }),
    { name: 'cirrus-playlist-pins' },
  ),
)
