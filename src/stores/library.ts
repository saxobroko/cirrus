import { create } from 'zustand'
import type { Album, AlbumListType, Artist, Genre, Playlist, Song } from '../api/types'
import type { ServerConfig } from '../api/types'
import { isLocalLibrary } from '../api/types'
import {
  getNavidromePlaylist,
  getNavidromePlaylists,
  type NavidromePlaylist,
} from '../api/navidrome'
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
  onRatingSaved,
  peekAlbum,
  peekArtist,
  peekPlaylist,
  search3,
} from '../api/subsonic'
import {
  getArtistPopularTracks,
  type PopularTrack,
} from '../api/artist-popular'
import {
  getDailyMixes,
  getMoodMixes,
  getRecommendations,
  noteRating,
  type DailyMixPayload,
  type MixId,
  type MoodMixPayload,
  type Recommendations,
} from '../api/recommendations'
import { idbGet, idbSet } from '../lib/idb'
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
import { isDirectMode } from '../lib/connection-mode'
import { healAlbumId, healArtistId } from '../lib/library-heal'
import { downloadedSongs, useDownloadsStore } from './downloads'
import {
  entityMatchesQuery,
  matchRank,
  matchesSpacelessTokens,
  mergeSearchResults,
  searchResultEmpty,
  sortSearchHitsByMatch,
} from '../lib/search-expand'
import { fetchLibrarySuggest } from '../api/library-suggest'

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
  | 'stats'
  | 'listens'
  | 'libraryHealth'
  | 'downloads'
  | 'libraryTools'
  | 'forYou'
  | 'discover'
  | 'rateSwipe'
  | 'rediscoverSongs'
  | 'dailyMix'
  | 'moods'
  | 'moodMix'
  | 'getMusic'

export type MixStatus = 'idle' | 'ok' | 'needsRatings' | 'unavailable'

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

  /** Rating-based recommendations of unrated library songs */
  forYou: Song[]
  forYouReasons: Record<string, string>
  forYouBpm: Record<string, number>
  forYouAnalysis: Recommendations['analysis'] | null
  /** `unavailable` on the built-in library, direct mode, or non-Navidrome servers */
  forYouStatus: MixStatus
  forYouLoading: boolean
  forYouSyncedAt: number | null

  /** Unknown artists / low plays — still taste-matched */
  discover: Song[]
  discoverReasons: Record<string, string>
  discoverBpm: Record<string, number>
  discoverStatus: MixStatus
  discoverLoading: boolean
  discoverSyncedAt: number | null

  /** Old favourites you haven't hit lately (songs; albums stay in rediscoverAlbums) */
  rediscoverSongs: Song[]
  rediscoverSongsReasons: Record<string, string>
  rediscoverSongsBpm: Record<string, number>
  rediscoverSongsStatus: MixStatus
  rediscoverSongsLoading: boolean
  rediscoverSongsSyncedAt: number | null

  /** Spotify-style Daily Mixes from sound clusters */
  dailyMixes: DailyMixPayload[]
  dailyMixesStatus: MixStatus
  dailyMixesLoading: boolean
  dailyMixesSyncedAt: number | null

  /** Curated mood playlists gated by taste */
  moodMixes: MoodMixPayload[]
  moodMixesStatus: MixStatus
  moodMixesLoading: boolean
  moodMixesSyncedAt: number | null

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
  /** Navidrome-native extras (smart rules, refresh time) keyed by playlist id */
  playlistMeta: Record<string, NavidromePlaylist>
  /** null until checked; false on the built-in library or non-Navidrome servers */
  smartPlaylistsAvailable: boolean | null

  genres: Genre[]
  genresLoading: boolean
  genresSyncedAt: number | null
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
  /** Spellcheck rewrites from the library dictionary ("escatism" → "escapism") */
  searchSuggestions: string[]
  /** When set, results were auto-filled from this corrected query */
  searchCorrectedQuery: string | null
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
  /** Owned popular tracks (for radio seed / play-all) */
  artistTopSongs: Song[]
  /** Deezer (or local fallback) top tracks including missing */
  artistPopularTracks: PopularTrack[]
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
  loadForYou: (config: ServerConfig, opts?: { force?: boolean }) => Promise<void>
  loadDiscover: (config: ServerConfig, opts?: { force?: boolean }) => Promise<void>
  loadRediscoverSongs: (config: ServerConfig, opts?: { force?: boolean }) => Promise<void>
  loadDailyMixes: (config: ServerConfig, opts?: { force?: boolean }) => Promise<void>
  loadMoodMixes: (config: ServerConfig, opts?: { force?: boolean }) => Promise<void>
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
  loadPlaylistMeta: (config: ServerConfig) => Promise<void>
  /** Merge a playlist returned by the smart-playlist editor */
  setPlaylistMeta: (meta: NavidromePlaylist) => void
  search: (config: ServerConfig, query: string) => Promise<void>
  shuffleAll: (config: ServerConfig) => Promise<Song[]>
  /** Warm caches after connect without blocking UI */
  warmLibrary: (config: ServerConfig) => void
  /** Re-fetch the lists already on screen once the server is back */
  refreshAfterReconnect: (config: ServerConfig) => void
  clearError: () => void
}

