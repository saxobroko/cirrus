import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from 'react'
import { useShallow } from 'zustand/react/shallow'
import type { Artist, Playlist, Song } from '../api/types'
import { useLongPress } from '../lib/use-long-press'
import { useCoverWash } from '../lib/use-cover-wash'
import { openActionSheet } from '../stores/actionSheet'
import { useConfigStore } from '../stores/config'
import { useLibraryStore, type AlbumSortId } from '../stores/library'
import { usePlayerStore } from '../stores/player'
import { AlbumGrid } from './AlbumGrid'
import { AlbumRail, SongRail } from './HorizontalRail'
import { ForYouPage, ForYouRail } from './ForYouRail'
import {
  DailyMixPage,
  DailyMixesRail,
  MixPage,
  MixRail,
  MoodMixPage,
  MoodMixesRail,
  MoodsPage,
} from './MixRail'
import { RateSwipePage } from './RateSwipe'
import { MoreByArtistRow } from './MoreByArtistRow'
import { ArtistCredits } from './ArtistCredits'
import { SongTable } from './SongTable'
import { PopularTracksList } from './PopularTracksList'
import { CoverArt } from './CoverArt'
import { ExplicitBadge } from './ExplicitBadge'
import { isExplicit } from '../lib/explicit'
import { Setup } from './Setup'
import { PlaylistEditor } from './PlaylistEditor'
import { SmartPlaylistEditor } from './SmartPlaylistEditor'
import type { NavidromePlaylist } from '../api/navidrome'
import { describeRules } from '../lib/smart-rules'
import { LetterIndex, firstLetter } from './LetterIndex'
import { useProgressiveList } from '../lib/use-progressive-list'
import { SearchView } from './SearchView'
import { EmptyState } from './EmptyState'
import { analyzeLibraryHealth } from '../lib/library-health'
import {
  DEFAULT_HOME_SECTIONS,
  HOME_SECTION_LABELS,
  lyricsProvidersSummary,
  type HomeSectionConfig,
  type HomeSectionId,
} from '../stores/prefs'
import { formatDuration, formatRelativeTime } from '../lib/format'
import { useLikedStore } from '../stores/liked'
import { useAuthStore } from '../stores/auth'
import { useHistoryStore } from '../stores/history'
import { usePlaylistPlaysStore } from '../stores/playlistPlays'
import { usePlaylistPinsStore } from '../stores/playlistPins'
import { useSearchHistoryStore } from '../stores/searchHistory'
import { useSleepStore, type SleepMinutes } from '../stores/sleep'
import { useToastStore } from '../stores/toast'
import {
  deletePlaylist,
  getAlbum,
  getSimilarSongs2,
  getRandomSongs,
} from '../api/subsonic'
import {
  ACCENT_PRESETS,
  MOBILE_NAV_OPTIONS,
  type AccentId,
  type LyricsFollow,
  type MobileNavSlotId,
  type StartTab,
  type StreamQuality,
  usePrefsStore,
} from '../stores/prefs'
import { useEnrichmentStore } from '../stores/enrichment'
import { setConnectionMode, useConnectionStore } from '../lib/connection-mode'
import { remotePageUrl } from '../lib/presence-sync'
import { isNativeShell } from '../lib/api-base'
import {
  changePassword,
  deleteMyAccount,
  updateProfile,
} from '../api/account'
import { clearLyricsSessionCache } from '../lib/lyrics'
import { clearTranslationCache } from '../api/translate-lyrics'
import { LyricsProvidersSheet } from './LyricsProvidersSheet'
import { AdminPanel } from './AdminPanel'
import {
  CollectionDownloadButton,
  DownloadsView,
  OfflineBanner,
  OfflineSettingsCard,
} from './Downloads'
import { SyncLogCard } from './SyncLog'
import { CarPlayDiagnosticsCard } from './CarPlayDiagnosticsCard'
import { offlineSupported } from '../lib/offline-media'
import { LIKED_KEY } from '../stores/downloads'
import { ImportNavidrome } from './ImportNavidrome'
import { ListenBrainzStats } from './ListenBrainzStats'
import { ListenHistoryPage } from './ListenHistoryPage'
import { ListenHistorySettings } from './ListenHistorySettings'
import { LibraryTools } from './LibraryTools'
import { GetMusic } from './GetMusic'
import { GetMusicSettings } from './GetMusicSettings'
import { normalizeLbUser } from '../api/listenbrainz'
import { canGoBack, takeNavDirection, takeSkipPageAnim } from '../lib/nav-history'
import { clearSwipeBackStyles, useSwipeBack } from '../lib/use-swipe-back'
import {
  VOLUME_TRIM_MAX_DB,
  VOLUME_TRIM_MIN_DB,
  VOLUME_TRIM_STEP_DB,
  type ReplayGainMode,
} from '../lib/replay-gain'
import {
  IconPlay,
  IconSearch,
  IconChevronLeft,
  IconShuffle,
  IconPlus,
  IconPlusCircle,
  IconHeart,
  IconRadio,
  IconUser,
  IconSparkles,
  IconCirrusMark,
  IconLogout,
  IconShield,
  IconMoon,
  IconRefresh,
  IconTrash,
  IconPin,
  IconQueue,
  IconList,
  IconDisc,
  IconUsers,
  IconDownload,
  IconMusic,
  IconMore,
  IconChevronRight,
  IconSettings,
} from './Icons'
import { BottomSheet } from './BottomSheet'

type PlaylistSortId = 'updated' | 'played' | 'name'

function greetingForHour(h: number): string {
  if (h < 5) return 'Still up?'
  if (h < 12) return 'Good morning'
  if (h < 17) return 'Good afternoon'
  if (h < 22) return 'Good evening'
  return 'Good night'
}

const ALBUM_SORTS: { id: AlbumSortId; label: string }[] = [
  { id: 'alphabeticalByName', label: 'A–Z' },
  { id: 'newest', label: 'Newest' },
  { id: 'recent', label: 'Recently played' },
  { id: 'frequent', label: 'Most played' },
  { id: 'random', label: 'Random' },
  { id: 'starred', label: 'Starred' },
]

const SLEEP_OPTIONS: SleepMinutes[] = [0, 5, 15, 30, 45, 60, 90]

/** Pushed pages: header Back + edge swipe returns to the previous view. */
const NESTED_VIEWS = new Set([
  'album',
  'artist',
  'playlist',
  'genre',
  'forYou',
  'discover',
  'rateSwipe',
  'rediscoverSongs',
  'dailyMix',
  'moods',
  'moodMix',
  'listens',
  'libraryTools',
  'libraryHealth',
  'history',
  'getMusic',
  'getMusicSettings',
])

const REPLAY_GAIN_DB_STEPS = Array.from({ length: 31 }, (_, i) => 15 - i)

type SettingsTabId = 'account' | 'look' | 'playback' | 'device'

const SETTINGS_TABS: { id: SettingsTabId; label: string }[] = [
  { id: 'account', label: 'Account' },
  { id: 'look', label: 'Look' },
  { id: 'playback', label: 'Playback' },
  { id: 'device', label: 'Device' },
]

function formatDb(db: number): string {
  const n = Math.round(db * 10) / 10
  const body = Number.isInteger(n) ? String(n) : n.toFixed(1)
  return `${n > 0 ? '+' : ''}${body} dB`
}

