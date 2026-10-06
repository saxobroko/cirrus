import { create } from 'zustand'
import { persist } from 'zustand/middleware'
import type { ServerConfig, Song } from '../api/types'
import { getStarred2, star, unstar } from '../api/subsonic'
import { isNetworkError } from '../lib/network'
import { applyPendingStars, useOutboxStore } from './outbox'

/**
 * Newest first (top of list), oldest last (bottom).
 * List numbers use length - index so oldest is still #1 at the bottom.
 */
function sortNewestFirst(songs: Song[]): Song[] {
  return [...songs].sort((a, b) => {
    const ta = a.starred ? Date.parse(a.starred) : 0
    const tb = b.starred ? Date.parse(b.starred) : 0
    if (ta !== tb) return tb - ta
    return (a.title || '').localeCompare(b.title || '')
  })
}

/** Saved likes are trusted for this long before re-syncing (this device's own likes apply instantly) */
const SYNC_FRESH_MS = 10 * 60_000

interface LikedState {
  /** song id → true */
  ids: Record<string, true>
  songs: Song[]
  loading: boolean
  hydrated: boolean
  /** Last successful sync with the server (persisted) */
  syncedAt: number | null

  isLiked: (id: string) => boolean
  /** Sync from the server unless the saved list is recent enough (or `force`) */
  hydrate: (config: ServerConfig, opts?: { force?: boolean }) => Promise<void>
  toggle: (config: ServerConfig, song: Song) => Promise<void>
  setFromSongs: (songs: Song[]) => void
}

export const useLikedStore = create<LikedState>()(
  persist(
    (set, get) => ({
      ids: {},
      songs: [],
      loading: false,
      hydrated: false,
      syncedAt: null,

      isLiked: (id) => Boolean(get().ids[id]),

      setFromSongs: (songs) => {
        const sorted = sortNewestFirst(songs)
        const ids: Record<string, true> = {}
        for (const s of sorted) ids[s.id] = true
        set({ ids, songs: sorted, hydrated: true })
      },

      hydrate: async (config, opts) => {
        const { syncedAt, loading } = get()
        if (loading) return
        if (!opts?.force && syncedAt !== null && Date.now() - syncedAt < SYNC_FRESH_MS) {
          set({ hydrated: true })
          return
        }
        set({ loading: true })
        try {
          const s = await getStarred2(config)
          const songs = sortNewestFirst(applyPendingStars(config, s.song ?? []))
          const ids: Record<string, true> = {}
          for (const song of songs) ids[song.id] = true
          set({ ids, songs, loading: false, hydrated: true, syncedAt: Date.now() })
        } catch {
          set({ loading: false })
        }
      },

      toggle: async (config, song) => {
        const liked = Boolean(get().ids[song.id])
        const outbox = useOutboxStore.getState()
        // Undoing a like/unlike the server hasn't received yet: just forget it
        const cancelledPending = outbox.cancelStar(config, song.id)
        if (liked) {
          set((st) => {
            const ids = { ...st.ids }
            delete ids[song.id]
            return {
              ids,
              songs: st.songs.filter((s) => s.id !== song.id),
            }
          })
          if (cancelledPending) return
          try {
            await unstar(config, song.id)
          } catch (err) {
            if (isNetworkError(err)) {
              outbox.addStar(config, song, false)
              return
            }
            set((st) => {
              const likedSong = {
                ...song,
                starred: song.starred || new Date().toISOString(),
              }
              return {
                ids: { ...st.ids, [song.id]: true },
                songs: sortNewestFirst([likedSong, ...st.songs]),
              }
            })
            throw new Error('Could not unlike song')
          }
        } else {
          // Newest like goes to the top
          const likedSong = { ...song, starred: new Date().toISOString() }
          set((st) => ({
            ids: { ...st.ids, [song.id]: true },
            songs: [likedSong, ...st.songs.filter((s) => s.id !== song.id)],
          }))
          if (cancelledPending) return
          try {
            await star(config, song.id)
          } catch (err) {
            if (isNetworkError(err)) {
              outbox.addStar(config, likedSong, true)
              return
            }
            set((st) => {
              const ids = { ...st.ids }
              delete ids[song.id]
              return {
                ids,
                songs: st.songs.filter((s) => s.id !== song.id),
              }
            })
            throw new Error('Could not like song')
          }
        }
      },
    }),
    {
      name: 'cirrus-liked',
      partialize: (s) => ({ ids: s.ids, songs: s.songs, syncedAt: s.syncedAt }),
      onRehydrateStorage: () => (state) => {
        if (state?.songs?.length) {
          state.songs = sortNewestFirst(state.songs)
        }
      },
    },
  ),
)
