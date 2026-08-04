import { create } from 'zustand'
import { persist } from 'zustand/middleware'
import type { Album, Song } from '../api/types'
import { usePrefsStore } from './prefs'

const MAX_SONGS = 200
const MAX_ALBUMS = 48

export interface HistorySongEntry {
  song: Song
  playedAt: number
  /** Last known playhead for “resume where I left off” */
  positionSec?: number
}

interface HistoryState {
  entries: HistorySongEntry[]
  recentAlbums: Album[]
  /** Legacy flat list derived for rails */
  recentSongs: Song[]
  pushSong: (song: Song, positionSec?: number) => void
  pushAlbum: (album: Album) => void
  updatePosition: (songId: string, positionSec: number) => void
  remove: (songId: string) => void
  removeAlbum: (albumId: string) => void
  clear: () => void
}

function dedupeFrontAlbums(list: Album[], item: Album, max: number): Album[] {
  const rest = list.filter((x) => x.id !== item.id)
  return [item, ...rest].slice(0, max)
}

function toRecentSongs(entries: HistorySongEntry[]): Song[] {
  return entries.map((e) => e.song)
}

/** Local listening history — client-side for Jump back in + History page. */
export const useHistoryStore = create<HistoryState>()(
  persist(
    (set, get) => ({
      entries: [],
      recentAlbums: [],
      recentSongs: [],

      pushSong: (song, positionSec) => {
        if (!song?.id) return
        // Privacy: skip recording when disabled
        try {
          if (usePrefsStore.getState().historyEnabled === false) return
        } catch {
          /* prefs may not be ready */
        }
        const now = Date.now()
        const rest = get().entries.filter((e) => e.song.id !== song.id)
        const entries = [
          {
            song,
            playedAt: now,
            positionSec: positionSec && positionSec > 3 ? positionSec : undefined,
          },
          ...rest,
        ].slice(0, MAX_SONGS)
        const patch: Partial<HistoryState> = {
          entries,
          recentSongs: toRecentSongs(entries),
        }
        if (song.albumId) {
          const album: Album = {
            id: song.albumId,
            name: song.album || 'Album',
            artist: song.artist,
            coverArt: song.coverArt,
            artistId: song.artistId,
          }
          patch.recentAlbums = dedupeFrontAlbums(get().recentAlbums, album, MAX_ALBUMS)
        }
        set(patch)
      },

      pushAlbum: (album) => {
        if (!album?.id) return
        try {
          if (usePrefsStore.getState().historyEnabled === false) return
        } catch {
          /* ignore */
        }
        set({
          recentAlbums: dedupeFrontAlbums(get().recentAlbums, album, MAX_ALBUMS),
        })
      },

      updatePosition: (songId, positionSec) => {
        if (!songId || positionSec < 3) return
        const entries = get().entries.map((e) =>
          e.song.id === songId ? { ...e, positionSec } : e,
        )
        set({ entries })
      },

      remove: (songId) => {
        const entries = get().entries.filter((e) => e.song.id !== songId)
        set({ entries, recentSongs: toRecentSongs(entries) })
      },

      removeAlbum: (albumId) => {
        set({
          recentAlbums: get().recentAlbums.filter((a) => a.id !== albumId),
        })
      },

      clear: () => set({ entries: [], recentSongs: [], recentAlbums: [] }),
    }),
    {
      name: 'cirrus-play-history',
      merge: (persisted, current) => {
        const p = persisted as {
          entries?: HistorySongEntry[]
          recentSongs?: Song[]
          recentAlbums?: Album[]
        } | null
        // Migrate legacy recentSongs[] → entries[]
        let entries = Array.isArray(p?.entries) ? p!.entries! : []
        if (!entries.length && Array.isArray(p?.recentSongs)) {
          const now = Date.now()
          entries = p!.recentSongs!.filter(Boolean).map((song, i) => ({
            song,
            playedAt: now - i * 60_000,
          }))
        }
        entries = entries
          .filter((e) => e?.song?.id)
          .slice(0, MAX_SONGS)
        return {
          ...current,
          entries,
          recentSongs: toRecentSongs(entries),
          recentAlbums: Array.isArray(p?.recentAlbums)
            ? p!.recentAlbums!.slice(0, MAX_ALBUMS)
            : current.recentAlbums,
        }
      },
      partialize: (s) => ({
        entries: s.entries,
        recentAlbums: s.recentAlbums,
      }),
    },
  ),
)