export function MainView() {
  const server = useConfigStore((s) => s.server)
  const songPress = useLongPress<Song>((song) => openActionSheet({ kind: 'song', song }))
  const artistPress = useLongPress<Artist>((artist) => openActionSheet({ kind: 'artist', artist }))
  const playlistPress = useLongPress<Playlist>((playlist) =>
    openActionSheet({ kind: 'playlist', playlist }),
  )
  const {
    view,
    recentAlbums,
    recentAlbumsLoading,
    frequentAlbums,
    quickPicks,
    homeExtrasLoading,
    albums,
    albumsLoading,
    albumSort,
    artists,
    artistsLoading,
    playlists,
    playlistsLoading,
    genres,
    genresLoading,
    genreAlbums,
    genreName,
    starred,
    searchQuery,
    becauseSongs,
    becauseReason,
    deepCutSongs,
    deepCutReason,
    rediscoverAlbums,
    rediscoverReason,
    detailAlbum,
    detailArtist,
    artistTopSongs,
    artistPopularTracks,
    detailPlaylist,
    detailLoading,
    libraryStats,
    error,
    navigate,
    loadHome,
    loadAlbums,
    setAlbumSort,
    loadArtists,
    loadPlaylists,
    loadGenres,
    loadGenre,
    loadStarred,
    loadArtist,
    loadPlaylist,
    playlistMeta,
    smartPlaylistsAvailable,
    setPlaylistMeta,
    search,
    shuffleAll,
    // Shallow-compared snapshot: without this the whole page tree re-renders
    // on every store write (each background loader tick) — a real jank source.
  } = useLibraryStore(useShallow((s) => s))

  const playQueue = usePlayerStore((s) => s.playQueue)
  const playNext = usePlayerStore((s) => s.playNext)
  const appendToQueue = usePlayerStore((s) => s.appendToQueue)
  const setPlaying = usePlayerStore((s) => s.setPlaying)
  const startAutoplay = usePlayerStore((s) => s.startAutoplay)
  const autoplay = usePlayerStore((s) => s.autoplay)
  const toast = useToastStore((s) => s.show)
  const pushSearch = useSearchHistoryStore((s) => s.push)
  const [artistFilter, setArtistFilter] = useState('')
  const [albumFilter, setAlbumFilter] = useState('')
  const [gridCompact, setGridCompact] = useState(
    () => localStorage.getItem('cirrus-grid') === 'compact',
  )
  const likedSongs = useLikedStore((s) => s.songs)
  const likedLoading = useLikedStore((s) => s.loading)
  const hydrateLiked = useLikedStore((s) => s.hydrate)
  const historySongs = useHistoryStore((s) => s.recentSongs)
  const historyAlbums = useHistoryStore((s) => s.recentAlbums)
  const clearHistory = useHistoryStore((s) => s.clear)
  const sleepMinutes = useSleepStore((s) => s.minutes)
  const sleepEndsAt = useSleepStore((s) => s.endsAt)
  const setSleep = useSleepStore((s) => s.setSleep)
  const clearSleep = useSleepStore((s) => s.clear)
  const user = useAuthStore((s) => s.user)
  const logout = useAuthStore((s) => s.logout)
  const setUser = useAuthStore((s) => s.setUser)
  const prefs = usePrefsStore(useShallow((s) => s))
  const setEnrichmentEnabled = useEnrichmentStore((s) => s.setEnabled)
  const clearEnrichmentCache = useEnrichmentStore((s) => s.clearCache)
  const resetLocal = useConfigStore((s) => s.resetLocal)
  const clearServer = useConfigStore((s) => s.clearServer)
  const direct = useConnectionStore((s) => s.mode === 'direct')
  const greeting = useMemo(
    () => greetingForHour(new Date().getHours()),
    // recompute when home is focused is fine with view
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [view],
  )
  const displayName =
    prefs.displayName?.trim() ||
    user?.displayName ||
    user?.username ||
    server?.username ||
    ''
  const greetingLine = !displayName
    ? greeting
    : greeting.endsWith('?')
      ? `${greeting.slice(0, -1)}, ${displayName}?`
      : `${greeting}, ${displayName}`
  const [query, setQuery] = useState(searchQuery)
  const [showCreatePlaylist, setShowCreatePlaylist] = useState(false)
  const [smartEditor, setSmartEditor] = useState<{ existing: NavidromePlaylist | null } | null>(
    null,
  )
  const [playlistSort, setPlaylistSort] = useState<PlaylistSortId>(() => {
    const saved = localStorage.getItem('cirrus-playlist-sort')
    return saved === 'name' || saved === 'played' ? saved : 'updated'
  })
  const playlistPlays = usePlaylistPlaysStore((s) => s.plays)
  const pinnedPlaylistIds = usePlaylistPinsStore((s) => s.ids)
  const togglePlaylistPin = usePlaylistPinsStore((s) => s.toggle)
  const sortedPlaylists = useMemo(() => {
    const pinRank = new Map(pinnedPlaylistIds.map((id, i) => [id, i]))
    const list = [...playlists]
    const at = (p: Playlist) => {
      const meta = playlistMeta[p.id]
      return Math.max(
        Date.parse(p.changed || meta?.updatedAt || '') || 0,
        Date.parse(meta?.evaluatedAt || '') || 0,
      )
    }
    const bySort = (a: Playlist, b: Playlist) => {
      if (playlistSort === 'name') {
        return a.name.localeCompare(b.name, undefined, { sensitivity: 'base' })
      }
      if (playlistSort === 'played') {
        return (
          (playlistPlays[b.id]?.count ?? 0) - (playlistPlays[a.id]?.count ?? 0) ||
          (playlistPlays[b.id]?.lastAt ?? 0) - (playlistPlays[a.id]?.lastAt ?? 0) ||
          at(b) - at(a)
        )
      }
      return at(b) - at(a)
    }
    return list.sort((a, b) => {
      const ap = pinRank.has(a.id)
      const bp = pinRank.has(b.id)
      if (ap !== bp) return ap ? -1 : 1
      if (ap && bp) return (pinRank.get(a.id) ?? 0) - (pinRank.get(b.id) ?? 0)
      return bySort(a, b)
    })
  }, [playlists, playlistMeta, playlistSort, playlistPlays, pinnedPlaylistIds])
  const detailMeta = detailPlaylist ? playlistMeta[detailPlaylist.id] : undefined
  const detailWash = useCoverWash(
    view === 'album'
      ? detailAlbum?.coverArt || detailAlbum?.id
      : view === 'playlist'
        ? detailPlaylist?.coverArt || detailPlaylist?.id
        : null,
  )
  const playlistPlayOpts = detailPlaylist
    ? ({ source: 'playlist', sourceId: detailPlaylist.id, sourceLabel: detailPlaylist.name } as const)
    : undefined
  const washStyle = detailWash
    ? ({ '--detail-wash': detailWash } as CSSProperties)
    : undefined
  const detailRules = useMemo(() => {
    if (!detailMeta?.smart || !detailMeta.rules) return null
    const names = new Map(playlists.map((p) => [p.id, p.name]))
    return describeRules(detailMeta.rules, (id) => names.get(id))
  }, [detailMeta, playlists])
  const detailUpdated = (() => {
    if (!detailPlaylist) return ''
    // Navidrome bumps updatedAt on every smart re-evaluation, so it can't mean "rules edited"
    if (detailMeta?.smart) {
      const refreshed = formatRelativeTime(detailMeta.evaluatedAt || detailPlaylist.changed)
      return refreshed ? `Refreshed ${refreshed}` : ''
    }
    const changed = formatRelativeTime(detailPlaylist.changed || detailMeta?.updatedAt)
    return changed ? `Updated ${changed}` : ''
  })()
  const [addSongs, setAddSongs] = useState<Song[] | null>(null)
  const [pageAnim, setPageAnim] = useState<'forward' | 'back' | 'none'>('none')
  const prevViewRef = useRef(view)
  const paneRef = useRef<HTMLDivElement>(null)
  const headerRef = useRef<HTMLElement>(null)
  const goBackRef = useRef(() => {})
  const swipeBackEnabled =
    NESTED_VIEWS.has(view) || (view === 'settings' && canGoBack())
  useSwipeBack(paneRef, () => goBackRef.current(), swipeBackEnabled)
  useLayoutEffect(() => {
    const pane = paneRef.current
    const header = headerRef.current
    if (!pane || !header) return
    const sync = () =>
      pane.style.setProperty('--main-header-h', `${header.offsetHeight}px`)
    sync()
    const ro = new ResizeObserver(sync)
    ro.observe(header)
    return () => ro.disconnect()
  }, [view])
  const [displayNameDraft, setDisplayNameDraft] = useState(prefs.displayName)
  const [lbDraft, setLbDraft] = useState(prefs.listenbrainzUser)
  const [pwCurrent, setPwCurrent] = useState('')
  const [pwNew, setPwNew] = useState('')
  const [pwNew2, setPwNew2] = useState('')
  const [accountMsg, setAccountMsg] = useState<string | null>(null)
  const [accountErr, setAccountErr] = useState<string | null>(null)
  const [accountBusy, setAccountBusy] = useState(false)
  const [navSlotsOpen, setNavSlotsOpen] = useState(false)
  const [settingsTab, setSettingsTab] = useState<SettingsTabId>('account')
  const youName =
    prefs.displayName?.trim() || user?.displayName || user?.username || ''
  const youInitial = youName ? Array.from(youName)[0].toUpperCase() : ''
  const saveDisplayName = async () => {
    const next = displayNameDraft.trim()
    if (next === (prefs.displayName ?? '').trim() || accountBusy) return
    setAccountBusy(true)
    setAccountErr(null)
    setAccountMsg(null)
    try {
      prefs.setDisplayName(next)
      if (direct) {
        setAccountMsg('Display name saved on this device')
      } else {
        const { user: u } = await updateProfile(next)
        setUser(u)
        await prefs.pushToCloud()
        setAccountMsg('Profile saved to your account')
      }
    } catch (e) {
      setAccountErr(e instanceof Error ? e.message : String(e))
    } finally {
      setAccountBusy(false)
    }
  }
  const [customizeHome, setCustomizeHome] = useState(false)
  const [lyricsProvidersOpen, setLyricsProvidersOpen] = useState(false)
  const [albumFavOnly, setAlbumFavOnly] = useState(false)
  const [albumMissingArt, setAlbumMissingArt] = useState(false)
  const [albumYearSort, setAlbumYearSort] = useState(false)
  const historyEntries = useHistoryStore((s) => s.entries)
  const removeHistory = useHistoryStore((s) => s.remove)

  const homeSections = useMemo(() => {
    const list =
      prefs.homeSections?.length > 0
        ? prefs.homeSections
        : DEFAULT_HOME_SECTIONS
    return [...list].sort((a, b) => a.order - b.order)
  }, [prefs.homeSections])

  const filteredAlbums = useMemo(() => {
    let list = albums
    const f = albumFilter.trim().toLowerCase()
    if (f) {
      list = list.filter(
        (a) =>
          a.name?.toLowerCase().includes(f) ||
          a.artist?.toLowerCase().includes(f) ||
          a.genre?.toLowerCase().includes(f),
      )
    }
    if (albumFavOnly) list = list.filter((a) => Boolean(a.starred))
    if (albumMissingArt) list = list.filter((a) => !a.coverArt)
    if (albumYearSort) {
      list = [...list].sort((a, b) => (b.year ?? 0) - (a.year ?? 0))
    }
    return list
  }, [albums, albumFilter, albumFavOnly, albumMissingArt, albumYearSort])

  const healthReport = useMemo(
    () =>
      view === 'libraryHealth'
        ? analyzeLibraryHealth({ albums, artists, songs: likedSongs })
        : null,
    [view, albums, artists, likedSongs],
  )

  useEffect(() => {
    setDisplayNameDraft(prefs.displayName)
  }, [prefs.displayName])

  useEffect(() => {
    setLbDraft(prefs.listenbrainzUser)
  }, [prefs.listenbrainzUser])

  useEffect(() => {
    if (!server) return
    // Cached lists: no re-fetch / re-sort when flicking between tabs
    if (view === 'home') void loadHome(server)
    if (view === 'albums') void loadAlbums(server)
    if (view === 'artists') void loadArtists(server)
    if (view === 'playlists') void loadPlaylists(server)
    if (view === 'genres') void loadGenres(server)
    if (view === 'stars') {
      // Liked store already holds getStarred2's songs; only fetch when it has none
      if (!useLikedStore.getState().songs.length) void loadStarred(server)
      void hydrateLiked(server)
    }
  }, [
    view,
    server,
    loadHome,
    loadAlbums,
    loadArtists,
    loadPlaylists,
    loadGenres,
    loadStarred,
    hydrateLiked,
  ])

  // Directional page transitions (detail → list = back slide).
  // Layout effect so swipe-back can drop its transform before paint — clearing
  // earlier flashes the unswiped current page for a frame.
  useLayoutEffect(() => {
    const prev = prevViewRef.current
    prevViewRef.current = view
    if (prev === view) return
    if (takeSkipPageAnim()) {
      setPageAnim('none')
      // Pane was already slid off + hidden before navigate; just scrub leftovers
      clearSwipeBackStyles(paneRef.current)
      return
    }
    const historyDir = takeNavDirection()
    const detailViews = new Set([
      'album',
      'artist',
      'playlist',
      'genre',
      'forYou',
      'discover',
      'rediscoverSongs',
      'dailyMix',
      'moodMix',
      'listens',
      'libraryTools',
      'libraryHealth',
      'history',
      'getMusic',
      'getMusicSettings',
    ])
    const listViews = new Set([
      'albums',
      'artists',
      'playlists',
      'genres',
      'moods',
      'home',
      'stars',
      'search',
      'downloads',
      'stats',
      'settings',
    ])
    let dir: 'forward' | 'back' = 'forward'
    if (historyDir === 'back') dir = 'back'
    else if (detailViews.has(prev) && listViews.has(view)) dir = 'back'
    else if (listViews.has(prev) && detailViews.has(view)) dir = 'forward'
    else if (prev === 'libraryTools' && view === 'settings') dir = 'back'
    else if (prev === 'settings' || view === 'settings') dir = 'forward'
    setPageAnim(dir)
    const t = window.setTimeout(() => setPageAnim('none'), 720)
    return () => window.clearTimeout(t)
  }, [view])

  // NOTE: every hook must run before the `!server` guard below — an early
  // return above a hook crashes React the moment the server is cleared
  // ("Rendered fewer hooks than expected" → white screen on sign-out).
  const filteredArtists = useMemo(() => {
    const q = artistFilter.trim().toLowerCase()
    if (!q) return artists
    return artists.filter((a) => a.name.toLowerCase().includes(q))
  }, [artists, artistFilter])

  const artistLetters = useMemo(() => {
    const set = new Set(filteredArtists.map((a) => firstLetter(a.name)))
    return [...set].sort((a, b) => (a === '#' ? 1 : b === '#' ? -1 : a.localeCompare(b)))
  }, [filteredArtists])

  // 3k+ artist cards with CoverArt was leaving black placeholders / jetsam risk.
  const {
    visible: visibleArtists,
    hasMore: hasMoreArtists,
    sentinelRef: artistSentinelRef,
    ensureIndex: ensureArtistIndex,
  } = useProgressiveList(filteredArtists, 48, 48)

  if (!server) return null

  const onSearch = (e: React.FormEvent) => {
    e.preventDefault()
    const q = query.trim()
    if (q) pushSearch(q)
    void search(server, query)
  }

  const jumpToArtistLetter = (L: string) => {
    const idx = filteredArtists.findIndex((a) => firstLetter(a.name) === L)
    ensureArtistIndex(idx)
    // ensureIndex is async state — give the letter anchor a moment to mount.
    window.setTimeout(() => {
      document
        .getElementById(`artist-letter-${L}`)
        ?.scrollIntoView({ behavior: 'smooth', block: 'start' })
    }, 60)
  }

  const goBack = () => {
    if (canGoBack()) {
      window.history.back()
      return
    }
    if (view === 'libraryTools') {
      navigate('settings')
      return
    }
    if (view === 'genre') {
      navigate('genres')
      return
    }
    if (view === 'rateSwipe') {
      navigate('discover')
      return
    }
    if (view === 'moodMix') {
      navigate('moods')
      return
    }
    if (view === 'listens') {
      navigate('stats')
      return
    }
    if (view === 'getMusicSettings') {
      navigate('getMusic')
      return
    }
    if (view === 'getMusic') {
      navigate('settings')
      return
    }
    if (view === 'history' || view === 'libraryHealth' || view === 'settings') {
      navigate('home')
      return
    }
    navigate(
      view === 'album'
        ? 'albums'
        : view === 'artist'
          ? 'artists'
          : view === 'playlist'
            ? 'playlists'
            : 'home',
    )
  }
  goBackRef.current = goBack

  // Desktop: search lives in the header on every view (mobile keeps it on
  // Home/Search only — CSS hides `search-bar--persistent` on small screens).
  const searchIsPrimary = view === 'search' || view === 'home'
  const headerSearch = (
    <form
      className={`search-bar ${searchIsPrimary ? '' : 'search-bar--persistent'}`}
      onSubmit={onSearch}
    >
      <IconSearch size={16} />
      <input
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        placeholder="Search music"
        aria-label="Search music"
      />
      <kbd className="search-kbd" aria-hidden>⌘K</kbd>
    </form>
  )

  return (
    <div className="main-pane" ref={paneRef}>
      <header
        className={`main-header${view === 'search' ? ' main-header--search' : ''}`}
        ref={headerRef}
      >
        {(NESTED_VIEWS.has(view) || (view === 'settings' && canGoBack())) && (
          <button
            type="button"
            className="btn btn-ghost btn-sm back-btn"
            onClick={goBack}
          >
            <IconChevronLeft size={16} /> Back
          </button>
        )}
        {view === 'home' && (
          <div className="mobile-page-title mobile-page-title--home">
            <h1>
              {greetingLine}
            </h1>
          </div>
        )}
        {view === 'home' && (
          <div className="mobile-header-actions">
            <button
              type="button"
              className="glass-round desktop-only"
              onClick={() => void loadHome(server, { force: true })}
              aria-label="Refresh home"
              title="Refresh home"
            >
              <IconRefresh size={17} />
            </button>
            <button
              type="button"
              className={`glass-round ${autoplay ? 'on' : ''}`}
              onClick={() => void startAutoplay(server)}
              aria-label="Radio"
              title="Radio"
            >
              <IconRadio size={18} />
            </button>
            <button
              type="button"
              className="glass-round"
              onClick={async () => {
                const songs = await shuffleAll(server)
                if (songs.length) playQueue(songs, 0, { shuffle: true })
              }}
              aria-label="Shuffle all"
              title="Shuffle all"
            >
              <IconShuffle size={18} />
            </button>
            <button
              type="button"
              className="glass-round glass-round--accent"
              onClick={() => navigate('settings')}
              aria-label="Your account"
            >
              {(displayName || user?.username || '?').slice(0, 1).toUpperCase()}
            </button>
          </div>
        )}
        {view === 'albums' && (
          <div className="mobile-page-title">
            <h1>Albums</h1>
          </div>
        )}
        {view === 'artists' && (
          <div className="mobile-page-title">
            <h1>Artists</h1>
          </div>
        )}
        {view === 'playlists' && (
          <div className="mobile-page-title">
            <h1>Playlists</h1>
          </div>
        )}
        {view === 'playlists' && (
          <div className="mobile-header-actions">
            {smartPlaylistsAvailable && (
              <button
                type="button"
                className="glass-round"
                onClick={() => setSmartEditor({ existing: null })}
                aria-label="Smart playlist"
              >
                <IconSparkles size={18} />
              </button>
            )}
            <button
              type="button"
              className="glass-round glass-round--accent"
              onClick={() => setShowCreatePlaylist(true)}
              aria-label="New playlist"
            >
              <IconPlus size={18} />
            </button>
          </div>
        )}
        {view === 'search' && (
          <div className="mobile-page-title">
            <h1>Search</h1>
          </div>
        )}
        {view === 'search' && (
          <div className="mobile-header-actions">
            <button
              type="button"
              className="glass-round glass-round--accent"
              onClick={() => navigate('settings')}
              aria-label="Your account"
            >
              {(displayName || user?.username || '?').slice(0, 1).toUpperCase()}
            </button>
          </div>
        )}
        {view === 'stars' && (
          <div className="mobile-page-title">
            <h1>Liked</h1>
          </div>
        )}
        {view === 'history' && (
          <div className="mobile-page-title">
            <h1>History</h1>
          </div>
        )}
        {view === 'settings' && (
          <div className="mobile-page-title">
            <h1>You</h1>
          </div>
        )}
        {view === 'genres' && (
          <div className="mobile-page-title">
            <h1>Genres</h1>
          </div>
        )}
        {view === 'moods' && (
          <div className="mobile-page-title">
            <h1>Moods</h1>
          </div>
        )}
        {view === 'downloads' && (
          <div className="mobile-page-title">
            <h1>Downloads</h1>
          </div>
        )}
        {view === 'stats' && (
          <div className="mobile-page-title">
            <h1>Stats</h1>
          </div>
        )}
        {view === 'listens' && (
          <div className="mobile-page-title">
            <h1>Listens</h1>
          </div>
        )}
        {view === 'libraryTools' && (
          <div className="mobile-page-title">
            <h1>Library tools</h1>
          </div>
        )}
        {view === 'getMusic' && (
          <div className="mobile-page-title">
            <h1>Get music</h1>
          </div>
        )}
        {view === 'getMusicSettings' && (
          <div className="mobile-page-title">
            <h1>Get music settings</h1>
          </div>
        )}
        {view === 'libraryHealth' && (
          <div className="mobile-page-title">
            <h1>Library health</h1>
          </div>
        )}
        {headerSearch}
        {view === 'getMusic' && user?.isAdmin && (
          <div className="main-header-actions">
            <button
              type="button"
              className="glass-round"
              onClick={() => navigate('getMusicSettings')}
              aria-label="Get music settings"
              title="Get music settings"
            >
              <IconSettings size={18} />
            </button>
          </div>
        )}
      </header>

      <main className={`main-view page-anim page-anim--${pageAnim}`}>
      <OfflineBanner />

      {error && (
        <div className="alert alert-error" style={{ margin: '0 1.5rem 1rem' }}>
          {error}
        </div>
      )}

      {view === 'home' && (
        <div className="home-feed">
          <div className="section-title-row home-customize-row">
            <span className="muted">Your dashboard</span>
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={() => setCustomizeHome((v) => !v)}
            >
              {customizeHome ? 'Done' : 'Customize'}
            </button>
          </div>

          {customizeHome && (
            <div className="home-customizer">
              <p className="hint">Show, hide, and reorder home sections. Changes save automatically.</p>
              <ul className="home-customizer-list">
                {homeSections.map((sec, i) => (
                  <li key={sec.id} className="home-customizer-item">
                    <label className="home-customizer-vis">
                      <input
                        type="checkbox"
                        checked={sec.visible}
                        onChange={() => {
                          const next = homeSections.map((s) =>
                            s.id === sec.id ? { ...s, visible: !s.visible } : s,
                          )
                          prefs.setHomeSections(next)
                        }}
                      />
                      {HOME_SECTION_LABELS[sec.id as HomeSectionId] || sec.id}
                    </label>
                    <div className="home-customizer-ops">
                      {sec.id !== 'hero' && (
                        <select
                          value={sec.size}
                          onChange={(e) => {
                            const size = e.target.value as HomeSectionConfig['size']
                            prefs.setHomeSections(
                              homeSections.map((s) =>
                                s.id === sec.id ? { ...s, size } : s,
                              ),
                            )
                          }}
                          aria-label="Section size"
                        >
                          <option value="compact">Compact</option>
                          <option value="comfortable">Comfortable</option>
                          <option value="wide">Wide</option>
                        </select>
                      )}
                      <button
                        type="button"
                        className="btn btn-ghost btn-sm"
                        disabled={i === 0}
                        onClick={() => {
                          const next = [...homeSections]
                          ;[next[i - 1], next[i]] = [next[i], next[i - 1]]
                          prefs.setHomeSections(
                            next.map((s, order) => ({ ...s, order })),
                          )
                        }}
                      >
                        ↑
                      </button>
                      <button
                        type="button"
                        className="btn btn-ghost btn-sm"
                        disabled={i === homeSections.length - 1}
                        onClick={() => {
                          const next = [...homeSections]
                          ;[next[i], next[i + 1]] = [next[i + 1], next[i]]
                          prefs.setHomeSections(
                            next.map((s, order) => ({ ...s, order })),
                          )
                        }}
                      >
                        ↓
                      </button>
                    </div>
                  </li>
                ))}
              </ul>
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                onClick={() => prefs.resetHomeSections()}
              >
                Reset layout
              </button>
            </div>
          )}

          {homeSections
            .filter((s) => s.visible)
            .map((sec) => {
              const limit =
                sec.size === 'compact' ? 10 : sec.size === 'wide' ? 24 : 16
              if (sec.id === 'hero') {
                return (
                  <section key="hero" className="home-hero">
                    <div className={`home-tiles ${offlineSupported() ? 'home-tiles--5' : ''}`}>
                      <button type="button" className="home-tile" onClick={() => navigate('albums')}>
                        <IconDisc size={22} />
                        <span>Albums</span>
                      </button>
                      <button type="button" className="home-tile" onClick={() => navigate('artists')}>
                        <IconUsers size={22} />
                        <span>Artists</span>
                      </button>
                      <button type="button" className="home-tile" onClick={() => navigate('playlists')}>
                        <IconList size={22} />
                        <span>Playlists</span>
                      </button>
                      <button type="button" className="home-tile" onClick={() => navigate('stars')}>
                        <IconHeart size={22} filled />
                        <span>Liked</span>
                      </button>
                      {offlineSupported() && (
                        <button type="button" className="home-tile" onClick={() => navigate('downloads')}>
                          <IconDownload size={22} />
                          <span>Downloads</span>
                        </button>
                      )}
                    </div>
                    <div className="home-greeting">
                      <h1>
                        {greetingLine}
                      </h1>
                      <p>
                        Browse, queue, playlists, radio, and likes — your self-hosted
                        library, full power.
                      </p>
                    </div>
                    <div className="home-quick-actions">
                      <button
                        type="button"
                        className={`home-qa ${autoplay ? 'on' : ''}`}
                        onClick={() => void startAutoplay(server)}
                      >
                        <IconRadio size={20} />
                        <span>Radio</span>
                      </button>
                      <button
                        type="button"
                        className="home-qa"
                        onClick={async () => {
                          const songs = await shuffleAll(server)
                          if (songs.length) playQueue(songs, 0, { shuffle: true })
                        }}
                      >
                        <IconShuffle size={20} />
                        <span>Shuffle all</span>
                      </button>
                      <button
                        type="button"
                        className="home-qa"
                        onClick={() => navigate('stars')}
                      >
                        <IconHeart size={20} filled />
                        <span>Liked</span>
                      </button>
                      <button
                        type="button"
                        className="home-qa"
                        onClick={() => navigate('history')}
                      >
                        <IconList size={20} />
                        <span>History</span>
                      </button>
                      {offlineSupported() && (
                        <button
                          type="button"
                          className="home-qa"
                          onClick={() => navigate('downloads')}
                        >
                          <IconDownload size={20} />
                          <span>Downloads</span>
                        </button>
                      )}
                    </div>
                    <div className="home-stats">
                      <button type="button" className="home-stat" onClick={() => navigate('albums')}>
                        <strong>{libraryStats.albums || albums.length || '—'}</strong>
                        <span>Albums</span>
                      </button>
                      <button type="button" className="home-stat" onClick={() => navigate('artists')}>
                        <strong>{libraryStats.artists || artists.length || '—'}</strong>
                        <span>Artists</span>
                      </button>
                      <button type="button" className="home-stat" onClick={() => navigate('playlists')}>
                        <strong>{libraryStats.playlists || playlists.length || '—'}</strong>
                        <span>Playlists</span>
                      </button>
                      <button type="button" className="home-stat" onClick={() => navigate('genres')}>
                        <strong>{libraryStats.genres || genres.length || '—'}</strong>
                        <span>Genres</span>
                      </button>
                    </div>
                  </section>
                )
              }
              if (sec.id === 'jumpBackIn') {
                return (
                  <SongRail
                    key={sec.id}
                    size={sec.size}
                    title="Jump back in"
                    songs={historySongs.slice(0, limit)}
                  />
                )
              }
              if (sec.id === 'recentAlbums') {
                return (
                  <AlbumRail
                    key={sec.id}
                    size={sec.size}
                    title="Recent albums"
                    albums={historyAlbums.slice(0, limit)}
                  />
                )
              }
              if (sec.id === 'forYou') {
                return <ForYouRail key={sec.id} size={sec.size} limit={limit} />
              }
              if (sec.id === 'discover') {
                return <MixRail key={sec.id} kind="discover" size={sec.size} limit={limit} />
              }
              if (sec.id === 'dailyMixes') {
                return <DailyMixesRail key={sec.id} size={sec.size} />
              }
              if (sec.id === 'moodMixes') {
                return <MoodMixesRail key={sec.id} size={sec.size} />
              }
              if (sec.id === 'rediscoverSongs') {
                return (
                  <MixRail key={sec.id} kind="rediscoverSongs" size={sec.size} limit={limit} />
                )
              }
              if (sec.id === 'quickPicks') {
                return (
                  <SongRail
                    key={sec.id}
                    size={sec.size}
                    title="Quick picks"
                    songs={quickPicks.slice(0, limit)}
                    loading={homeExtrasLoading && quickPicks.length === 0}
                    action={
                      <button
                        type="button"
                        className="btn btn-ghost btn-sm"
                        onClick={() => void loadHome(server, { force: true })}
                      >
                        <IconRefresh size={14} />
                      </button>
                    }
                  />
                )
              }
              if (sec.id === 'becauseYouPlayed') {
                return (
                  <SongRail
                    key={sec.id}
                    size={sec.size}
                    title="Because you played…"
                    reason={becauseReason}
                    songs={becauseSongs.slice(0, limit)}
                    loading={homeExtrasLoading && becauseSongs.length === 0}
                  />
                )
              }
              if (sec.id === 'recentlyAdded') {
                return (
                  <AlbumRail
                    key={sec.id}
                    size={sec.size}
                    title="New in your library"
                    reason="Recently added to your server"
                    albums={recentAlbums.slice(0, limit)}
                    loading={recentAlbumsLoading}
                  />
                )
              }
              if (sec.id === 'heavyRotation') {
                return (
                  <AlbumRail
                    key={sec.id}
                    size={sec.size}
                    title="Heavy rotation"
                    reason="Most played on your server"
                    albums={frequentAlbums.slice(0, limit)}
                    loading={homeExtrasLoading && frequentAlbums.length === 0}
                  />
                )
              }
              if (sec.id === 'rediscover') {
                return (
                  <AlbumRail
                    key={sec.id}
                    size={sec.size}
                    title="Rediscover"
                    reason={rediscoverReason}
                    albums={rediscoverAlbums.slice(0, limit)}
                  />
                )
              }
              if (sec.id === 'deepCuts') {
                return (
                  <SongRail
                    key={sec.id}
                    size={sec.size}
                    title="Deep cuts"
                    reason={deepCutReason}
                    songs={deepCutSongs.slice(0, limit)}
                    loading={homeExtrasLoading && deepCutSongs.length === 0}
                  />
                )
              }
              if (sec.id === 'likes' && likedSongs.length > 0) {
                return (
                  <SongRail
                    key={sec.id}
                    size={sec.size}
                    title="Your likes"
                    songs={likedSongs.slice(0, limit)}
                  />
                )
              }
              return null
            })}
          <button
            type="button"
            className="home-customize-foot"
            onClick={() => {
              setCustomizeHome((v) => !v)
              document.querySelector('.main-view')?.scrollTo({ top: 0, behavior: 'smooth' })
            }}
          >
            {customizeHome ? 'Done customizing' : 'Customize home'}
          </button>
        </div>
      )}

      {view === 'albums' && (
        <>
          <div className="sort-chips">
            {ALBUM_SORTS.map((s) => (
              <button
                key={s.id}
                type="button"
                className={`library-chip ${albumSort === s.id ? 'on' : ''}`}
                onClick={() => setAlbumSort(s.id, server)}
              >
                {s.label}
              </button>
            ))}
            <span className="sort-chips-spacer" />
            <div className="grid-density desktop-only" role="group" aria-label="Grid density">
              <button
                type="button"
                className={`library-chip ${!gridCompact ? 'on' : ''}`}
                onClick={() => {
                  setGridCompact(false)
                  localStorage.setItem('cirrus-grid', 'cozy')
                }}
                title="Comfortable grid"
              >
                Cozy
              </button>
              <button
                type="button"
                className={`library-chip ${gridCompact ? 'on' : ''}`}
                onClick={() => {
                  setGridCompact(true)
                  localStorage.setItem('cirrus-grid', 'compact')
                }}
                title="Compact grid"
              >
                Dense
              </button>
            </div>
          </div>
          <div className="lib-filter-row">
            <form
              className="search-bar search-bar--inline"
              onSubmit={(e) => e.preventDefault()}
            >
              <IconSearch size={16} />
              <input
                value={albumFilter}
                onChange={(e) => setAlbumFilter(e.target.value)}
                placeholder="Filter albums…"
              />
            </form>
            <button
              type="button"
              className={`library-chip ${albumFavOnly ? 'on' : ''}`}
              onClick={() => setAlbumFavOnly((v) => !v)}
            >
              Favourites
            </button>
            <button
              type="button"
              className={`library-chip ${albumMissingArt ? 'on' : ''}`}
              onClick={() => setAlbumMissingArt((v) => !v)}
            >
              Missing art
            </button>
            <button
              type="button"
              className={`library-chip ${albumYearSort ? 'on' : ''}`}
              onClick={() => setAlbumYearSort((v) => !v)}
            >
              By year
            </button>
            <span className="lib-count">
              {filteredAlbums.length}
              {albumFilter || albumFavOnly || albumMissingArt
                ? ` / ${albums.length}`
                : ''}{' '}
              albums
            </span>
          </div>
          <AlbumGrid
            albums={filteredAlbums}
            title={ALBUM_SORTS.find((s) => s.id === albumSort)?.label || 'Albums'}
            loading={albumsLoading}
            compact={gridCompact}
          />
        </>
      )}

      {view === 'genres' && (
        <section className="content-section">
          <h2 className="section-title">Browse genres</h2>
          <p className="hint section-hint">
            Dive into your library the way you would in Navidrome — by genre.
          </p>
          {genresLoading && <div className="loading">Loading…</div>}
          <div className="genre-grid">
            {genres.map((g) => {
              const name = g.value
              if (!name) return null
              return (
                <button
                  key={name}
                  type="button"
                  className="genre-card"
                  onClick={() => void loadGenre(server, name)}
                >
                  <span className="genre-card-name">{name}</span>
                  <span className="genre-card-meta">
                    {g.albumCount != null ? `${g.albumCount} albums` : ''}
                    {g.songCount != null
                      ? `${g.albumCount != null ? ' · ' : ''}${g.songCount} tracks`
                      : ''}
                  </span>
                </button>
              )
            })}
            {!genresLoading && genres.length === 0 && (
              <div className="empty">No genres reported by your music server.</div>
            )}
          </div>
        </section>
      )}

      {view === 'genre' && (
        <AlbumGrid
          albums={genreAlbums}
          title={genreName || 'Genre'}
          loading={detailLoading}
        />
      )}

      {view === 'artists' && (
        <section className="content-section">
          <div className="section-title-row">
            <h2 className="section-title">Artists</h2>
            <span className="lib-count">{filteredArtists.length}</span>
          </div>
          <div className="lib-filter-row">
            <form
              className="search-bar search-bar--inline"
              onSubmit={(e) => e.preventDefault()}
            >
              <IconSearch size={16} />
              <input
                value={artistFilter}
                onChange={(e) => setArtistFilter(e.target.value)}
                placeholder="Filter artists…"
              />
            </form>
          </div>
          <LetterIndex letters={artistLetters} onJump={jumpToArtistLetter} />
          {artistsLoading && <div className="loading">Loading…</div>}
          <div className="artist-grid">
            {visibleArtists.map((a, idx) => {
              const L = firstLetter(a.name)
              const prevL =
                idx > 0 ? firstLetter(visibleArtists[idx - 1]!.name) : null
              const showLetter = L !== prevL
              return (
                <button
                  key={a.id}
                  type="button"
                  id={showLetter ? `artist-letter-${L}` : undefined}
                  className="artist-card"
                  onClick={() => loadArtist(server, a.id)}
                  {...artistPress(a)}
                >
                  <CoverArt
                    id={a.coverArt || a.id}
                    size={160}
                    className="artist-avatar"
                    alt={a.name}
                    fallbackLabel={a.name}
                  />
                  <div className="artist-name">{a.name}</div>
                  {a.albumCount != null && (
                    <div className="artist-meta">
                      {a.albumCount} album{a.albumCount === 1 ? '' : 's'}
                    </div>
                  )}
                </button>
              )
            })}
          </div>
          {hasMoreArtists && (
            <div ref={artistSentinelRef} className="album-grid-sentinel" aria-hidden />
          )}
          {!artistsLoading && filteredArtists.length === 0 && (
            <div className="empty empty--rich">
              <p>No artists match that filter.</p>
            </div>
          )}
        </section>
      )}

      {view === 'playlists' && (
        <section className="content-section playlists-root">
          <div className="section-title-row playlists-root-chrome">
            <h2 className="section-title">Playlists</h2>
            <div className="playlist-new-actions">
              {smartPlaylistsAvailable && (
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={() => setSmartEditor({ existing: null })}
                >
                  <IconSparkles size={14} /> Smart
                </button>
              )}
              <button
                type="button"
                className="btn btn-primary btn-sm"
                onClick={() => setShowCreatePlaylist(true)}
              >
                <IconPlus size={14} /> New playlist
              </button>
            </div>
          </div>
          <p className="hint section-hint playlists-root-chrome">
            Add tracks from any song list (⋯ menu → Add to playlist).
            {smartPlaylistsAvailable
              ? ' Smart playlists fill themselves from rules you set — loved tracks, play counts, genres, years and more.'
              : ''}
          </p>
          {playlists.length > 1 && (
            <div className="sort-chips playlist-sort">
              {(
                [
                  ['updated', 'Recently updated'],
                  ['played', 'Most played'],
                  ['name', 'A–Z'],
                ] as const
              ).map(([id, label]) => (
                <button
                  key={id}
                  type="button"
                  className={`library-chip ${playlistSort === id ? 'on' : ''}`}
                  onClick={() => {
                    setPlaylistSort(id)
                    localStorage.setItem('cirrus-playlist-sort', id)
                  }}
                >
                  {label}
                </button>
              ))}
            </div>
          )}
          {playlistsLoading && <div className="loading">Loading…</div>}
          <div className="playlist-list">
            {sortedPlaylists.map((p) => {
              const meta = playlistMeta[p.id]
              const smart = Boolean(meta?.smart)
              const pinned = pinnedPlaylistIds.includes(p.id)
              const updated = formatRelativeTime(
                smart ? meta?.evaluatedAt || p.changed : p.changed || meta?.updatedAt,
              )
              return (
              <div key={p.id} className={`playlist-row-wrap${pinned ? ' is-pinned' : ''}`}>
                <button
                  type="button"
                  className="playlist-row"
                  onClick={() => loadPlaylist(server, p.id)}
                  {...playlistPress(p)}
                >
                  <CoverArt id={p.coverArt || p.id} size={120} className="playlist-cover" />
                  <div className="playlist-row-text">
                    <div className="playlist-name">
                      {pinned && (
                        <span className="playlist-pin-badge" title="Pinned">
                          <IconPin size={12} filled />
                        </span>
                      )}
                      {smart && (
                        <span className="playlist-smart-badge" title="Smart playlist">
                          <IconSparkles size={12} />
                        </span>
                      )}
                      {p.name}
                    </div>
                    <div className="playlist-meta">
                      {p.songCount ?? 0} songs
                      {p.duration != null ? ` · ${formatDuration(p.duration)}` : ''}
                    </div>
                    {playlistSort === 'played' ? (
                      <div className="playlist-updated">
                        {playlistPlays[p.id]?.count
                          ? `${playlistPlays[p.id].count} play${playlistPlays[p.id].count === 1 ? '' : 's'} · last ${formatRelativeTime(new Date(playlistPlays[p.id].lastAt).toISOString())}`
                          : 'Not played yet'}
                      </div>
                    ) : (
                      updated && (
                        <div className="playlist-updated">
                          {smart ? 'Refreshed' : 'Updated'} {updated}
                        </div>
                      )
                    )}
                  </div>
                </button>
                <button
                  type="button"
                  className={`icon-btn playlist-pin touch-44${pinned ? ' on' : ''}`}
                  title={pinned ? 'Unpin playlist' : 'Pin playlist'}
                  aria-label={pinned ? 'Unpin playlist' : 'Pin playlist'}
                  aria-pressed={pinned}
                  onClick={(e) => {
                    e.stopPropagation()
                    togglePlaylistPin(p.id)
                    toast(pinned ? 'Unpinned' : 'Pinned to top')
                  }}
                >
                  <IconPin size={16} filled={pinned} />
                </button>
                <button
                  type="button"
                  className="icon-btn playlist-delete touch-44"
                  title="Delete playlist"
                  aria-label="Delete playlist"
                  onClick={async (e) => {
                    e.stopPropagation()
                    if (
                      !window.confirm(
                        `Delete playlist “${p.name}” on the music server?`,
                      )
                    ) {
                      return
                    }
                    try {
                      await deletePlaylist(server, p.id)
                      usePlaylistPlaysStore.getState().forget(p.id)
                      usePlaylistPinsStore.getState().forget(p.id)
                      toast('Playlist deleted')
                      void loadPlaylists(server, { force: true })
                    } catch (err) {
                      toast(err instanceof Error ? err.message : String(err))
                    }
                  }}
                >
                  <IconTrash size={16} />
                </button>
              </div>
              )
            })}
            {!playlistsLoading && playlists.length === 0 && (
              <div className="empty empty--rich">
                <p>No playlists yet.</p>
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  onClick={() => setShowCreatePlaylist(true)}
                >
                  Create your first playlist
                </button>
                {smartPlaylistsAvailable && (
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    onClick={() => setSmartEditor({ existing: null })}
                  >
                    <IconSparkles size={14} /> Or start a smart playlist
                  </button>
                )}
              </div>
            )}
          </div>
        </section>
      )}

      {view === 'stars' && (
        <section className="content-section">
          <div className="section-title-row">
            <h2 className="section-title section-title--page">
              <IconHeart size={22} filled /> Liked Songs
            </h2>
            {likedSongs.length > 0 && (
              <div className="detail-actions liked-actions">
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  onClick={() => playQueue(likedSongs, 0)}
                >
                  <IconPlay size={14} /> Play all
                </button>
                <CollectionDownloadButton
                  kind="liked"
                  id={LIKED_KEY}
                  name="Liked songs"
                  songs={likedSongs}
                  compact
                />
              </div>
            )}
          </div>
          <p className="hint section-hint">
            Heart any track in your library to add it here. Likes sync with Navidrome
            stars on your server.
          </p>
          {likedSongs.length > 0 ? (
            <SongTable
              songs={likedSongs}
              showAlbum
              numberByPosition
              numberOldestAtBottom
            />
          ) : detailLoading || likedLoading ? (
            <div className="loading">Loading…</div>
          ) : (
            <SongTable
              songs={starred.song}
              showAlbum
              numberByPosition
              numberOldestAtBottom
            />
          )}
          {!detailLoading &&
            !likedLoading &&
            !likedSongs.length &&
            !starred.song.length && (
              <div className="empty">
                No liked songs yet — press the heart on any track to save it here.
              </div>
            )}
        </section>
      )}

      {view === 'search' && (
        <SearchView query={query} onQueryChange={setQuery} />
      )}

      {view === 'downloads' && <DownloadsView />}

      {view === 'stats' && <ListenBrainzStats />}
      {view === 'listens' && <ListenHistoryPage />}

      {view === 'forYou' && <ForYouPage />}
      {view === 'discover' && <MixPage kind="discover" />}
      {view === 'rateSwipe' && <RateSwipePage />}
      {view === 'rediscoverSongs' && <MixPage kind="rediscoverSongs" />}
      {view === 'dailyMix' && <DailyMixPage />}
      {view === 'moods' && <MoodsPage />}
      {view === 'moodMix' && <MoodMixPage />}

      {view === 'libraryTools' && !direct && user?.isAdmin && <LibraryTools />}

      {view === 'getMusic' && !direct && <GetMusic />}

      {view === 'getMusicSettings' && !direct && user?.isAdmin && <GetMusicSettings />}

      {view === 'history' && (
        <section className="content-section">
          <div className="section-title-row">
            <h2 className="section-title section-title--page">Listening history</h2>
            {historyEntries.length > 0 && (
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                onClick={() => {
                  if (window.confirm('Clear listening history?')) clearHistory()
                }}
              >
                Clear all
              </button>
            )}
          </div>
          <p className="hint section-hint">
            Local to this device. Toggle privacy under You → Listening.{' '}
            <button type="button" className="linkish" onClick={() => navigate('stats')}>
              ListenBrainz stats
            </button>
          </p>
          {historyEntries.length === 0 ? (
            <EmptyState
              title="No history yet"
              body="Tracks you play will show up here with timestamps."
              primary={
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={() => navigate('albums')}
                >
                  Browse albums
                </button>
              }
            />
          ) : (
            <div className="history-list">
              {historyEntries.map((e) => (
                <div key={`${e.song.id}-${e.playedAt}`} className="history-row">
                  <button
                    type="button"
                    className="history-row-main"
                    onClick={() => {
                      playQueue([e.song], 0, {
                        source: 'manual',
                        sourceLabel: 'History',
                      })
                      if (e.positionSec && e.positionSec > 5) {
                        // Session restore path uses consumeRestoredTime — best effort
                        try {
                          sessionStorage.setItem(
                            'cirrus-resume-once',
                            JSON.stringify({
                              id: e.song.id,
                              t: e.positionSec,
                            }),
                          )
                        } catch {
                          /* ignore */
                        }
                      }
                    }}
                    {...songPress(e.song)}
                  >
                    <CoverArt
                      id={e.song.coverArt || e.song.albumId}
                      size={80}
                      className="history-cover"
                      alt=""
                    />
                    <div>
                      <div className="history-title">
                        {e.song.title}
                        {isExplicit(e.song) && (
                          <ExplicitBadge className="explicit-badge--sm" />
                        )}
                      </div>
                      <div className="history-sub">
                        {e.song.artist}
                        {e.positionSec
                          ? ` · resume ~${Math.floor(e.positionSec / 60)}:${String(
                              Math.floor(e.positionSec % 60),
                            ).padStart(2, '0')}`
                          : ''}
                      </div>
                      <div className="history-time muted">
                        {new Date(e.playedAt).toLocaleString()}
                      </div>
                    </div>
                  </button>
                  <button
                    type="button"
                    className="icon-btn"
                    title="Remove"
                    aria-label={`Remove ${e.song.title}`}
                    onClick={() => removeHistory(e.song.id)}
                  >
                    <IconTrash size={14} />
                  </button>
                </div>
              ))}
            </div>
          )}
        </section>
      )}

      {view === 'libraryHealth' && (
        <section className="content-section">
          <h2 className="section-title section-title--page">Library health</h2>
          <p className="hint section-hint">
            Client-side scan of loaded albums — missing art, duplicates, weak tags.
            Load Albums first for a fuller report.
          </p>
          {!healthReport || healthReport.totals.albums === 0 ? (
            <EmptyState
              title="No album data yet"
              body="Open Albums to load your library, then return here."
              primary={
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={() => {
                    navigate('albums')
                    if (server) void loadAlbums(server, { force: true })
                  }}
                >
                  Load albums
                </button>
              }
            />
          ) : (
            <>
              <div className="health-summary">
                <div className="home-stat">
                  <strong>{healthReport.totals.albums}</strong>
                  <span>Albums scanned</span>
                </div>
                <div className="home-stat">
                  <strong>{healthReport.totals.issues}</strong>
                  <span>Issues found</span>
                </div>
                <div className="home-stat">
                  <strong>{healthReport.missingArt.length}</strong>
                  <span>Missing art</span>
                </div>
                <div className="home-stat">
                  <strong>{healthReport.duplicates.length}</strong>
                  <span>Dupes listed</span>
                </div>
              </div>
              {(
                [
                  ['Missing artwork', healthReport.missingArt],
                  ['Possible duplicates', healthReport.duplicates],
                  ['Unknown artist', healthReport.unknownArtists],
                  ['Weak metadata', healthReport.weakMeta],
                ] as const
              ).map(([title, issues]) =>
                issues.length ? (
                  <div key={title} className="health-group">
                    <h3 className="subhead">
                      {title} · {issues.length}
                    </h3>
                    <ul className="health-list">
                      {issues.slice(0, 30).map((iss) => (
                        <li key={iss.id}>
                          <button
                            type="button"
                            className="linkish"
                            onClick={() => {
                              if (iss.albumId && server)
                                void useLibraryStore
                                  .getState()
                                  .loadAlbum(server, iss.albumId)
                            }}
                          >
                            {iss.title}
                          </button>
                          <span className="muted"> — {iss.detail}</span>
                        </li>
                      ))}
                    </ul>
                  </div>
                ) : null,
              )}
            </>
          )}
        </section>
      )}

      {view === 'album' && (
        <section
          className={`content-section detail ${detailWash ? 'detail--washed' : ''}`}
          style={washStyle}
        >
          {detailLoading && <div className="loading">Loading…</div>}
          {!detailLoading && !detailAlbum && (
            <EmptyState
              title="Album unavailable"
              body={
                error ||
                'This album link is out of date (library may have been retagged). Search for the album or open it from the song again.'
              }
              primary={
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  onClick={() => navigate('search')}
                >
                  Search library
                </button>
              }
            />
          )}
          {detailAlbum && (
            <>
              <div className="detail-hero">
                <CoverArt
                  album={detailAlbum}
                  id={detailAlbum.coverArt || detailAlbum.id}
                  size={600}
                  priority
                  className="detail-cover"
                  alt={detailAlbum.name}
                />
                <div className="detail-info">
                  <div className="detail-type">
                    Album{detailAlbum.year ? ` · ${detailAlbum.year}` : ''}
                  </div>
                  <h1>{detailAlbum.name}</h1>
                  <p className="detail-artist">
                    {detailAlbum.artist || detailAlbum.displayArtist ? (
                      <ArtistCredits
                        display={detailAlbum.displayArtist || detailAlbum.artist}
                        artists={detailAlbum.artists}
                        primaryId={detailAlbum.artistId}
                        primaryName={detailAlbum.artist}
                        linkClassName="linkish"
                      />
                    ) : null}
                  </p>
                  <p className="detail-meta">
                    {[
                      detailAlbum.songCount != null
                        ? `${detailAlbum.songCount} song${detailAlbum.songCount === 1 ? '' : 's'}`
                        : '',
                      detailAlbum.duration != null ? formatDuration(detailAlbum.duration) : '',
                    ]
                      .filter(Boolean)
                      .join(' · ')}
                  </p>
                  <div className="detail-actions">
                    <button
                      type="button"
                      className="btn btn-primary detail-act--play"
                      aria-label="Play"
                      onClick={() => {
                        const songs = detailAlbum.song ?? []
                        if (songs.length) playQueue(songs, 0)
                      }}
                    >
                      <IconPlay size={16} /> <span className="btn-label">Play</span>
                    </button>
                    <button
                      type="button"
                      className="btn btn-secondary detail-act--shuffle"
                      aria-label="Shuffle"
                      onClick={() => {
                        const songs = detailAlbum.song ?? []
                        if (!songs.length) return
                        const start = Math.floor(Math.random() * songs.length)
                        playQueue(songs, start, { shuffle: true })
                      }}
                    >
                      <IconShuffle size={16} /> <span className="btn-label">Shuffle</span>
                    </button>
                    <button
                      type="button"
                      className="btn btn-secondary detail-act--queue"
                      aria-label="Add to queue"
                      onClick={() => {
                        const songs = detailAlbum.song ?? []
                        if (songs.length) {
                          appendToQueue(songs)
                          toast('Album added to queue')
                        }
                      }}
                    >
                      <IconQueue size={16} /> <span className="btn-label">Queue</span>
                    </button>
                    <button
                      type="button"
                      className="btn btn-secondary detail-act--desktop"
                      onClick={() => {
                        const songs = detailAlbum.song ?? []
                        if (songs.length) {
                          playNext(songs)
                          toast('Playing next')
                        }
                      }}
                    >
                      Play next
                    </button>
                    <CollectionDownloadButton
                      kind="album"
                      id={detailAlbum.id}
                      name={detailAlbum.name}
                      subtitle={detailAlbum.artist}
                      coverArt={detailAlbum.coverArt || detailAlbum.id}
                      songs={detailAlbum.song ?? []}
                    />
                    <button
                      type="button"
                      className="btn btn-secondary detail-act--more"
                      aria-label="More"
                      onClick={() => openActionSheet({ kind: 'album', album: detailAlbum })}
                    >
                      <IconMore size={18} />
                    </button>
                  </div>
                </div>
              </div>
              <SongTable
                songs={detailAlbum.song ?? []}
                showAlbum={false}
                emptyMessage="This album has no playable tracks."
              />
              <MoreByArtistRow album={detailAlbum} />
            </>
          )}
        </section>
      )}

      {view === 'artist' && (
        <section className="content-section detail">
          {detailLoading && <div className="loading">Loading…</div>}
          {!detailLoading && !detailArtist && (
            <EmptyState
              title="Artist unavailable"
              body={
                error ||
                'This artist link is out of date (library may have been retagged). Search for the artist or open it from a song again.'
              }
              primary={
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  onClick={() => navigate('search')}
                >
                  Search library
                </button>
              }
            />
          )}
          {detailArtist && (
            <>
              <div className="detail-hero">
                <CoverArt
                  id={detailArtist.coverArt || detailArtist.id}
                  size={300}
                  priority
                  className="detail-cover artist-avatar"
                  alt={detailArtist.name}
                />
                <div className="detail-info">
                  <div className="detail-type">Artist</div>
                  <h1>{detailArtist.name}</h1>
                  <p className="detail-meta">
                    {detailArtist.albumCount != null
                      ? `${detailArtist.albumCount} albums`
                      : ''}
                  </p>
                  <div className="detail-actions">
                    <button
                      type="button"
                      className="btn btn-primary detail-act--play"
                      aria-label="Play"
                      onClick={async () => {
                        const albums = detailArtist.album ?? []
                        if (!albums.length) return
                        const first = await getAlbum(server, albums[0].id)
                        const songs = first?.song ?? []
                        if (songs.length) playQueue(songs, 0)
                        // Load remaining albums into queue after start
                        for (const al of albums.slice(1, 8)) {
                          try {
                            const full = await getAlbum(server, al.id)
                            if (full?.song?.length) appendToQueue(full.song)
                          } catch {
                            /* ignore */
                          }
                        }
                      }}
                    >
                      <IconPlay size={16} /> <span className="btn-label">Play</span>
                    </button>
                    <button
                      type="button"
                      className="btn btn-secondary detail-act--shuffle"
                      aria-label="Shuffle"
                      onClick={async () => {
                        const albums = detailArtist.album ?? []
                        const songs: Song[] = []
                        for (const al of albums.slice(0, 12)) {
                          try {
                            const full = await getAlbum(server, al.id)
                            if (full?.song) songs.push(...full.song)
                          } catch {
                            /* ignore */
                          }
                        }
                        if (songs.length) {
                          const start = Math.floor(Math.random() * songs.length)
                          playQueue(songs, start, { shuffle: true })
                        } else toast('Could not load songs for shuffle')
                      }}
                    >
                      <IconShuffle size={16} /> <span className="btn-label">Shuffle</span>
                    </button>
                    <button
                      type="button"
                      className="btn btn-secondary detail-act--queue"
                      aria-label="Artist radio"
                      onClick={async () => {
                        let similar = artistTopSongs[0]
                          ? await getSimilarSongs2(server, artistTopSongs[0].id, 40)
                          : []
                        if (!similar.length) similar = await getRandomSongs(server, 40)
                        if (similar.length) {
                          playQueue(similar, 0, { autoplay: true })
                          toast('Artist radio')
                        }
                      }}
                    >
                      <IconRadio size={16} /> <span className="btn-label">Radio</span>
                    </button>
                  </div>
                </div>
              </div>
              {artistPopularTracks.length > 0 && (
                <>
                  <h3 className="subhead">Popular tracks</h3>
                  <PopularTracksList tracks={artistPopularTracks} />
                </>
              )}
              <AlbumGrid albums={detailArtist.album ?? []} title="Albums" />
            </>
          )}
        </section>
      )}

      {view === 'playlist' && (
        <section
          className={`content-section detail ${detailWash ? 'detail--washed' : ''}`}
          style={washStyle}
        >
          {detailLoading && <div className="loading">Loading…</div>}
          {detailPlaylist && (
            <>
              <div className="detail-hero">
                <CoverArt
                  id={detailPlaylist.coverArt || detailPlaylist.id}
                  size={600}
                  priority
                  className="detail-cover"
                  alt={detailPlaylist.name}
                />
                <div className="detail-info">
                  <div className="detail-type">
                    {detailMeta?.smart ? (
                      <>
                        <IconSparkles size={12} /> Smart playlist
                      </>
                    ) : (
                      'Playlist'
                    )}
                  </div>
                  <h1>{detailPlaylist.name}</h1>
                  <p className="detail-meta">
                    {detailPlaylist.songCount ?? detailPlaylist.entry?.length ?? 0} songs
                    {detailPlaylist.duration != null
                      ? ` · ${formatDuration(detailPlaylist.duration)}`
                      : ''}
                  </p>
                  {detailUpdated && <p className="detail-updated">{detailUpdated}</p>}
                  {detailPlaylist.comment && (
                    <p className="detail-comment">{detailPlaylist.comment}</p>
                  )}
                  <div className="detail-actions">
                    <button
                      type="button"
                      className="btn btn-primary detail-act--play"
                      aria-label="Play"
                      onClick={() => {
                        const songs = detailPlaylist.entry ?? []
                        if (songs.length) playQueue(songs, 0, playlistPlayOpts)
                      }}
                    >
                      <IconPlay size={16} /> <span className="btn-label">Play</span>
                    </button>
                    <button
                      type="button"
                      className="btn btn-secondary detail-act--shuffle"
                      aria-label="Shuffle"
                      onClick={() => {
                        const songs = detailPlaylist.entry ?? []
                        if (songs.length) {
                          // Random start so Shuffle doesn't always open on #1
                          const start = Math.floor(Math.random() * songs.length)
                          playQueue(songs, start, {
                            ...playlistPlayOpts,
                            shuffle: true,
                          })
                        }
                      }}
                    >
                      <IconShuffle size={16} /> <span className="btn-label">Shuffle</span>
                    </button>
                    {detailMeta?.smart ? (
                      <button
                        type="button"
                        className="btn btn-secondary detail-act--edit"
                        aria-label="Edit rules"
                        onClick={() => setSmartEditor({ existing: detailMeta })}
                      >
                        <IconSparkles size={16} /> <span className="btn-label">Edit rules</span>
                      </button>
                    ) : detailMeta?.sync || detailPlaylist.readonly ? null : (
                      <button
                        type="button"
                        className="btn btn-secondary detail-act--edit"
                        aria-label="Add songs"
                        onClick={() => setAddSongs([])}
                      >
                        <IconPlusCircle size={16} /> <span className="btn-label">Add songs</span>
                      </button>
                    )}
                    <button
                      type="button"
                      className="btn btn-secondary detail-act--desktop"
                      onClick={() => {
                        const songs = detailPlaylist.entry ?? []
                        if (songs.length) {
                          appendToQueue(songs)
                          toast('Playlist queued')
                        }
                      }}
                    >
                      <IconQueue size={16} /> Queue
                    </button>
                    <CollectionDownloadButton
                      kind="playlist"
                      id={detailPlaylist.id}
                      name={detailPlaylist.name}
                      subtitle={detailPlaylist.owner}
                      coverArt={detailPlaylist.coverArt || detailPlaylist.id}
                      songs={detailPlaylist.entry ?? []}
                    />
                    <button
                      type="button"
                      className="btn btn-secondary detail-act--more"
                      aria-label="More"
                      onClick={() => openActionSheet({ kind: 'playlist', playlist: detailPlaylist })}
                    >
                      <IconMore size={18} />
                    </button>
                  </div>
                </div>
              </div>
              {detailRules && (
                <div className="smart-rules-summary">
                  <div className="smart-rules-head">
                    Songs matching {detailRules.match === 'all' ? 'all' : 'any'} of
                  </div>
                  <ul>
                    {detailRules.conditions.map((c, i) => (
                      <li key={i}>{c}</li>
                    ))}
                  </ul>
                  {detailRules.extras.length > 0 && (
                    <div className="smart-rules-extras">
                      {detailRules.extras.map((x) => (
                        <span key={x}>{x}</span>
                      ))}
                    </div>
                  )}
                </div>
              )}
              <SongTable
                songs={detailPlaylist.entry ?? []}
                playOpts={playlistPlayOpts}
                numberByPosition
              />
            </>
          )}
        </section>
      )}

      {view === 'settings' && (
        <section className="content-section you-page">
          <div className="you-hero">
            <div className={`you-avatar ${youInitial ? 'you-avatar--initial' : ''}`}>
              {youInitial || <IconCirrusMark size={32} />}
            </div>
            <div>
              <h2 className="you-name">
                {prefs.displayName?.trim() ||
                  user?.displayName ||
                  user?.username ||
                  (direct ? 'Direct' : 'You')}
              </h2>
              <p className="you-sub">
                {direct ? (
                  'Navidrome on this device — no Cirrus account'
                ) : (
                  <>
                    @{user?.username}
                    {user?.isAdmin ? (
                      <span className="role-pill role-pill--admin"> admin</span>
                    ) : null}
                    {user?.createdAt
                      ? ` · member since ${new Date(user.createdAt).toLocaleDateString()}`
                      : ''}
                  </>
                )}
              </p>
            </div>
          </div>

          <nav className="settings-tabs" role="tablist" aria-label="Settings">
            {SETTINGS_TABS.map((tab) => (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={settingsTab === tab.id}
                className={`settings-tab ${settingsTab === tab.id ? 'on' : ''}`}
                onClick={() => setSettingsTab(tab.id)}
              >
                {tab.label}
              </button>
            ))}
          </nav>

          {settingsTab === 'account' && (
          <>
          {!direct && user?.isAdmin && <AdminPanel />}

          {!direct && (
            <div className="prefs-card">
              <div className="prefs-card-head">
                <IconDownload size={16} />
                <h3>Get music</h3>
              </div>
              <button
                type="button"
                className="prefs-row tools-job-row"
                onClick={() => navigate('getMusic')}
              >
                <div className="prefs-label">
                  <strong>Request songs, albums & artists</strong>
                  <span>Lidarr + Soulseek downloads, with live progress</span>
                </div>
                <IconChevronLeft size={16} style={{ transform: 'rotate(180deg)' }} />
              </button>
            </div>
          )}

          {!direct && user?.isAdmin && (
            <div className="prefs-card">
              <div className="prefs-card-head">
                <IconMusic size={16} />
                <h3>Admin · library tools</h3>
              </div>
              <button
                type="button"
                className="prefs-row tools-job-row"
                onClick={() => navigate('libraryTools')}
              >
                <div className="prefs-label">
                  <strong>Tag, organise & ReplayGain</strong>
                  <span>Run beets on the server&apos;s music folder</span>
                </div>
                <IconChevronLeft size={16} style={{ transform: 'rotate(180deg)' }} />
              </button>
            </div>
          )}

          {/* Why the Cirrus account exists */}
          {!direct && (
          <div className="prefs-card account-purpose">
            <div className="prefs-card-head">
              <IconShield size={16} />
              <h3>Your Cirrus account</h3>
            </div>
            <p className="account-purpose-lead">
              This isn&apos;t just a login wall — it&apos;s your private vault on this
              Cirrus instance. Other people on the same server never see your music
              library or settings.
            </p>
            <ul className="account-benefits">
              <li className={user?.hasServer || server ? 'on' : ''}>
                <strong>Music server credentials</strong>
                <span>Navidrome URL + password, encrypted at rest</span>
              </li>
              <li className={user?.hasServer || server ? 'on' : ''}>
                <strong>Zero Trust tokens</strong>
                <span>Cloudflare Access service tokens / JWT, restored on every device</span>
              </li>
              <li className={prefs.lastCloudSync ? 'on' : ''}>
                <strong>App preferences</strong>
                <span>Theme, stream quality, lyrics behaviour — synced to the cloud</span>
              </li>
              <li className="on">
                <strong>Cross-device restore</strong>
                <span>Sign in on phone or desktop and pick up where you left off</span>
              </li>
            </ul>
            <div className="account-sync-row">
              <div className="prefs-label">
                <strong>
                  Cloud sync{' '}
                  <span className={`sync-pill sync-pill--${prefs.syncStatus}`}>
                    {prefs.syncStatus === 'syncing'
                      ? 'Syncing…'
                      : prefs.syncStatus === 'ok'
                        ? 'Up to date'
                        : prefs.syncStatus === 'error'
                          ? 'Error'
                          : 'Local'}
                  </span>
                </strong>
                <span>
                  {prefs.lastCloudSync
                    ? `Last synced ${new Date(prefs.lastCloudSync).toLocaleString()}`
                    : 'Not synced yet — changes save to this device and your account'}
                  {prefs.syncError ? ` · ${prefs.syncError}` : ''}
                </span>
              </div>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                disabled={prefs.syncStatus === 'syncing'}
                onClick={() => void prefs.pushToCloud()}
              >
                Sync now
              </button>
            </div>
          </div>
          )}

          <div className="prefs-card">
            <div className="prefs-card-head">
              <IconUser size={16} />
              <h3>Profile</h3>
            </div>
            <label className="field">
              <span>Display name</span>
              <input
                value={displayNameDraft}
                onChange={(e) => setDisplayNameDraft(e.target.value)}
                onBlur={() => void saveDisplayName()}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') e.currentTarget.blur()
                }}
                enterKeyHint="done"
                placeholder={user?.username || 'Your name'}
                maxLength={64}
              />
            </label>

            {!direct && (
            <>
            <div className="prefs-divider" />
            <p className="prefs-mini-title">Change password</p>
            <label className="field">
              <span>Current password</span>
              <input
                type="password"
                value={pwCurrent}
                onChange={(e) => setPwCurrent(e.target.value)}
                autoComplete="current-password"
              />
            </label>
            <label className="field">
              <span>New password</span>
              <input
                type="password"
                value={pwNew}
                onChange={(e) => setPwNew(e.target.value)}
                autoComplete="new-password"
              />
            </label>
            <label className="field">
              <span>Confirm new password</span>
              <input
                type="password"
                value={pwNew2}
                onChange={(e) => setPwNew2(e.target.value)}
                autoComplete="new-password"
              />
            </label>
            <div className="prefs-actions">
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                disabled={accountBusy || !pwCurrent || !pwNew}
                onClick={async () => {
                  setAccountBusy(true)
                  setAccountErr(null)
                  setAccountMsg(null)
                  try {
                    if (pwNew.length < 8) throw new Error('New password must be 8+ characters')
                    if (pwNew !== pwNew2) throw new Error('New passwords do not match')
                    await changePassword(pwCurrent, pwNew)
                    setPwCurrent('')
                    setPwNew('')
                    setPwNew2('')
                    setAccountMsg('Password updated')
                  } catch (e) {
                    setAccountErr(e instanceof Error ? e.message : String(e))
                  } finally {
                    setAccountBusy(false)
                  }
                }}
              >
                Update password
              </button>
            </div>
            </>
            )}
            {accountMsg && <div className="alert alert-success">{accountMsg}</div>}
            {accountErr && <div className="alert alert-error">{accountErr}</div>}
          </div>
          </>
          )}

          {settingsTab === 'look' && (
          <div className="prefs-card">
            <div className="prefs-card-head">
              <IconSparkles size={16} />
              <h3>Look & feel</h3>
            </div>

            <div className="prefs-row">
              <div className="prefs-label">
                <strong>Accent colour</strong>
                <span>Brand tint across buttons and highlights</span>
              </div>
              <div className="accent-swatches">
                {(Object.keys(ACCENT_PRESETS) as AccentId[]).map((id) => (
                  <button
                    key={id}
                    type="button"
                    className={`accent-swatch ${prefs.accent === id ? 'on' : ''}`}
                    style={{ background: ACCENT_PRESETS[id].accent }}
                    title={ACCENT_PRESETS[id].label}
                    aria-label={ACCENT_PRESETS[id].label}
                    onClick={() => prefs.setAccent(id)}
                    disabled={prefs.dynamicTheme}
                  />
                ))}
              </div>
            </div>

            <label className="prefs-toggle">
              <div className="prefs-label">
                <strong>Dynamic cover theme</strong>
                <span>
                  Tint the app background and accents from the now-playing
                  cover art
                </span>
              </div>
              <input
                type="checkbox"
                checked={prefs.dynamicTheme}
                onChange={(e) => prefs.setDynamicTheme(e.target.checked)}
              />
            </label>

            <div className="prefs-row">
              <div className="prefs-label">
                <strong>Start tab</strong>
                <span>Where Cirrus opens after launch</span>
              </div>
              <select
                className="prefs-select"
                value={prefs.startTab}
                onChange={(e) => prefs.setStartTab(e.target.value as StartTab)}
              >
                <option value="home">Home</option>
                <option value="albums">Albums</option>
                <option value="stars">Liked</option>
              </select>
            </div>

            <button
              type="button"
              className="prefs-row prefs-row--button"
              onClick={() => setNavSlotsOpen(true)}
            >
              <div className="prefs-label">
                <strong>Tab bar</strong>
                <span>
                  {prefs.mobileNavSlots
                    .map((slot) => MOBILE_NAV_OPTIONS.find((o) => o.id === slot)?.label ?? slot)
                    .join(' · ')}
                </span>
              </div>
              <span className="prefs-tab-preview" aria-hidden>
                {prefs.mobileNavSlots.map((slot, i) => (
                  <i key={`${slot}-${i}`} className={i === 0 ? 'on' : ''} />
                ))}
              </span>
              <IconChevronRight size={16} className="prefs-chevron" />
            </button>
            <BottomSheet
              open={navSlotsOpen}
              onClose={() => setNavSlotsOpen(false)}
              title="Tab bar"
              fit
            >
              <div className="prefs-nav-sheet">
                <div className="prefs-nav-preview" aria-hidden>
                  {prefs.mobileNavSlots.map((slot, i) => (
                    <span key={`${slot}-${i}`} className={i === 0 ? 'on' : ''}>
                      {MOBILE_NAV_OPTIONS.find((o) => o.id === slot)?.label ?? slot}
                    </span>
                  ))}
                </div>
                <p className="prefs-nav-hint">Choose 3–5 pages for the bottom tab bar.</p>
              <div className="prefs-nav-slots">
                {prefs.mobileNavSlots.map((slot, index) => (
                  <label key={`nav-slot-${index}`} className="prefs-nav-slot">
                    <span className="muted">Slot {index + 1}</span>
                    <select
                      className="prefs-select"
                      value={slot}
                      onChange={(e) => {
                        const next = [...prefs.mobileNavSlots] as MobileNavSlotId[]
                        next[index] = e.target.value as MobileNavSlotId
                        prefs.setMobileNavSlots(next)
                      }}
                    >
                      {MOBILE_NAV_OPTIONS.map((opt) => (
                        <option key={opt.id} value={opt.id}>
                          {opt.label}
                        </option>
                      ))}
                    </select>
                  </label>
                ))}
              </div>
              <div className="prefs-nav-actions">
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  disabled={prefs.mobileNavSlots.length >= 5}
                  onClick={() =>
                    prefs.setMobileNavSlots([
                      ...prefs.mobileNavSlots,
                      'home',
                    ] as MobileNavSlotId[])
                  }
                >
                  Add slot
                </button>
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  disabled={prefs.mobileNavSlots.length <= 3}
                  onClick={() =>
                    prefs.setMobileNavSlots(prefs.mobileNavSlots.slice(0, -1))
                  }
                >
                  Remove last
                </button>
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  onClick={() => prefs.resetMobileNavSlots()}
                >
                  Reset
                </button>
              </div>
              </div>
            </BottomSheet>

            <label className="prefs-toggle">
              <div className="prefs-label">
                <strong>Lively UI</strong>
                <span>
                  Blurred cover behind every page, Now Playing-style glass,
                  soft motion and press feedback
                </span>
              </div>
              <input
                type="checkbox"
                checked={prefs.livelyUi}
                onChange={(e) => prefs.setLivelyUi(e.target.checked)}
              />
            </label>

            <div className={`prefs-row prefs-row--stack ${!prefs.livelyUi ? 'prefs-row--dim' : ''}`}>
              <div className="prefs-label">
                <strong>Background blur</strong>
                <span>
                  Softness of the cover wash behind pages and Now Playing
                  {prefs.livelyUi ? '' : ' (turn on Lively UI to see it on every page)'}
                </span>
              </div>
              <div className="prefs-slider-row">
                <input
                  type="range"
                  className="prefs-slider"
                  min={0}
                  max={100}
                  step={5}
                  value={prefs.coverBlur}
                  aria-valuetext={`${prefs.coverBlur} pixels`}
                  onChange={(e) => prefs.setCoverBlur(Number(e.target.value))}
                />
                <span className="prefs-slider-value">{prefs.coverBlur}px</span>
              </div>
            </div>

            <div className={`prefs-row prefs-row--stack ${!prefs.livelyUi ? 'prefs-row--dim' : ''}`}>
              <div className="prefs-label">
                <strong>Background zoom</strong>
                <span>
                  How tightly the cover is cropped in the wash — higher zooms in
                </span>
              </div>
              <div className="prefs-slider-row">
                <input
                  type="range"
                  className="prefs-slider"
                  min={100}
                  max={250}
                  step={5}
                  value={prefs.coverZoom}
                  aria-valuetext={`${prefs.coverZoom} percent`}
                  onChange={(e) => prefs.setCoverZoom(Number(e.target.value))}
                />
                <span className="prefs-slider-value">{prefs.coverZoom}%</span>
              </div>
            </div>

            <label className="prefs-toggle">
              <div className="prefs-label">
                <strong>Reduce motion</strong>
                <span>Calmer transitions (accessibility)</span>
              </div>
              <input
                type="checkbox"
                checked={prefs.reduceMotion}
                onChange={(e) => prefs.setReduceMotion(e.target.checked)}
              />
            </label>

            <label className="prefs-toggle">
              <div className="prefs-label">
                <strong>Compact lists</strong>
                <span>Tighter song rows on small screens</span>
              </div>
              <input
                type="checkbox"
                checked={prefs.denseLists}
                onChange={(e) => prefs.setDenseLists(e.target.checked)}
              />
            </label>
          </div>
          )}

          {settingsTab === 'playback' && (
          <div className="prefs-card">
            <div className="prefs-card-head">
              <IconRadio size={16} />
              <h3>Playback & lyrics</h3>
            </div>

            <div className="prefs-row">
              <div className="prefs-label">
                <strong>Stream quality</strong>
                <span>
                  High/Medium start smoother on phones. On iPhone, Original is
                  delivered as MP3 320 off the home network (FLAC/Opus need that) —
                  turn on Lossless on LAN below for true originals at home.
                </span>
              </div>
              <select
                className="prefs-select"
                value={prefs.streamQuality}
                onChange={(e) =>
                  prefs.setStreamQuality(e.target.value as StreamQuality)
                }
              >
                <option value="high">High (320 kbps, recommended)</option>
                <option value="medium">Medium (160 kbps, fastest start)</option>
                <option value="raw">Original / FLAC (best quality)</option>
              </select>
            </div>

            <label className="prefs-toggle">
              <div className="prefs-label">
                <strong>Lossless on home network</strong>
                <span>
                  Stream original files (FLAC, untouched) while connected over LAN;
                  the quality above applies everywhere else. This is what makes
                  Original show as full quality on iPhone at home.
                </span>
              </div>
              <input
                type="checkbox"
                checked={prefs.losslessOnLan}
                onChange={(e) => prefs.setLosslessOnLan(e.target.checked)}
              />
            </label>

            <div className="prefs-row">
              <div className="prefs-label">
                <strong>Lyrics follow</strong>
                <span>Auto-scroll with the song, or only when you tap Follow</span>
              </div>
              <select
                className="prefs-select"
                value={prefs.lyricsFollow}
                onChange={(e) =>
                  prefs.setLyricsFollow(e.target.value as LyricsFollow)
                }
              >
                <option value="auto">Auto (until you scroll)</option>
                <option value="tap">Manual (tap Follow)</option>
              </select>
            </div>

            <label className="prefs-toggle">
              <div className="prefs-label">
                <strong>Translate lyrics</strong>
                <span>
                  Show a translation under each line in your device language.
                  Works offline from the app (no Cirrus server). Also available
                  as Translate in Now Playing.
                </span>
              </div>
              <input
                type="checkbox"
                checked={prefs.lyricsShowTranslation}
                onChange={(e) =>
                  prefs.setLyricsShowTranslation(e.target.checked)
                }
              />
            </label>

            <label className="prefs-toggle">
              <div className="prefs-label">
                <strong>Online covers & lyrics</strong>
                <span>Fill in art/lyrics only when the server has none</span>
              </div>
              <input
                type="checkbox"
                checked={prefs.enrichmentEnabled}
                onChange={(e) => {
                  prefs.setEnrichmentEnabled(e.target.checked)
                  setEnrichmentEnabled(e.target.checked)
                }}
              />
            </label>

            {!direct && (
              <div className="prefs-row prefs-row--stack">
                <div className="prefs-label">
                  <strong>Remote now playing</strong>
                  <span>
                    Open this URL on a TV or another screen to see live controls
                    and lyrics for the device that is playing.
                  </span>
                </div>
                <div className="remote-np-link-row">
                  <code className="remote-np-link">{remotePageUrl()}</code>
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    onClick={() => {
                      const url = remotePageUrl()
                      void navigator.clipboard?.writeText(url).then(
                        () => toast('Remote URL copied'),
                        () => {
                          window.open(url, '_blank', 'noopener')
                        },
                      )
                    }}
                  >
                    Copy
                  </button>
                  {!isNativeShell() && (
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm"
                      onClick={() => window.open(remotePageUrl(), '_blank', 'noopener')}
                    >
                      Open
                    </button>
                  )}
                </div>
              </div>
            )}

            <div className="prefs-row">
              <div className="prefs-label">
                <strong>LRCLIB server</strong>
                <span>
                  Optional self-hosted URL for the Self-hosted LRCLIB provider
                </span>
              </div>
              <input
                className="prefs-select"
                type="url"
                inputMode="url"
                autoComplete="off"
                spellCheck={false}
                placeholder="https://lyrics.example.com"
                value={prefs.lrclibBaseUrl}
                disabled={!prefs.enrichmentEnabled}
                onChange={(e) => prefs.setLrclibBaseUrl(e.target.value)}
                onBlur={(e) => {
                  prefs.setLrclibBaseUrl(e.target.value)
                  clearLyricsSessionCache()
                  clearTranslationCache()
                  clearEnrichmentCache()
                }}
              />
            </div>

            <button
              type="button"
              className="prefs-row lyrics-providers-row"
              onClick={() => setLyricsProvidersOpen(true)}
            >
              <div className="prefs-label">
                <strong>Lyrics providers</strong>
                <span>{lyricsProvidersSummary(prefs.lyricsProviders)}</span>
              </div>
              <IconChevronLeft size={16} style={{ transform: 'rotate(180deg)' }} />
            </button>
            <LyricsProvidersSheet
              open={lyricsProvidersOpen}
              onClose={() => setLyricsProvidersOpen(false)}
            />

            <h3 className="subhead" style={{ marginTop: '1.25rem' }}>
              Listening privacy
            </h3>
            <label className="prefs-toggle">
              <div className="prefs-label">
                <strong>Save listening history</strong>
                <span>Jump back in and History page on this device</span>
              </div>
              <input
                type="checkbox"
                checked={prefs.historyEnabled !== false}
                onChange={(e) => prefs.setHistoryEnabled(e.target.checked)}
              />
            </label>
            <label className="prefs-toggle">
              <div className="prefs-label">
                <strong>History influences recommendations</strong>
                <span>“Because you played” and Rediscover on Home</span>
              </div>
              <input
                type="checkbox"
                checked={prefs.historyInfluencesDiscover !== false}
                onChange={(e) =>
                  prefs.setHistoryInfluencesDiscover(e.target.checked)
                }
              />
            </label>
            <label className="prefs-toggle">
              <div className="prefs-label">
                <strong>Scrobble to server</strong>
                <span>Report plays to your server for play counts and listen history</span>
              </div>
              <input
                type="checkbox"
                checked={prefs.scrobbleEnabled !== false}
                onChange={(e) => prefs.setScrobbleEnabled(e.target.checked)}
              />
            </label>
            <div className="prefs-row">
              <div className="prefs-label">
                <strong>ListenBrainz username</strong>
                <span>
                  Pulls plays from other apps into your Cirrus history; Stats reads ListenBrainz
                  directly if Cirrus has none
                </span>
              </div>
              <div className="lb-prefs-field">
                <input
                  className="prefs-select"
                  autoCapitalize="none"
                  autoComplete="off"
                  autoCorrect="off"
                  spellCheck={false}
                  placeholder="username"
                  value={lbDraft}
                  onChange={(e) => setLbDraft(e.target.value)}
                  onBlur={(e) => {
                    const u = normalizeLbUser(e.target.value)
                    setLbDraft(u)
                    prefs.setListenbrainzUser(u)
                  }}
                />
                {prefs.listenbrainzUser && (
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    onClick={() => navigate('stats')}
                  >
                    Stats
                  </button>
                )}
              </div>
            </div>
            <ListenHistorySettings />

            <label className="prefs-toggle">
              <div className="prefs-label">
                <strong>Open now playing on play</strong>
                <span>Jump to the full player when a track starts</span>
              </div>
              <input
                type="checkbox"
                checked={prefs.openNowPlayingOnPlay}
                onChange={(e) => prefs.setOpenNowPlayingOnPlay(e.target.checked)}
              />
            </label>

            <label className="prefs-toggle">
              <div className="prefs-label">
                <strong>Confirm before replacing queue</strong>
                <span>
                  Ask when a song tap or Play would wipe what’s already queued
                </span>
              </div>
              <input
                type="checkbox"
                checked={prefs.confirmReplaceQueue !== false}
                onChange={(e) => prefs.setConfirmReplaceQueue(e.target.checked)}
              />
            </label>

            <label className="prefs-toggle">
              <div className="prefs-label">
                <strong>Keep screen awake</strong>
                <span>Prevent sleep while music is playing (supported browsers)</span>
              </div>
              <input
                type="checkbox"
                checked={prefs.keepAwake}
                onChange={(e) => prefs.setKeepAwake(e.target.checked)}
              />
            </label>

            <label className="prefs-toggle">
              <div className="prefs-label">
                <strong>Soft track transition</strong>
                <span>Gentle volume ease when changing songs</span>
              </div>
              <input
                type="checkbox"
                checked={prefs.softCrossfade}
                onChange={(e) => prefs.setSoftCrossfade(e.target.checked)}
              />
            </label>

            <div className="prefs-row prefs-row--stack">
              <div className="prefs-label">
                <strong>Volume trim</strong>
                <span>
                  Always-on boost or cut in tenths of a dB, even when ReplayGain is off
                </span>
              </div>
              <div className="prefs-slider-row">
                <input
                  type="range"
                  className="prefs-slider"
                  min={VOLUME_TRIM_MIN_DB}
                  max={VOLUME_TRIM_MAX_DB}
                  step={VOLUME_TRIM_STEP_DB}
                  value={prefs.volumeTrimDb ?? 0}
                  aria-valuetext={formatDb(prefs.volumeTrimDb ?? 0)}
                  onChange={(e) => prefs.setVolumeTrimDb(Number(e.target.value))}
                />
                <span className="prefs-slider-value">{formatDb(prefs.volumeTrimDb ?? 0)}</span>
              </div>
            </div>

            <div className="prefs-row">
              <div className="prefs-label">
                <strong>ReplayGain</strong>
                <span>
                  Even out loudness using ReplayGain tags. Auto uses album gain when an
                  album plays in order, track gain otherwise
                </span>
              </div>
              <select
                className="prefs-select"
                value={prefs.replayGainMode}
                onChange={(e) =>
                  prefs.setReplayGainMode(e.target.value as ReplayGainMode)
                }
              >
                <option value="off">Off</option>
                <option value="auto">Auto</option>
                <option value="track">Track</option>
                <option value="album">Album</option>
              </select>
            </div>

            {prefs.replayGainMode !== 'off' && (
              <>
                <div className="prefs-row">
                  <div className="prefs-label">
                    <strong>Pre-amp</strong>
                    <span>Added to the tag gain; peaks still prevent clipping</span>
                  </div>
                  <select
                    className="prefs-select"
                    value={prefs.replayGainPreamp}
                    onChange={(e) => prefs.setReplayGainPreamp(Number(e.target.value))}
                  >
                    {REPLAY_GAIN_DB_STEPS.map((db) => (
                      <option key={db} value={db}>
                        {formatDb(db)}
                      </option>
                    ))}
                  </select>
                </div>

                <div className="prefs-row">
                  <div className="prefs-label">
                    <strong>Untagged tracks</strong>
                    <span>Gain for songs without ReplayGain info</span>
                  </div>
                  <select
                    className="prefs-select"
                    value={prefs.replayGainFallback}
                    onChange={(e) => prefs.setReplayGainFallback(Number(e.target.value))}
                  >
                    {REPLAY_GAIN_DB_STEPS.map((db) => (
                      <option key={db} value={db}>
                        {formatDb(db)}
                      </option>
                    ))}
                  </select>
                </div>
              </>
            )}

            <div className="prefs-row">
              <div className="prefs-label">
                <strong>
                  <IconMoon size={14} style={{ verticalAlign: '-2px' }} /> Sleep timer
                </strong>
                <span>
                  {sleepEndsAt
                    ? `Pauses in about ${Math.max(1, Math.round((sleepEndsAt - Date.now()) / 60000))} min`
                    : 'Auto-pause after a set time'}
                </span>
              </div>
              <select
                className="prefs-select"
                value={sleepMinutes}
                onChange={(e) => {
                  const m = Number(e.target.value) as SleepMinutes
                  if (!m) clearSleep()
                  else
                    setSleep(m, () => {
                      setPlaying(false)
                    })
                }}
              >
                {SLEEP_OPTIONS.map((m) => (
                  <option key={m} value={m}>
                    {m === 0 ? 'Off' : `${m} minutes`}
                  </option>
                ))}
              </select>
            </div>
          </div>
          )}

          {settingsTab === 'device' && (
          <>
          <OfflineSettingsCard />

          <CarPlayDiagnosticsCard />

          <SyncLogCard />

          <div className="prefs-card">
            <div className="prefs-card-head">
              <IconCirrusMark size={16} />
              <h3>Data on this device</h3>
            </div>
            <p className="account-purpose-lead">
              {direct
                ? 'Clears local caches on this device. Your Navidrome connection stays until you disconnect.'
                : 'Clears local caches only — your account, server config, and cloud prefs stay on the Cirrus server.'}
            </p>
            <div className="prefs-actions wrap">
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={() => {
                  clearEnrichmentCache()
                  clearLyricsSessionCache()
                  clearTranslationCache()
                  toast('Cleared cover & lyrics cache')
                }}
              >
                Clear covers & lyrics cache
              </button>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={() => {
                  clearHistory()
                  toast('Cleared listening history on this device')
                }}
              >
                Clear jump-back-in history
              </button>
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                onClick={() => {
                  if (direct) {
                    void clearServer()
                    setConnectionMode('cirrus')
                    logout()
                    resetLocal()
                    void useAuthStore.getState().bootstrap()
                    return
                  }
                  logout()
                  resetLocal()
                }}
              >
                <IconLogout size={14} /> {direct ? 'Disconnect' : 'Sign out'}
              </button>
            </div>
          </div>
          </>
          )}

          {settingsTab === 'account' && (
          <>
          {!direct && (
            <div className="prefs-card">
              <div className="prefs-card-head">
                <IconUser size={16} />
                <h3>Delete account</h3>
              </div>
              <p className="account-purpose-lead">
                Permanently removes your Cirrus account on this server, including
                stored music-server credentials and synced preferences. Downloaded
                files on this device are cleared when you sign out. This cannot be
                undone.
              </p>
              <div className="prefs-actions wrap">
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  disabled={accountBusy}
                  onClick={() => {
                    const ok = window.confirm(
                      'Delete your Cirrus account on this server permanently? This cannot be undone.',
                    )
                    if (!ok) return
                    void (async () => {
                      setAccountBusy(true)
                      setAccountErr(null)
                      setAccountMsg(null)
                      try {
                        await deleteMyAccount()
                        logout()
                        resetLocal()
                        void useAuthStore.getState().bootstrap()
                      } catch (e) {
                        setAccountErr(e instanceof Error ? e.message : String(e))
                      } finally {
                        setAccountBusy(false)
                      }
                    })()
                  }}
                >
                  Delete my account
                </button>
              </div>
              {accountErr && <div className="alert alert-error">{accountErr}</div>}
            </div>
          )}

          {!direct && <ImportNavidrome />}

          <div className="prefs-card">
            <div className="prefs-card-head">
              <IconUser size={16} />
              <h3>Music server</h3>
            </div>
            <Setup initial={server} asPage={false} onDone={() => navigate('home')} />
          </div>
          </>
          )}
        </section>
      )}

      {showCreatePlaylist && (
        <PlaylistEditor
          mode="create"
          onClose={() => setShowCreatePlaylist(false)}
          onSaved={(pl) => {
            setShowCreatePlaylist(false)
            void loadPlaylists(server, { force: true })
            void loadPlaylist(server, pl.id)
          }}
        />
      )}

      {smartEditor && (
        <SmartPlaylistEditor
          existing={smartEditor.existing}
          playlists={playlists}
          onClose={() => setSmartEditor(null)}
          onSaved={(pl) => {
            const editing = Boolean(smartEditor.existing)
            setSmartEditor(null)
            setPlaylistMeta(pl)
            toast(editing ? 'Rules saved' : 'Smart playlist created')
            void loadPlaylists(server, { force: true })
            void loadPlaylist(server, pl.id)
          }}
        />
      )}

      {addSongs && detailPlaylist && (
        <PlaylistEditor
          mode="add-to"
          targetPlaylist={detailPlaylist}
          initialSongs={addSongs}
          onClose={() => setAddSongs(null)}
          onSaved={() => {
            setAddSongs(null)
            void loadPlaylist(server, detailPlaylist.id)
            void loadPlaylists(server, { force: true })
          }}
        />
      )}
      </main>
    </div>
  )
}
