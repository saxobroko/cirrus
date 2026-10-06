import { create } from 'zustand'
import { persist } from 'zustand/middleware'
import type { Album, Song } from '../api/types'
import {
  enrichAlbumCover,
  enrichCover,
  enrichLyrics,
  enrichTrack,
  type EnrichedCover,
  type EnrichedLyrics,
  type LrclibSource,
  type TrackEnrichment,
} from '../api/enrichment'
import { normalizeLyricsProviders, usePrefsStore } from './prefs'

function enabledLrclibSources(): LrclibSource[] {
  return normalizeLyricsProviders(usePrefsStore.getState().lyricsProviders)
    .filter((p) => p.enabled && (p.id === 'lrclib' || p.id === 'lrclib-self'))
    .map((p) => p.id as LrclibSource)
}

function lyricsOpts() {
  return {
    lrclibBaseUrl: usePrefsStore.getState().lrclibBaseUrl,
    sources: enabledLrclibSources(),
  }
}

const sourceHits = new Map<string, EnrichedLyrics>()

interface EnrichmentState {
  /** songId → enrichment result (or null if looked up and nothing found) */
  cache: Record<string, TrackEnrichment | null>
  /** albumId → cover (or null if lookup failed) */
  albumCovers: Record<string, EnrichedCover | null>
  loading: Record<string, boolean>
  enabled: boolean

  setEnabled: (enabled: boolean) => void
  getCached: (songId: string) => TrackEnrichment | null | undefined
  ensureEnrichment: (song: Song, opts?: { force?: boolean }) => Promise<TrackEnrichment | null>
  ensureCover: (song: Song) => Promise<EnrichedCover | null>
  ensureAlbumCover: (
    album: Pick<Album, 'id' | 'name' | 'artist'>,
  ) => Promise<EnrichedCover | null>
  ensureLyrics: (
    song: Song,
    sources?: LrclibSource[],
  ) => Promise<EnrichedLyrics | null>
  clearCache: () => void
}

const MAX_CACHE = 400

function trimRecord<T>(
  cache: Record<string, T>,
  max: number,
): Record<string, T> {
  const entries = Object.entries(cache)
  if (entries.length <= max) return cache
  return Object.fromEntries(entries.slice(entries.length - max))
}

function trimTrackCache(
  cache: Record<string, TrackEnrichment | null>,
): Record<string, TrackEnrichment | null> {
  const entries = Object.entries(cache)
  if (entries.length <= MAX_CACHE) return cache
  entries.sort((a, b) => (a[1]?.fetchedAt ?? 0) - (b[1]?.fetchedAt ?? 0))
  return Object.fromEntries(entries.slice(entries.length - MAX_CACHE))
}

