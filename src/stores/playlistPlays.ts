import { create } from 'zustand'
import { persist } from 'zustand/middleware'

export interface PlaylistPlayStat {
  /** Songs started from this playlist's queue */
  count: number
  lastAt: number
}

interface PlaylistPlaysState {
  plays: Record<string, PlaylistPlayStat>
  record: (playlistId: string) => void
  forget: (playlistId: string) => void
}

/** Local per-playlist play counts — Subsonic playlists carry none of their own. */
export const usePlaylistPlaysStore = create<PlaylistPlaysState>()(
  persist(
    (set) => ({
      plays: {},
      record: (playlistId) =>
        set((s) => {
          const prev = s.plays[playlistId]
          return {
            plays: {
              ...s.plays,
              [playlistId]: { count: (prev?.count ?? 0) + 1, lastAt: Date.now() },
            },
          }
        }),
      forget: (playlistId) =>
        set((s) => {
          if (!s.plays[playlistId]) return s
          const { [playlistId]: _, ...rest } = s.plays
          return { plays: rest }
        }),
    }),
    { name: 'cirrus-playlist-plays' },
  ),
)