/** Home rails and the browse lists are reused from the last launch while this fresh */
const HOME_FRESH_MS = 30 * 60_000
const LIST_FRESH_MS = 6 * 60 * 60_000
/** Song counts change whenever anything is added from a song menu */
const PLAYLISTS_FRESH_MS = 10 * 60_000
/** Re-opening the same album / artist within this window doesn't hit the server again */
const DETAIL_FRESH_MS = 2 * 60_000

const SNAPSHOT_KEYS = [
  'recentAlbums',
  'recentAlbumsSyncedAt',
  'frequentAlbums',
  'randomAlbums',
  'quickPicks',
  'forYou',
  'forYouReasons',
  'forYouBpm',
  'forYouAnalysis',
  'forYouStatus',
  'forYouSyncedAt',
  'discover',
  'discoverReasons',
  'discoverBpm',
  'discoverStatus',
  'discoverSyncedAt',
  'rediscoverSongs',
  'rediscoverSongsReasons',
  'rediscoverSongsBpm',
  'rediscoverSongsStatus',
  'rediscoverSongsSyncedAt',
  'dailyMixes',
  'dailyMixesStatus',
  'dailyMixesSyncedAt',
  'moodMixes',
  'moodMixesStatus',
  'moodMixesSyncedAt',
  'becauseSongs',
  'becauseReason',
  'deepCutSongs',
  'deepCutReason',
  'rediscoverAlbums',
  'rediscoverReason',
  'albums',
  'albumSort',
  'albumsSyncedAt',
  'artists',
  'artistsSyncedAt',
  'playlists',
  'playlistsSyncedAt',
  'playlistMeta',
  'smartPlaylistsAvailable',
  'genres',
  'genresSyncedAt',
  'libraryStats',
] as const satisfies readonly (keyof LibraryState)[]

type LibrarySnapshot = Partial<Pick<LibraryState, (typeof SNAPSHOT_KEYS)[number]>>

const inflight = new Set<string>()
const fetchedAt = new Map<string, number>()
/** Bumped per search so a slow earlier keystroke can't overwrite newer results */
let searchGen = 0

function isFresh(syncedAt: number | null, ttl: number): boolean {
  return syncedAt !== null && Date.now() - syncedAt < ttl
}

function recentlyFetched(key: string): boolean {
  return isFresh(fetchedAt.get(key) ?? null, DETAIL_FRESH_MS)
}

function markFetched(key: string) {
  fetchedAt.set(key, Date.now())
}

function snapshotKey(config: ServerConfig): string {
  return `library-snapshot|${config.url}|${config.username}`
}

let restoredKey: string | null = null
let restoring: Promise<void> = Promise.resolve()

/** Paint the last session's library from disk (once per server) before any fetch */
function restoreSnapshot(config: ServerConfig): Promise<void> {
  const key = snapshotKey(config)
  if (restoredKey === key) return restoring
  restoredKey = key
  restoring = idbGet<LibrarySnapshot>('kv', key).then((snap) => {
    if (!snap || restoredKey !== key) return
    // Empty "ok" mixes from a failed/screenshot session must not block a real fetch
    const patch: LibrarySnapshot = { ...snap }
    if (patch.forYouStatus === 'ok' && !(patch.forYou && patch.forYou.length)) {
      patch.forYouStatus = 'idle'
      patch.forYouSyncedAt = null
    }
    if (patch.discoverStatus === 'ok' && !(patch.discover && patch.discover.length)) {
      patch.discoverStatus = 'idle'
      patch.discoverSyncedAt = null
    }
    if (
      patch.rediscoverSongsStatus === 'ok' &&
      !(patch.rediscoverSongs && patch.rediscoverSongs.length)
    ) {
      patch.rediscoverSongsStatus = 'idle'
      patch.rediscoverSongsSyncedAt = null
    }
    if (patch.dailyMixesStatus === 'ok' && !(patch.dailyMixes && patch.dailyMixes.length)) {
      patch.dailyMixesStatus = 'idle'
      patch.dailyMixesSyncedAt = null
    }
    if (patch.moodMixesStatus === 'ok' && !(patch.moodMixes && patch.moodMixes.length)) {
      patch.moodMixesStatus = 'idle'
      patch.moodMixesSyncedAt = null
    }
    // Drop trait-only Daily Mix blurbs so a later restore can't clobber a fresh fetch
    if (
      patch.dailyMixes?.length &&
      patch.dailyMixes.every((m) => /^~\d+\s*BPM\b/.test(String(m.subtitle ?? '').trim()))
    ) {
      patch.dailyMixes = []
      patch.dailyMixesStatus = 'idle'
      patch.dailyMixesSyncedAt = null
    }
    // Same for For you / Discover reasons that still end in "~BPM, high-energy…"
    const reasonMaps = [patch.forYouReasons, patch.discoverReasons, patch.rediscoverSongsReasons]
    const syncedKeys = [
      'forYouSyncedAt',
      'discoverSyncedAt',
      'rediscoverSongsSyncedAt',
    ] as const
    const statusKeys = ['forYouStatus', 'discoverStatus', 'rediscoverSongsStatus'] as const
    reasonMaps.forEach((reasons, i) => {
      if (!reasons || !Object.keys(reasons).length) return
      const stale = Object.values(reasons).some(
        (r) => /·\s*~\d+\s*BPM\b/.test(r) || /\bdriving beat\b/.test(r),
      )
      if (!stale) return
      patch[syncedKeys[i]] = null
      if (patch[statusKeys[i]] === 'ok') patch[statusKeys[i]] = 'idle'
    })
    useLibraryStore.setState({
      ...patch,
      forYouLoading: false,
      discoverLoading: false,
      rediscoverSongsLoading: false,
      dailyMixesLoading: false,
      moodMixesLoading: false,
    })
  })
  return restoring
}

