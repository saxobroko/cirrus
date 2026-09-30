import { create } from 'zustand'
import type { Album, AlbumListType, Artist, Genre, Playlist, Song } from '../api/types'
import type { ServerConfig } from '../api/types'
import {
  getAlbum,
  getAlbumList2,
  getArtist,
  getArtists,
  getGenres,
  getPlaylist,
  getPlaylists,
  getRandomSongs,
  getStarred2,
  getTopSongs,
  search3,
} from '../api/subsonic'
import {
  loadBecauseYouPlayed,
  loadDeepCuts,
  loadQuickPicks,
  loadRediscoverAlbums,
} from '../lib/discover'
import { useHistoryStore } from './history'
import { useLikedStore } from './liked'
import { usePrefsStore } from './prefs'
import { isNetworkError, isOffline } from '../lib/network'
import { downloadedSongs, useDownloadsStore } from './downloads'

export type ViewId =
  | 'home'
  | 'albums'
  | 'artists'
  | 'playlists'
  | 'stars'
  | 'search'
  | 'album'
  | 'artist'
  | 'playlist'
  | 'settings'
  | 'genres'
  | 'genre'
  | 'history'
  | 'libraryHealth'
  | 'downloads'

export type AlbumSortId =
  | 'alphabeticalByName'
  | 'newest'
  | 'frequent'
  | 'recent'
  | 'random'
  | 'starred'

interface LibraryState {
  view: ViewId
  viewParam: string | null

  /** Home "Recently added" — kept separate so All Albums never clobber it */
  recentAlbums: Album[]
  recentAlbumsLoading: boolean
  recentAlbumsSyncedAt: number | null

  frequentAlbums: Album[]
  randomAlbums: Album[]
  quickPicks: Song[]
  homeExtrasLoading: boolean

  albums: Album[]
  albumsLoading: boolean
  albumsSyncedAt: number | null
  albumSort: AlbumSortId

  artists: Artist[]
  artistsLoading: boolean
  artistsSyncedAt: number | null

  playlists: Playlist[]
  playlistsLoading: boolean
  playlistsSyncedAt: number | null

  genres: Genre[]
  genresLoading: boolean
  genreAlbums: Album[]
  genreName: string | null

  starred: { album: Album[]; artist: Artist[]; song: Song[] }
  searchQuery: string
  searchResults: {
    album: Album[]
    artist: Artist[]
    song: Song[]
    playlist: Playlist[]
  }
  searchLoading: boolean
  /** Discovery mixes for home */
  becauseSongs: Song[]
  becauseReason: string | null
  deepCutSongs: Song[]
  deepCutReason: string | null
  rediscoverAlbums: Album[]
  rediscoverReason: string | null
  detailAlbum: Album | null
  detailArtist: (Artist & { album?: Album[] }) | null
  artistTopSongs: Song[]
  detailPlaylist: Playlist | null
  detailLoading: boolean
  error: string | null
  /** Simple library snapshot for the home hub */
  libraryStats: {
    albums: number
    artists: number
    playlists: number
    genres: number
  }

  navigate: (view: ViewId, param?: string | null) => void
  /** Load recently-added only if empty, unless force */
  loadHome: (config: ServerConfig, opts?: { force?: boolean }) => Promise<void>
  loadAlbums: (
    config: ServerConfig,
    opts?: { force?: boolean; sort?: AlbumSortId },
  ) => Promise<void>
  setAlbumSort: (sort: AlbumSortId, config: ServerConfig) => void
  loadArtists: (config: ServerConfig, opts?: { force?: boolean }) => Promise<void>
  loadPlaylists: (config: ServerConfig, opts?: { force?: boolean }) => Promise<void>
  loadGenres: (config: ServerConfig, opts?: { force?: boolean }) => Promise<void>
  loadGenre: (config: ServerConfig, genre: string) => Promise<void>
  loadStarred: (config: ServerConfig) => Promise<void>
  loadAlbum: (config: ServerConfig, id: string) => Promise<void>
  loadArtist: (config: ServerConfig, id: string) => Promise<void>
  loadPlaylist: (config: ServerConfig, id: string) => Promise<void>
  search: (config: ServerConfig, query: string) => Promise<void>
  shuffleAll: (config: ServerConfig) => Promise<Song[]>
  /** Warm caches after connect without blocking UI */
  warmLibrary: (config: ServerConfig) => void
  /** Re-fetch the lists already on screen once the server is back */
  refreshAfterReconnect: (config: ServerConfig) => void
  clearError: () => void
}