export const useEnrichmentStore = create<EnrichmentState>()(
  persist(
    (set, get) => ({
      cache: {},
      albumCovers: {},
      loading: {},
      enabled: true,

      setEnabled: (enabled) => set({ enabled }),

      getCached: (songId) => get().cache[songId],

      ensureEnrichment: async (song, opts) => {
        const { enabled, cache, loading } = get()
        if (!enabled) return cache[song.id] ?? null
        if (!opts?.force && cache[song.id] !== undefined) {
          return cache[song.id]
        }
        if (loading[song.id]) {
          for (let i = 0; i < 40; i++) {
            await new Promise((r) => setTimeout(r, 100))
            if (get().cache[song.id] !== undefined) return get().cache[song.id]
            if (!get().loading[song.id]) break
          }
        }

        set((s) => ({ loading: { ...s.loading, [song.id]: true } }))
        try {
          const result = await enrichTrack(song, lyricsOpts())
          set((s) => ({
            cache: trimTrackCache({ ...s.cache, [song.id]: result }),
            loading: { ...s.loading, [song.id]: false },
          }))
          return result
        } catch {
          set((s) => ({
            cache: trimTrackCache({ ...s.cache, [song.id]: null }),
            loading: { ...s.loading, [song.id]: false },
          }))
          return null
        }
      },

      ensureCover: async (song) => {
        const cached = get().cache[song.id]
        if (cached?.cover) return cached.cover
        if (!get().enabled) return null

        const full = await get().ensureEnrichment(song)
        if (full?.cover) return full.cover

        try {
          const cover = await enrichCover(song)
          if (cover) {
            set((s) => {
              const prev = s.cache[song.id]
              const next: TrackEnrichment = prev
                ? { ...prev, cover }
                : {
                    songId: song.id,
                    cover,
                    lyrics: null,
                    identity: {
                      title: song.title,
                      artist: song.artist || '',
                      album: song.album || '',
                    },
                    fetchedAt: Date.now(),
                  }
              return { cache: trimTrackCache({ ...s.cache, [song.id]: next }) }
            })
          }
          return cover
        } catch {
          return null
        }
      },

      ensureAlbumCover: async (album) => {
        const key = album.id
        const existing = get().albumCovers[key]
        if (existing !== undefined) return existing
        if (!get().enabled) return null

        const loadKey = `album:${key}`
        if (get().loading[loadKey]) {
          for (let i = 0; i < 50; i++) {
            await new Promise((r) => setTimeout(r, 100))
            if (get().albumCovers[key] !== undefined) return get().albumCovers[key]
            if (!get().loading[loadKey]) break
          }
        }

        set((s) => ({ loading: { ...s.loading, [loadKey]: true } }))
        try {
          const cover = await enrichAlbumCover(album)
          set((s) => ({
            albumCovers: trimRecord(
              { ...s.albumCovers, [key]: cover },
              MAX_CACHE,
            ),
            loading: { ...s.loading, [loadKey]: false },
          }))
          return cover
        } catch {
          set((s) => ({
            albumCovers: trimRecord(
              { ...s.albumCovers, [key]: null },
              MAX_CACHE,
            ),
            loading: { ...s.loading, [loadKey]: false },
          }))
          return null
        }
      },

      ensureLyrics: async (song, sources) => {
        const want = sources ?? enabledLrclibSources()
        if (!want.length) return null
        const tag = want.join('+')
        const hitKey = `${tag}:${song.id}`
        const pick = (): EnrichedLyrics | null => {
          const mem = sourceHits.get(hitKey)
          if (mem) return mem
          const c = get().cache[song.id]?.lyrics
          return c && want.includes(c.source as LrclibSource) ? c : null
        }
        // Hit — return immediately
        const hit = pick()
        if (hit) return hit
        if (!get().enabled) return null

        // Miss already confirmed by a prior lyrics-specific lookup
        const loadKey = `lyrics:${tag}:${song.id}`
        const missKey = `lyrics-miss:${tag}:${song.id}`
        if (get().loading[missKey]) return null

        if (get().loading[loadKey]) {
          for (let i = 0; i < 100; i++) {
            await new Promise((r) => setTimeout(r, 100))
            const c = pick()
            if (c) return c
            if (!get().loading[loadKey]) break
          }
          if (get().loading[missKey]) return null
        }

        set((s) => ({ loading: { ...s.loading, [loadKey]: true } }))
        try {
          const lyrics = await enrichLyrics(song, {
            ...lyricsOpts(),
            sources: want,
          })
          if (lyrics) sourceHits.set(hitKey, lyrics)
          set((s) => {
            const prev = s.cache[song.id]
            const next: TrackEnrichment =
              prev && typeof prev === 'object'
                ? { ...prev, lyrics: lyrics ?? prev.lyrics }
                : {
                    songId: song.id,
                    cover: null,
                    lyrics,
                    identity: {
                      title: song.title,
                      artist: song.artist || '',
                      album: song.album || '',
                    },
                    fetchedAt: Date.now(),
                  }
            return {
              cache: trimTrackCache({ ...s.cache, [song.id]: next }),
              loading: {
                ...s.loading,
                [loadKey]: false,
                // Mark miss so we don't thrash LRCLIB for the same track
                ...(lyrics ? {} : { [missKey]: true }),
              },
            }
          })
          return lyrics
        } catch {
          set((s) => {
            const prev = s.cache[song.id]
            const next: TrackEnrichment =
              prev && typeof prev === 'object'
                ? prev
                : {
                    songId: song.id,
                    cover: null,
                    lyrics: null,
                    identity: {
                      title: song.title,
                      artist: song.artist || '',
                      album: song.album || '',
                    },
                    fetchedAt: Date.now(),
                  }
            return {
              cache: trimTrackCache({ ...s.cache, [song.id]: next }),
              loading: {
                ...s.loading,
                [loadKey]: false,
                [missKey]: true,
              },
            }
          })
          return null
        }
      },

      clearCache: () => {
        sourceHits.clear()
        set({ cache: {}, albumCovers: {} })
      },
    }),
    {
      name: 'cirrus-enrichment',
      partialize: (s) => ({
        cache: s.cache,
        albumCovers: s.albumCovers,
        enabled: s.enabled,
      }),
    },
  ),
)