let saveTimer: ReturnType<typeof setTimeout> | null = null

function saveSnapshot(config: ServerConfig) {
  if (saveTimer) clearTimeout(saveTimer)
  saveTimer = setTimeout(() => {
    saveTimer = null
    const st = useLibraryStore.getState()
    const snap: Record<string, unknown> = {}
    for (const k of SNAPSHOT_KEYS) snap[k] = st[k]
    void idbSet('kv', snapshotKey(config), snap)
  }, 1000)
}

/** Start reading the saved library early so Home can paint from it on first render */
export function preloadLibrarySnapshot(config: ServerConfig): Promise<void> {
  return restoreSnapshot(config)
}

const MIX_STATE: Record<
  MixId,
  {
    songs: keyof LibraryState
    reasons: keyof LibraryState
    bpm: keyof LibraryState
    status: keyof LibraryState
    loading: keyof LibraryState
    syncedAt: keyof LibraryState
    inflight: string
  }
> = {
  forYou: {
    songs: 'forYou',
    reasons: 'forYouReasons',
    bpm: 'forYouBpm',
    status: 'forYouStatus',
    loading: 'forYouLoading',
    syncedAt: 'forYouSyncedAt',
    inflight: 'forYou',
  },
  discover: {
    songs: 'discover',
    reasons: 'discoverReasons',
    bpm: 'discoverBpm',
    status: 'discoverStatus',
    loading: 'discoverLoading',
    syncedAt: 'discoverSyncedAt',
    inflight: 'discover',
  },
  rediscover: {
    songs: 'rediscoverSongs',
    reasons: 'rediscoverSongsReasons',
    bpm: 'rediscoverSongsBpm',
    status: 'rediscoverSongsStatus',
    loading: 'rediscoverSongsLoading',
    syncedAt: 'rediscoverSongsSyncedAt',
    inflight: 'rediscoverSongs',
  },
}