export const useLibraryStore = create<LibraryState>((set, get) => ({
  view: 'home',
  viewParam: null,
  recentAlbums: [],
  recentAlbumsLoading: false,
  recentAlbumsSyncedAt: null,
  frequentAlbums: [],
  randomAlbums: [],
  quickPicks: [],
  homeExtrasLoading: false,
  albums: [],
  albumsLoading: false,
  albumsSyncedAt: null,
  albumSort: 'alphabeticalByName',
  artists: [],
  artistsLoading: false,
  artistsSyncedAt: null,
  playlists: [],
  playlistsLoading: false,
  playlistsSyncedAt: null,
  genres: [],
  genresLoading: false,
  genreAlbums: [],
  genreName: null,
  starred: { album: [], artist: [], song: [] },
  searchQuery: '',
  searchResults: { album: [], artist: [], song: [], playlist: [] },
  searchLoading: false,
  becauseSongs: [],
  becauseReason: null,
  deepCutSongs: [],
  deepCutReason: null,
  rediscoverAlbums: [],
  rediscoverReason: null,
  detailAlbum: null,
  detailArtist: null,
  artistTopSongs: [],
  detailPlaylist: null,
  detailLoading: false,
  error: null,
  libraryStats: { albums: 0, artists: 0, playlists: 0, genres: 0 },

  navigate: (view, param = null) => set({ view, viewParam: param, error: null }),

  loadHome: async (config, opts) => {
    const { recentAlbums, recentAlbumsLoading, frequentAlbums, quickPicks } = get()
    if (recentAlbumsLoading) return
    // Keep existing tiles visible — only fetch when empty or forced sync
    if (!opts?.force && recentAlbums.length > 0 && frequentAlbums.length > 0) {
      if (quickPicks.length > 0) {
        // Soft-refresh taste-based picks without clearing the home rails
        const history = useHistoryStore.getState().entries
        const likedSongs = useLikedStore.getState().songs
        const influence =
          usePrefsStore.getState().historyInfluencesDiscover !== false
        void loadQuickPicks(config, history, likedSongs, { influence })
          .then((picks) => {
            if (picks.length) set({ quickPicks: picks })
          })
          .catch(() => {})
        return
      }
    }

    set({
      recentAlbumsLoading: true,
      homeExtrasLoading: true,
      error: null,
    })
    try {
      const history = useHistoryStore.getState().entries
      const likedSongs = useLikedStore.getState().songs
      const influence =
        usePrefsStore.getState().historyInfluencesDiscover !== false

      const [newest, frequent, random, picks, because, deep] = await Promise.all([
        getAlbumList2(config, 'newest', 24),
        getAlbumList2(config, 'frequent', 18).catch(() => [] as Album[]),
        getAlbumList2(config, 'random', 18).catch(() => [] as Album[]),
        loadQuickPicks(config, history, likedSongs, { influence }).catch(
          () => [] as Song[],
        ),
        influence
          ? loadBecauseYouPlayed(config, history).catch(() => null)
          : Promise.resolve(null),
        loadDeepCuts(config).catch(() => null),
      ])

      const recentIds = new Set(
        history
          .slice(0, 8)
          .map((e) => e.song.albumId)
          .filter(Boolean) as string[],
      )
      const rediscover = influence
        ? loadRediscoverAlbums(history, recentIds)
        : null

      set({
        recentAlbums: newest,
        frequentAlbums: frequent,
        randomAlbums: random,
        quickPicks: picks,
        becauseSongs: because?.items ?? [],
        becauseReason: because?.reason ?? null,
        deepCutSongs: deep?.items ?? [],
        deepCutReason: deep?.reason ?? null,
        rediscoverAlbums: rediscover?.items ?? [],
        rediscoverReason: rediscover?.reason ?? null,
        recentAlbumsLoading: false,
        homeExtrasLoading: false,
        recentAlbumsSyncedAt: Date.now(),
      })
    } catch (e) {
      set({
        recentAlbumsLoading: false,
        homeExtrasLoading: false,
        error: loadError(e),
      })
    }
  },

  loadAlbums: async (config, opts) => {
    const sort = opts?.sort ?? get().albumSort
    const { albums, albumsLoading, albumSort } = get()
    if (albumsLoading) return
    if (!opts?.force && albums.length > 0 && sort === albumSort && !opts?.sort) return

    set({ albumsLoading: true, error: null, albumSort: sort })
    try {
      const list = await getAlbumList2(config, sort as AlbumListType, 300)
      set({ albums: list, albumsLoading: false, albumsSyncedAt: Date.now() })
    } catch (e) {
      set({ albumsLoading: false, error: loadError(e) })
    }
  },

  setAlbumSort: (sort, config) => {
    void get().loadAlbums(config, { force: true, sort })
  },

  loadArtists: async (config, opts) => {
    const { artists, artistsLoading } = get()
    if (artistsLoading) return
    if (!opts?.force && artists.length > 0) return

    set({ artistsLoading: true, error: null })
    try {
      const list = await getArtists(config)
      set({ artists: list, artistsLoading: false, artistsSyncedAt: Date.now() })
    } catch (e) {
      set({ artistsLoading: false, error: loadError(e) })
    }
  },

  loadPlaylists: async (config, opts) => {
    const { playlists, playlistsLoading } = get()
    if (playlistsLoading) return
    if (!opts?.force && playlists.length > 0) return

    set({ playlistsLoading: true, error: null })
    try {
      const list = await getPlaylists(config)
      set({
        playlists: list,
        playlistsLoading: false,
        playlistsSyncedAt: Date.now(),
      })
    } catch (e) {
      set({ playlistsLoading: false, error: loadError(e) })
    }
  },

  loadStarred: async (config) => {
    set({ detailLoading: true, error: null })
    try {
      const s = await getStarred2(config)
      set({
        starred: {
          album: s.album ?? [],
          artist: s.artist ?? [],
          song: s.song ?? [],
        },
        detailLoading: false,
      })
    } catch (e) {
      set({ detailLoading: false, error: loadError(e) })
    }
  },

  loadAlbum: async (config, id) => {
    set({
      detailLoading: true,
      detailAlbum: null,
      error: null,
      view: 'album',
      viewParam: id,
    })
    try {
      const album = await getAlbum(config, id)
      if (!album) {
        set({
          detailLoading: false,
          error: 'Album not found on the music server.',
        })
        return
      }
      set({ detailAlbum: album, detailLoading: false, error: null })
      useDownloadsStore.getState().syncCollection(config, 'album', id, album.song ?? [])
    } catch (e) {
      const msg = loadError(e)
      set({
        detailLoading: false,
        error: msg.includes('JSON')
          ? `Could not load album (${msg}). If this keeps happening, re-save your server settings / service token.`
          : msg,
      })
    }
  },

  loadArtist: async (config, id) => {
    set({
      detailLoading: true,
      detailArtist: null,
      artistTopSongs: [],
      error: null,
      view: 'artist',
      viewParam: id,
    })
    try {
      const artist = await getArtist(config, id)
      set({ detailArtist: artist ?? null, detailLoading: false })
      if (artist?.name) {
        void getTopSongs(config, artist.name, 15)
          .then((songs) => {
            if (get().viewParam === id) set({ artistTopSongs: songs })
          })
          .catch(() => {})
      }
    } catch (e) {
      set({ detailLoading: false, error: loadError(e) })
    }
  },

  loadPlaylist: async (config, id) => {
    set({
      detailLoading: true,
      detailPlaylist: null,
      error: null,
      view: 'playlist',
      viewParam: id,
    })
    try {
      const playlist = await getPlaylist(config, id)
      set({ detailPlaylist: playlist ?? null, detailLoading: false })
      if (playlist) {
        useDownloadsStore.getState().syncCollection(config, 'playlist', id, playlist.entry ?? [])
      }
    } catch (e) {
      set({ detailLoading: false, error: loadError(e) })
    }
  },

  search: async (config, query) => {
    set({
      searchQuery: query,
      searchLoading: true,
      view: 'search',
      error: null,
    })
    if (!query.trim()) {
      set({
        searchResults: { album: [], artist: [], song: [], playlist: [] },
        searchLoading: false,
      })
      return
    }
    try {
      // Ensure playlists are warm for client-side name filter
      if (!get().playlists.length) {
        void get().loadPlaylists(config)
      }
      const r = await search3(config, query, 40)
      const q = query.trim().toLowerCase()
      const playlistHits = (get().playlists.length
        ? get().playlists
        : await getPlaylists(config).catch(() => [] as Playlist[])
      ).filter((p) => p.name?.toLowerCase().includes(q)).slice(0, 20)
      set({
        searchResults: {
          album: r.album ?? [],
          artist: r.artist ?? [],
          song: r.song ?? [],
          playlist: r.playlist?.length ? r.playlist : playlistHits,
        },
        searchLoading: false,
      })
    } catch (e) {
      if (isNetworkError(e)) {
        // Offline: search what's on the device instead
        const q = query.trim().toLowerCase()
        const has = (...vals: (string | undefined)[]) =>
          vals.some((v) => v?.toLowerCase().includes(q))
        const st = get()
        set({
          searchResults: {
            song: downloadedSongs()
              .filter((s) => has(s.title, s.artist, s.album))
              .slice(0, 40),
            album: st.albums.filter((a) => has(a.name, a.artist)).slice(0, 40),
            artist: st.artists.filter((a) => has(a.name)).slice(0, 40),
            playlist: st.playlists.filter((p) => has(p.name)).slice(0, 20),
          },
          searchLoading: false,
          error: null,
        })
        return
      }
      set({ searchLoading: false, error: loadError(e) })
    }
  },

  loadGenres: async (config, opts) => {
    const { genres, genresLoading } = get()
    if (genresLoading) return
    if (!opts?.force && genres.length > 0) return
    set({ genresLoading: true, error: null })
    try {
      const list = await getGenres(config)
      set({ genres: list, genresLoading: false })
    } catch (e) {
      set({ genresLoading: false, error: loadError(e) })
    }
  },

  loadGenre: async (config, genre) => {
    set({
      view: 'genre',
      viewParam: genre,
      genreName: genre,
      genreAlbums: [],
      detailLoading: true,
      error: null,
    })
    try {
      const albums = await getAlbumList2(config, 'byGenre', 100, 0, { genre })
      set({ genreAlbums: albums, detailLoading: false })
    } catch (e) {
      set({ detailLoading: false, error: loadError(e) })
    }
  },

  shuffleAll: async (config) => {
    const shuffledDownloads = () => {
      const songs = downloadedSongs()
      for (let i = songs.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1))
        ;[songs[i], songs[j]] = [songs[j], songs[i]]
      }
      return songs.slice(0, 100)
    }
    if (isOffline()) return shuffledDownloads()
    try {
      return await getRandomSongs(config, 100)
    } catch (e) {
      if (isNetworkError(e)) return shuffledDownloads()
      throw e
    }
  },

  warmLibrary: (config) => {
    // Fire-and-forget warm so Home tiles are ready before first paint of home
    void get().loadHome(config)
    // Light secondary caches after a beat so home stream/API wins
    window.setTimeout(() => {
      void get().loadAlbums(config)
    }, 2500)
    window.setTimeout(async () => {
      await Promise.all([
        get().loadArtists(config),
        get().loadPlaylists(config),
        get().loadGenres(config),
      ])
      const st = get()
      set({
        libraryStats: {
          albums: st.albums.length || st.recentAlbums.length,
          artists: st.artists.length,
          playlists: st.playlists.length,
          genres: st.genres.length,
        },
      })
    }, 3500)
  },

  refreshAfterReconnect: (config) => {
    const st = get()
    void st.loadHome(config, { force: true })
    if (st.albums.length) void st.loadAlbums(config, { force: true })
    if (st.artists.length) void st.loadArtists(config, { force: true })
    if (st.playlists.length) void st.loadPlaylists(config, { force: true })
    if (st.genres.length) void st.loadGenres(config, { force: true })
  },

  clearError: () => set({ error: null }),
}))

function loadError(e: unknown): string {
  if (isNetworkError(e)) {
    return isOffline()
      ? "You're offline and this hasn't been saved on this device yet."
      : "Couldn't reach your music server."
  }
  return e instanceof Error ? e.message : String(e)
}