async function loadNamedMix(
  set: (partial: Partial<LibraryState>) => void,
  get: () => LibraryState,
  config: ServerConfig,
  mix: MixId,
  opts?: { force?: boolean },
) {
  const keys = MIX_STATE[mix]
  if (isLocalLibrary(config) || isDirectMode()) {
    set({ [keys.status]: 'unavailable', [keys.songs]: [], [keys.loading]: false } as Partial<LibraryState>)
    return
  }
  await restoreSnapshot(config)
  const st = get()
  const status = st[keys.status] as MixStatus
  const syncedAt = st[keys.syncedAt] as number | null
  const songs = st[keys.songs] as Song[]
  const reasons = st[keys.reasons] as Record<string, string>
  const staleReasons =
    Object.keys(reasons).length > 0 &&
    Object.values(reasons).some((r) => /·\s*~\d+\s*BPM\b/.test(r) || /\bdriving beat\b/.test(r))
  const force = Boolean(opts?.force || staleReasons)
  const emptyOk = status === 'ok' && songs.length === 0
  const cached = (status === 'ok' && songs.length > 0) || status === 'needsRatings'
  if (!force && cached && (isFresh(syncedAt, HOME_FRESH_MS) || isOffline())) {
    if (st[keys.loading]) set({ [keys.loading]: false } as Partial<LibraryState>)
    return
  }
  // Force a refetch when we only have a hollow "ok" snapshot
  if (emptyOk && !force && !isOffline()) {
    /* fall through */
  }
  if (inflight.has(keys.inflight)) {
    // A hung prior attempt — allow force to take over
    if (!force) return
    inflight.delete(keys.inflight)
  }
  inflight.add(keys.inflight)
  set({ [keys.loading]: true } as Partial<LibraryState>)
  try {
    const r = await getRecommendations({ count: 40, mix, refresh: force })
    const patch: Partial<LibraryState> = {
      [keys.songs]: r.songs,
      [keys.reasons]: r.reasons,
      [keys.bpm]: r.bpm ?? {},
      [keys.status]: r.status,
      [keys.syncedAt]: Date.now(),
      [keys.loading]: false,
      forYouAnalysis: r.analysis ?? get().forYouAnalysis,
    } as Partial<LibraryState>
    set(patch)
    saveSnapshot(config)
  } catch (e) {
    const msg = e instanceof Error ? e.message : ''
    set({
      [keys.loading]: false,
      // Drop a hollow ok so the next visit retries
      ...(emptyOk ? ({ [keys.status]: 'idle', [keys.syncedAt]: null } as Partial<LibraryState>) : {}),
      ...(/need a Navidrome server|Connect a music server/i.test(msg)
        ? ({ [keys.status]: 'unavailable', [keys.songs]: [] } as Partial<LibraryState>)
        : {}),
    } as Partial<LibraryState>)
  } finally {
    inflight.delete(keys.inflight)
  }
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
  forYou: [],
  forYouReasons: {},
  forYouBpm: {},
  forYouAnalysis: null,
  forYouStatus: 'idle',
  forYouLoading: false,
  forYouSyncedAt: null,
  discover: [],
  discoverReasons: {},
  discoverBpm: {},
  discoverStatus: 'idle',
  discoverLoading: false,
  discoverSyncedAt: null,
  rediscoverSongs: [],
  rediscoverSongsReasons: {},
  rediscoverSongsBpm: {},
  rediscoverSongsStatus: 'idle',
  rediscoverSongsLoading: false,
  rediscoverSongsSyncedAt: null,
  dailyMixes: [],
  dailyMixesStatus: 'idle',
  dailyMixesLoading: false,
  dailyMixesSyncedAt: null,
  moodMixes: [],
  moodMixesStatus: 'idle',
  moodMixesLoading: false,
  moodMixesSyncedAt: null,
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
  playlistMeta: {},
  smartPlaylistsAvailable: null,
  genres: [],
  genresLoading: false,
  genresSyncedAt: null,
  genreAlbums: [],
  genreName: null,
  starred: { album: [], artist: [], song: [] },
  searchQuery: '',
  searchResults: { album: [], artist: [], song: [], playlist: [] },
  searchSuggestions: [],
  searchCorrectedQuery: null,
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
  artistPopularTracks: [],
  detailPlaylist: null,
  detailLoading: false,
  error: null,
  libraryStats: { albums: 0, artists: 0, playlists: 0, genres: 0 },

  navigate: (view, param = null) => set({ view, viewParam: param, error: null }),

  loadHome: async (config, opts) => {
    await restoreSnapshot(config)
    // Stagger heavy mix endpoints so one hung call doesn't starve the rest
    void (async () => {
      await get().loadForYou(config, opts)
      await Promise.all([get().loadDiscover(config, opts), get().loadRediscoverSongs(config, opts)])
      await get().loadDailyMixes(config, opts)
      await get().loadMoodMixes(config, opts)
    })()
    const { recentAlbums, recentAlbumsSyncedAt } = get()
    const cached = recentAlbums.length > 0
    if (!opts?.force && cached && (isFresh(recentAlbumsSyncedAt, HOME_FRESH_MS) || isOffline())) {
      return
    }
    if (inflight.has('home')) return
    inflight.add('home')

    // Cached rails stay on screen while a stale snapshot refreshes
    set({
      recentAlbumsLoading: !cached,
      homeExtrasLoading: !cached,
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

      // A failed side request comes back empty — keep the cached rail rather than blank it
      const prev = get()
      const keep = <T,>(next: T[], old: T[]) => (next.length || !cached ? next : old)
      set({
        recentAlbums: newest,
        frequentAlbums: keep(frequent, prev.frequentAlbums),
        randomAlbums: keep(random, prev.randomAlbums),
        quickPicks: keep(picks, prev.quickPicks),
        becauseSongs: because?.items ?? (cached ? prev.becauseSongs : []),
        becauseReason: because ? because.reason : cached ? prev.becauseReason : null,
        deepCutSongs: deep?.items ?? (cached ? prev.deepCutSongs : []),
        deepCutReason: deep ? deep.reason : cached ? prev.deepCutReason : null,
        rediscoverAlbums: rediscover?.items ?? [],
        rediscoverReason: rediscover?.reason ?? null,
        recentAlbumsLoading: false,
        homeExtrasLoading: false,
        recentAlbumsSyncedAt: Date.now(),
      })
      saveSnapshot(config)
    } catch (e) {
      set({
        recentAlbumsLoading: false,
        homeExtrasLoading: false,
        error: cached ? null : loadError(e),
      })
    } finally {
      inflight.delete('home')
    }
  },

  loadForYou: async (config, opts) => {
    await loadNamedMix(set, get, config, 'forYou', opts)
  },

  loadDiscover: async (config, opts) => {
    await loadNamedMix(set, get, config, 'discover', opts)
  },

  loadRediscoverSongs: async (config, opts) => {
    await loadNamedMix(set, get, config, 'rediscover', opts)
  },

  loadDailyMixes: async (config, opts) => {
    if (isLocalLibrary(config) || isDirectMode()) {
      set({ dailyMixesStatus: 'unavailable', dailyMixes: [], dailyMixesLoading: false })
      return
    }
    await restoreSnapshot(config)
    const { dailyMixesSyncedAt, dailyMixesStatus, dailyMixes, dailyMixesLoading } = get()
    const emptyOk = dailyMixesStatus === 'ok' && dailyMixes.length === 0
    // Old blurbs were only "~127 BPM · high-energy" — refetch once for artist/genre lines
    const staleBlurbs =
      dailyMixes.length > 0 && dailyMixes.every((m) => /^~\d+\s*BPM\b/.test(m.subtitle.trim()))
    const force = opts?.force || staleBlurbs
    const cached =
      (dailyMixesStatus === 'ok' && dailyMixes.length > 0) || dailyMixesStatus === 'needsRatings'
    if (!force && cached && (isFresh(dailyMixesSyncedAt, HOME_FRESH_MS) || isOffline())) {
      if (dailyMixesLoading) set({ dailyMixesLoading: false })
      return
    }
    if (inflight.has('dailyMixes')) {
      if (!force) return
      inflight.delete('dailyMixes')
    }
    inflight.add('dailyMixes')
    set({ dailyMixesLoading: true })
    try {
      const r = await getDailyMixes({ count: 30, refresh: force })
      set({
        dailyMixes: r.mixes,
        dailyMixesStatus: r.status,
        forYouAnalysis: r.analysis ?? get().forYouAnalysis,
        dailyMixesSyncedAt: Date.now(),
        dailyMixesLoading: false,
      })
      saveSnapshot(config)
    } catch (e) {
      const msg = e instanceof Error ? e.message : ''
      set({
        dailyMixesLoading: false,
        ...(emptyOk ? { dailyMixesStatus: 'idle' as const, dailyMixesSyncedAt: null } : {}),
        ...(/need a Navidrome server|Connect a music server/i.test(msg)
          ? { dailyMixesStatus: 'unavailable' as const, dailyMixes: [] }
          : {}),
      })
    } finally {
      inflight.delete('dailyMixes')
    }
  },

  loadMoodMixes: async (config, opts) => {
    if (isLocalLibrary(config) || isDirectMode()) {
      set({ moodMixesStatus: 'unavailable', moodMixes: [], moodMixesLoading: false })
      return
    }
    await restoreSnapshot(config)
    const { moodMixesSyncedAt, moodMixesStatus, moodMixes, moodMixesLoading } = get()
    const emptyOk = moodMixesStatus === 'ok' && moodMixes.length === 0
    const force = opts?.force
    const cached =
      (moodMixesStatus === 'ok' && moodMixes.length > 0) || moodMixesStatus === 'needsRatings'
    if (!force && cached && (isFresh(moodMixesSyncedAt, HOME_FRESH_MS) || isOffline())) {
      if (moodMixesLoading) set({ moodMixesLoading: false })
      return
    }
    if (inflight.has('moodMixes')) {
      if (!force) return
      inflight.delete('moodMixes')
    }
    inflight.add('moodMixes')
    set({ moodMixesLoading: true })
    try {
      const r = await getMoodMixes({ count: 30, refresh: force })
      set({
        moodMixes: r.mixes,
        moodMixesStatus: r.status,
        forYouAnalysis: r.analysis ?? get().forYouAnalysis,
        moodMixesSyncedAt: Date.now(),
        moodMixesLoading: false,
      })
      saveSnapshot(config)
    } catch (e) {
      const msg = e instanceof Error ? e.message : ''
      set({
        moodMixesLoading: false,
        ...(emptyOk ? { moodMixesStatus: 'idle' as const, moodMixesSyncedAt: null } : {}),
        ...(/need a Navidrome server|Connect a music server/i.test(msg)
          ? { moodMixesStatus: 'unavailable' as const, moodMixes: [] }
          : {}),
      })
    } finally {
      inflight.delete('moodMixes')
    }
  },

  loadAlbums: async (config, opts) => {
    await restoreSnapshot(config)
    const sort = opts?.sort ?? get().albumSort
    const { albums, albumSort, albumsSyncedAt } = get()
    const cached = albums.length > 0 && sort === albumSort
    if (!opts?.force && cached && (isFresh(albumsSyncedAt, LIST_FRESH_MS) || isOffline())) return
    if (inflight.has('albums')) return
    inflight.add('albums')

    set({ albumsLoading: !cached, error: null, albumSort: sort })
    try {
      const list = await getAlbumList2(config, sort as AlbumListType, 300)
      set({ albums: list, albumsLoading: false, albumsSyncedAt: Date.now() })
      saveSnapshot(config)
    } catch (e) {
      set({ albumsLoading: false, error: cached ? null : loadError(e) })
    } finally {
      inflight.delete('albums')
    }
  },

  setAlbumSort: (sort, config) => {
    void get().loadAlbums(config, { force: true, sort })
  },

  loadArtists: async (config, opts) => {
    await restoreSnapshot(config)
    const { artists, artistsSyncedAt } = get()
    const cached = artists.length > 0
    if (!opts?.force && cached && (isFresh(artistsSyncedAt, LIST_FRESH_MS) || isOffline())) return
    if (inflight.has('artists')) return
    inflight.add('artists')

    set({ artistsLoading: !cached, error: null })
    try {
      const list = await getArtists(config)
      set({ artists: list, artistsLoading: false, artistsSyncedAt: Date.now() })
      saveSnapshot(config)
    } catch (e) {
      set({ artistsLoading: false, error: cached ? null : loadError(e) })
    } finally {
      inflight.delete('artists')
    }
  },

  loadPlaylists: async (config, opts) => {
    await restoreSnapshot(config)
    const { playlists, playlistsSyncedAt } = get()
    const cached = playlists.length > 0
    if (!opts?.force && cached && (isFresh(playlistsSyncedAt, PLAYLISTS_FRESH_MS) || isOffline())) {
      if (get().smartPlaylistsAvailable === null && !isOffline()) void get().loadPlaylistMeta(config)
      return
    }
    if (inflight.has('playlists')) return
    inflight.add('playlists')

    set({ playlistsLoading: !cached, error: null })
    void get().loadPlaylistMeta(config)
    try {
      const list = await getPlaylists(config)
      set({
        playlists: list,
        playlistsLoading: false,
        playlistsSyncedAt: Date.now(),
      })
      saveSnapshot(config)
    } catch (e) {
      set({ playlistsLoading: false, error: cached ? null : loadError(e) })
    } finally {
      inflight.delete('playlists')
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
    const current = get().detailAlbum?.id === id ? get().detailAlbum : null
    set({
      detailLoading: !current,
      detailAlbum: current,
      error: null,
      view: 'album',
      viewParam: id,
    })
    const stillHere = (want = id) => get().view === 'album' && get().viewParam === want
    let shown = Boolean(current)
    if (!shown) {
      const hit = await peekAlbum(config, id)
      if (hit && stillHere()) {
        set({ detailAlbum: hit.value, detailLoading: false })
        shown = true
      }
    }
    if (shown && (recentlyFetched(`album:${id}`) || isOffline())) return
    try {
      const album = await getAlbum(config, id)
      markFetched(`album:${id}`)
      if (!stillHere()) return
      if (!album) {
        // Tag-hash album ids drift after retag/rescan — heal from path-stable song ids.
        const healed = await healAlbumId(config, id)
        if (healed && stillHere()) {
          set({ viewParam: healed, detailAlbum: null, detailLoading: true, error: null })
          return get().loadAlbum(config, healed)
        }
        if (!stillHere()) return
        set({
          detailLoading: false,
          error: 'Album not found on the music server.',
        })
        return
      }
      set({ detailAlbum: album, detailLoading: false, error: null })
      useDownloadsStore.getState().syncCollection(config, 'album', id, album.song ?? [], {
        name: album.name,
        subtitle: album.artist,
        coverArt: album.coverArt || album.id,
      })
    } catch (e) {
      if (!stillHere()) return
      if (shown) {
        set({ detailLoading: false })
        return
      }
      const msg = loadError(e)
      if (isNotFoundError(msg) && !isOffline()) {
        const healed = await healAlbumId(config, id)
        if (healed && stillHere()) {
          set({ viewParam: healed, detailAlbum: null, detailLoading: true, error: null })
          return get().loadAlbum(config, healed)
        }
        if (!stillHere()) return
      }
      set({
        detailLoading: false,
        error: msg.includes('JSON')
          ? `Could not load album (${msg}). If this keeps happening, re-save your server settings / service token.`
          : msg,
      })
    }
  },

  loadArtist: async (config, id) => {
    const current = get().detailArtist?.id === id ? get().detailArtist : null
    set({
      detailLoading: !current,
      detailArtist: current,
      artistTopSongs: current ? get().artistTopSongs : [],
      artistPopularTracks: current ? get().artistPopularTracks : [],
      error: null,
      view: 'artist',
      viewParam: id,
    })
    const stillHere = () => get().view === 'artist' && get().viewParam === id
    const applyPopular = (tracks: PopularTrack[]) => {
      const owned = tracks.map((t) => t.song).filter((s): s is Song => Boolean(s?.id))
      set({ artistPopularTracks: tracks, artistTopSongs: owned })
    }
    const loadTopSongs = (name: string) => {
      void getArtistPopularTracks(name, 10)
        .then((res) => {
          if (!stillHere()) return
          if (res.tracks.length) {
            applyPopular(res.tracks)
            return
          }
          // Empty Deezer + empty local — try Subsonic getTopSongs (Navidrome Last.fm etc.)
          return getTopSongs(config, name, 10).then((songs) => {
            if (!stillHere()) return
            set({
              artistTopSongs: songs,
              artistPopularTracks: songs.map((song, i) => ({
                rank: i + 1,
                title: song.title,
                album: song.album,
                artist: song.artist || name,
                duration: song.duration,
                song,
              })),
            })
          })
        })
        .catch(() => {
          void getTopSongs(config, name, 10)
            .then((songs) => {
              if (!stillHere()) return
              set({
                artistTopSongs: songs,
                artistPopularTracks: songs.map((song, i) => ({
                  rank: i + 1,
                  title: song.title,
                  album: song.album,
                  artist: song.artist || name,
                  duration: song.duration,
                  song,
                })),
              })
            })
            .catch(() => {})
        })
    }
    let shown = Boolean(current)
    let popularRequested = false
    const ensurePopular = (name?: string | null) => {
      if (!name || popularRequested || isOffline()) return
      if (get().artistPopularTracks.length > 0 && get().detailArtist?.id === id) {
        popularRequested = true
        return
      }
      popularRequested = true
      loadTopSongs(name)
    }
    if (shown) ensurePopular(current?.name)
    if (!shown) {
      const hit = await peekArtist(config, id)
      if (hit && stillHere()) {
        set({ detailArtist: hit.value, detailLoading: false })
        ensurePopular(hit.value.name)
        shown = true
      }
    }
    if (shown && (recentlyFetched(`artist:${id}`) || isOffline())) return
    try {
      const artist = await getArtist(config, id)
      markFetched(`artist:${id}`)
      if (!stillHere()) return
      if (!artist) {
        const healed = await healArtistId(config, id)
        if (healed && stillHere()) {
          set({
            viewParam: healed,
            detailArtist: null,
            artistTopSongs: [],
            artistPopularTracks: [],
            detailLoading: true,
            error: null,
          })
          return get().loadArtist(config, healed)
        }
        if (!stillHere()) return
        set({
          detailArtist: null,
          detailLoading: false,
          error: 'Artist not found on the music server.',
        })
        return
      }
      set({ detailArtist: artist, detailLoading: false, error: null })
      ensurePopular(artist.name)
    } catch (e) {
      if (!stillHere()) return
      if (shown) {
        set({ detailLoading: false })
        return
      }
      const msg = loadError(e)
      if (isNotFoundError(msg) && !isOffline()) {
        const healed = await healArtistId(config, id)
        if (healed && stillHere()) {
          set({
            viewParam: healed,
            detailArtist: null,
            artistTopSongs: [],
            artistPopularTracks: [],
            detailLoading: true,
            error: null,
          })
          return get().loadArtist(config, healed)
        }
        if (!stillHere()) return
      }
      set({ detailLoading: false, error: msg })
    }
  },

  loadPlaylist: async (config, id) => {
    const current = get().detailPlaylist?.id === id ? get().detailPlaylist : null
    set({
      detailLoading: !current,
      detailPlaylist: current,
      error: null,
      view: 'playlist',
      viewParam: id,
    })
    const stillHere = () => get().view === 'playlist' && get().viewParam === id
    let shown = Boolean(current)
    if (!shown) {
      const hit = await peekPlaylist(config, id)
      if (hit && stillHere()) {
        set({ detailPlaylist: hit.value, detailLoading: false })
        shown = true
      }
    }
    // Playlists are edited in-app and reloaded right after, so always revalidate
    if (shown && isOffline()) return
    try {
      const playlist = await getPlaylist(config, id)
      if (!stillHere()) return
      set({ detailPlaylist: playlist ?? null, detailLoading: false })
      if (playlist) {
        // Defer download sync on huge smart playlists so first paint isn't
        // competing with 1k+ song rows (see SongTable progressive render).
        const entry = playlist.entry ?? []
        const sync = () =>
          useDownloadsStore.getState().syncCollection(config, 'playlist', id, entry, {
            name: playlist.name,
            subtitle: playlist.comment,
            coverArt: playlist.coverArt || playlist.id,
          })
        if (entry.length > 250) window.setTimeout(sync, 750)
        else sync()
      }
      // getPlaylist re-evaluates smart playlists, so read the fresh refresh time after it
      if (get().smartPlaylistsAvailable && !isLocalLibrary(config)) {
        void getNavidromePlaylist(id)
          .then((meta) => get().setPlaylistMeta(meta))
          .catch(() => {})
      }
    } catch (e) {
      if (!stillHere()) return
      set({ detailLoading: false, error: shown ? null : loadError(e) })
    }
  },

  loadPlaylistMeta: async (config) => {
    // Direct mode has no Cirrus server to log in to Navidrome's native API for us
    if (isLocalLibrary(config) || isDirectMode()) {
      set({ smartPlaylistsAvailable: false, playlistMeta: {} })
      return
    }
    if (inflight.has('playlistMeta')) return
    inflight.add('playlistMeta')
    try {
      const list = await getNavidromePlaylists()
      set({
        playlistMeta: Object.fromEntries(list.map((p) => [p.id, p])),
        smartPlaylistsAvailable: true,
      })
      saveSnapshot(config)
    } catch (e) {
      const msg = e instanceof Error ? e.message : ''
      if (/need a Navidrome server|Connect a music server/i.test(msg)) {
        set({ smartPlaylistsAvailable: false, playlistMeta: {} })
      }
    } finally {
      inflight.delete('playlistMeta')
    }
  },

  setPlaylistMeta: (meta) =>
    set((s) => ({ playlistMeta: { ...s.playlistMeta, [meta.id]: meta } })),

  search: async (config, query) => {
    const gen = ++searchGen
    const stale = () => gen !== searchGen
    set({
      searchQuery: query,
      searchLoading: true,
      searchSuggestions: [],
      searchCorrectedQuery: null,
      view: 'search',
      error: null,
    })
    if (!query.trim()) {
      set({
        searchResults: { album: [], artist: [], song: [], playlist: [] },
        searchSuggestions: [],
        searchCorrectedQuery: null,
        searchLoading: false,
      })
      return
    }
    try {
      // Ensure playlists are warm for client-side name filter
      if (!get().playlists.length) {
        void get().loadPlaylists(config)
      }
      // Short prefixes need a wider net — Navidrome FTS can bury "Lemons"
      // under other lem* hits inside a 40-cap, or surface fuzzy "Le …" noise.
      const qLen = query.trim().length
      const count = qLen <= 3 ? 100 : 40
      const suggestPromise = fetchLibrarySuggest(query)
      let remote = await search3(config, query, count)
      if (stale()) return
      const st = get()
      const gatherLocal = (q: string) => {
        const localSongs = [
          ...useHistoryStore.getState().recentSongs,
          ...useLikedStore.getState().songs,
          ...downloadedSongs(),
        ].filter((s) => entityMatchesQuery('song', s, q))
        const localAlbums = st.albums.filter((a) => entityMatchesQuery('album', a, q))
        const localArtists = st.artists.filter((a) => entityMatchesQuery('artist', a, q))
        return { song: localSongs, album: localAlbums, artist: localArtists }
      }
      let matchQuery = query
      let correctedTo: string | null = null
      let suggestions = await suggestPromise
      if (stale()) return
      let r = mergeSearchResults(remote, gatherLocal(query))
      // Empty / weak hit → retry with top spellcheck rewrite
      // ("escatism" → "escapism", "tin toes" → "ten toes").
      const bestSongRank = (r.song ?? []).reduce(
        (best, s) => Math.min(best, matchRank(s.title, query, s.artist)),
        99,
      )
      if (suggestions[0] && (searchResultEmpty(r) || bestSongRank >= 8)) {
        const alt = suggestions[0]!
        const altRemote = await search3(config, alt, count).catch(() => remote)
        if (stale()) return
        const altMerged = mergeSearchResults(altRemote, gatherLocal(alt))
        if (!searchResultEmpty(altMerged)) {
          r = altMerged
          matchQuery = alt
          correctedTo = alt
        }
      }
      const playlistHits = (st.playlists.length
        ? st.playlists
        : await getPlaylists(config).catch(() => [] as Playlist[])
      )
        .filter((p) => entityMatchesQuery('playlist', p, matchQuery))
        .slice(0, 20)
      if (stale()) return
      // An exact / prefix name hit means the query wasn't a typo — no "Did you mean"
      // ("Money in the grave" must not offer "monty in the grave").
      if (!correctedTo) {
        const exactHit =
          (r.song ?? []).some((s) => matchRank(s.title, query, s.artist) <= 3) ||
          (r.album ?? []).some((a) => matchRank(a.name, query, a.artist) <= 3) ||
          (r.artist ?? []).some((a) => matchRank(a.name, query) <= 3)
        if (exactHit) suggestions = []
      }
      const playlists = (r.playlist?.length ? r.playlist : playlistHits).filter((p) =>
        entityMatchesQuery('playlist', p, matchQuery),
      )
      set({
        searchResults: {
          album: sortSearchHitsByMatch(
            r.album ?? [],
            (a) => matchRank(a.name, matchQuery, a.artist),
            (a) => a.playCount ?? a.songCount ?? 0,
          ),
          artist: sortSearchHitsByMatch(
            r.artist ?? [],
            (a) => matchRank(a.name, matchQuery),
            (a) => a.albumCount ?? 0,
          ),
          song: sortSearchHitsByMatch(
            r.song ?? [],
            (s) => matchRank(s.title, matchQuery, s.artist),
            (s) => s.playCount ?? 0,
          ),
          playlist: sortSearchHitsByMatch(
            playlists,
            (p) => matchRank(p.name, matchQuery),
            (p) => p.songCount ?? 0,
          ),
        },
        searchSuggestions: suggestions,
        searchCorrectedQuery: correctedTo,
        searchLoading: false,
      })
    } catch (e) {
      if (stale()) return
      if (isNetworkError(e)) {
        // Offline: token AND + spaceless so "skywalker" hits "Sky Walker"
        const st = get()
        set({
          searchResults: {
            song: sortSearchHitsByMatch(
              downloadedSongs()
                .filter((s) => matchesSpacelessTokens(s, query))
                .slice(0, 40),
              (s) => matchRank(s.title, query, s.artist),
              (s) => s.playCount ?? 0,
            ),
            album: sortSearchHitsByMatch(
              st.albums.filter((a) => matchesSpacelessTokens(a, query)).slice(0, 40),
              (a) => matchRank(a.name, query, a.artist),
              (a) => a.playCount ?? a.songCount ?? 0,
            ),
            artist: sortSearchHitsByMatch(
              st.artists.filter((a) => matchesSpacelessTokens(a, query)).slice(0, 40),
              (a) => matchRank(a.name, query),
              (a) => a.albumCount ?? 0,
            ),
            playlist: sortSearchHitsByMatch(
              st.playlists.filter((p) => matchesSpacelessTokens(p, query)).slice(0, 20),
              (p) => matchRank(p.name, query),
              (p) => p.songCount ?? 0,
            ),
          },
          searchSuggestions: [],
          searchCorrectedQuery: null,
          searchLoading: false,
          error: null,
        })
        return
      }
      set({ searchLoading: false, error: loadError(e) })
    }
  },

  loadGenres: async (config, opts) => {
    await restoreSnapshot(config)
    const { genres, genresSyncedAt } = get()
    const cached = genres.length > 0
    if (!opts?.force && cached && (isFresh(genresSyncedAt, LIST_FRESH_MS) || isOffline())) return
    if (inflight.has('genres')) return
    inflight.add('genres')

    set({ genresLoading: !cached, error: null })
    try {
      const list = await getGenres(config)
      set({ genres: list, genresLoading: false, genresSyncedAt: Date.now() })
      saveSnapshot(config)
    } catch (e) {
      set({ genresLoading: false, error: cached ? null : loadError(e) })
    } finally {
      inflight.delete('genres')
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
      saveSnapshot(config)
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

// A rated song leaves the unrated mixes; rediscover may keep rated tracks
onRatingSaved((config, id, rating) => {
  const st = useLibraryStore.getState()
  if (rating > 0) {
    const patch: Partial<LibraryState> = {}
    if (st.forYou.some((s) => s.id === id)) patch.forYou = st.forYou.filter((s) => s.id !== id)
    if (st.discover.some((s) => s.id === id)) patch.discover = st.discover.filter((s) => s.id !== id)
    if (st.dailyMixes.length) {
      patch.dailyMixes = st.dailyMixes.map((m) => ({
        ...m,
        songs: m.songs.filter((s) => s.id !== id),
      }))
    }
    // Mood mixes may keep rated songs (capped server-side at 60%) — leave them in place
    if (Object.keys(patch).length) {
      useLibraryStore.setState(patch)
      saveSnapshot(config)
    }
  }
  if (st.forYouStatus === 'unavailable' || isLocalLibrary(config) || isDirectMode()) return
  void noteRating(id, rating).catch(() => {})
})

function loadError(e: unknown): string {
  if (isNetworkError(e)) {
    return isOffline()
      ? "You're offline and this hasn't been saved on this device yet."
      : "Couldn't reach your music server."
  }
  return e instanceof Error ? e.message : String(e)
}

function isNotFoundError(msg: string): boolean {
  const m = msg.toLowerCase()
  return m.includes('not found') || m.includes('code 70') || m.includes('(70)')
}
