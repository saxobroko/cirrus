import { create } from 'zustand'
import { persist } from 'zustand/middleware'
import { fetchPreferences, savePreferences } from '../api/account'
import { clampVolumeTrimDb, type ReplayGainMode } from '../lib/replay-gain'

export type AccentId = 'blue' | 'violet' | 'orange' | 'green' | 'rose'
export type StreamQuality = 'raw' | 'high' | 'medium'
export type StartTab = 'home' | 'albums' | 'stars'
export type LyricsFollow = 'auto' | 'tap'

/** Destinations available for each mobile bottom-nav slot */
export type MobileNavSlotId =
  | 'home'
  | 'search'
  | 'albums'
  | 'artists'
  | 'playlists'
  | 'stars'
  | 'genres'
  | 'history'
  | 'stats'
  | 'downloads'
  | 'getMusic'
  | 'queue'
  | 'settings'

export const DEFAULT_MOBILE_NAV: MobileNavSlotId[] = [
  'home',
  'search',
  'albums',
  'queue',
  'settings',
]

export const MOBILE_NAV_OPTIONS: {
  id: MobileNavSlotId
  label: string
}[] = [
  { id: 'home', label: 'Home' },
  { id: 'search', label: 'Search' },
  { id: 'albums', label: 'Albums' },
  { id: 'artists', label: 'Artists' },
  { id: 'playlists', label: 'Playlists' },
  { id: 'stars', label: 'Liked' },
  { id: 'genres', label: 'Genres' },
  { id: 'history', label: 'History' },
  { id: 'stats', label: 'Stats (ListenBrainz)' },
  { id: 'downloads', label: 'Downloads' },
  { id: 'getMusic', label: 'Get music (requests)' },
  { id: 'queue', label: 'Queue' },
  { id: 'settings', label: 'You / Settings' },
]

export function normalizeMobileNav(slots: unknown): MobileNavSlotId[] {
  const allowed = new Set(MOBILE_NAV_OPTIONS.map((o) => o.id))
  if (!Array.isArray(slots)) return [...DEFAULT_MOBILE_NAV]
  const cleaned = slots.filter(
    (s): s is MobileNavSlotId => typeof s === 'string' && allowed.has(s as MobileNavSlotId),
  )
  if (cleaned.length < 3) return [...DEFAULT_MOBILE_NAV]
  return cleaned.slice(0, 5)
}

export type LyricsProviderId = 'server' | 'lrclib-self' | 'lrclib' | 'server-plain'

export interface LyricsProviderConfig {
  id: LyricsProviderId
  enabled: boolean
}

export const DEFAULT_LYRICS_PROVIDERS: LyricsProviderConfig[] = [
  { id: 'server', enabled: true },
  { id: 'lrclib-self', enabled: true },
  { id: 'lrclib', enabled: true },
  { id: 'server-plain', enabled: true },
]

export const LYRICS_PROVIDER_INFO: Record<
  LyricsProviderId,
  { label: string; description: string }
> = {
  server: {
    label: 'Your server',
    description: 'Embedded tags, .lrc sidecars and the server’s own lookup',
  },
  'lrclib-self': {
    label: 'Self-hosted LRCLIB',
    description: 'Your LRCLIB instance — set its URL under LRCLIB server',
  },
  lrclib: {
    label: 'LRCLIB (lrclib.net)',
    description: 'Public crowdsourced lyrics, mostly synced',
  },
  'server-plain': {
    label: 'Server plain lyrics',
    description: 'Classic Subsonic lookup by artist + title (unsynced)',
  },
}

export function normalizeLyricsProviders(raw: unknown): LyricsProviderConfig[] {
  const known = new Set(DEFAULT_LYRICS_PROVIDERS.map((p) => p.id))
  const out: LyricsProviderConfig[] = []
  const seen = new Set<LyricsProviderId>()
  if (Array.isArray(raw)) {
    for (const p of raw) {
      const id = (p as { id?: unknown })?.id
      if (typeof id !== 'string' || !known.has(id as LyricsProviderId)) continue
      if (seen.has(id as LyricsProviderId)) continue
      seen.add(id as LyricsProviderId)
      out.push({
        id: id as LyricsProviderId,
        enabled: (p as { enabled?: unknown }).enabled !== false,
      })
    }
  }
  for (const def of DEFAULT_LYRICS_PROVIDERS) {
    if (!seen.has(def.id)) out.push({ ...def })
  }
  return out
}

export function lyricsProvidersSummary(providers: unknown): string {
  const on = normalizeLyricsProviders(providers).filter((p) => p.enabled)
  if (!on.length) return 'All providers off'
  return on.map((p) => LYRICS_PROVIDER_INFO[p.id].label).join(' → ')
}

export type HomeSectionId =
  | 'hero'
  | 'jumpBackIn'
  | 'recentAlbums'
  | 'forYou'
  | 'discover'
  | 'dailyMixes'
  | 'moodMixes'
  | 'quickPicks'
  | 'recentlyAdded'
  | 'heavyRotation'
  | 'becauseYouPlayed'
  | 'rediscover'
  | 'rediscoverSongs'
  | 'deepCuts'
  | 'likes'

export type HomeSectionSize = 'compact' | 'comfortable' | 'wide'

export interface HomeSectionConfig {
  id: HomeSectionId
  visible: boolean
  order: number
  size: HomeSectionSize
}

export const DEFAULT_HOME_SECTIONS: HomeSectionConfig[] = [
  { id: 'hero', visible: true, order: 0, size: 'comfortable' },
  { id: 'jumpBackIn', visible: true, order: 1, size: 'comfortable' },
  { id: 'recentAlbums', visible: true, order: 2, size: 'comfortable' },
  // Listed before quickPicks so saved layouts (where quickPicks is also 3) keep it above
  { id: 'forYou', visible: true, order: 3, size: 'comfortable' },
  { id: 'discover', visible: true, order: 4, size: 'comfortable' },
  { id: 'dailyMixes', visible: true, order: 5, size: 'comfortable' },
  { id: 'moodMixes', visible: true, order: 6, size: 'comfortable' },
  { id: 'quickPicks', visible: true, order: 7, size: 'comfortable' },
  { id: 'becauseYouPlayed', visible: true, order: 8, size: 'comfortable' },
  { id: 'recentlyAdded', visible: true, order: 9, size: 'comfortable' },
  { id: 'heavyRotation', visible: true, order: 10, size: 'comfortable' },
  { id: 'rediscoverSongs', visible: true, order: 11, size: 'comfortable' },
  { id: 'rediscover', visible: true, order: 12, size: 'comfortable' },
  { id: 'deepCuts', visible: true, order: 13, size: 'comfortable' },
  { id: 'likes', visible: true, order: 14, size: 'comfortable' },
]

export const HOME_SECTION_LABELS: Record<HomeSectionId, string> = {
  hero: 'Greeting & shortcuts',
  jumpBackIn: 'Jump back in',
  recentAlbums: 'Recent albums',
  forYou: 'For you (familiar)',
  discover: 'Discover (new to you)',
  dailyMixes: 'Daily mixes',
  moodMixes: 'Mood mixes',
  quickPicks: 'Quick picks',
  becauseYouPlayed: 'Because you played…',
  recentlyAdded: 'New in your library',
  heavyRotation: 'Heavy rotation',
  rediscoverSongs: 'Rediscover (songs)',
  rediscover: 'Rediscover (albums)',
  deepCuts: 'Deep cuts',
  likes: 'Your likes',
}

export interface PrefsState {
  /** Brand accent colour */
  accent: AccentId
  /**
   * When on, pull accent + ambient background from the now-playing cover.
   * Falls back to the chosen accent when off or extraction fails.
   */
  dynamicTheme: boolean
  /** Softer motion / fewer transitions */
  reduceMotion: boolean
  /** Online cover + lyrics enrichment */
  enrichmentEnabled: boolean
  /**
   * Optional self-hosted LRCLIB base URL (e.g. https://lyrics.lan).
   * Tried before public lrclib.net when enrichment is on. Empty = public only.
   */
  lrclibBaseUrl: string
  /** Stream format preference — lower bitrates start faster on cellular */
  streamQuality: StreamQuality
  /** Stream original files (lossless) while the music server is on the LAN */
  losslessOnLan: boolean
  /** Default tab after launch */
  startTab: StartTab
  /** Open full now-playing when a track starts */
  openNowPlayingOnPlay: boolean
  /**
   * Ask before replacing the current queue when tapping a song / Play on
   * another page (avoids accidental mid-listen queue swaps).
   */
  confirmReplaceQueue: boolean
  /** Compact song rows */
  denseLists: boolean
  /** Haptic-style click feedback class on root */
  livelyUi: boolean
  /**
   * Blur radius (px) for the Lively UI / dynamic cover backdrop.
   * 0 = sharp cover wash; ~60 matches the previous default.
   */
  coverBlur: number
  /**
   * How zoomed the backdrop cover is, as a viewport multiple (100–250).
   * 150 ≈ previous app wash (`150vw`/`150vh`); higher = tighter crop.
   */
  coverZoom: number
  /** Keep screen awake while playing (Wake Lock) */
  keepAwake: boolean
  /** Show queue panel when a track is playing (desktop) */
  showQueueHint: boolean
  /** Lyrics: auto-follow active line, or only after tapping Follow */
  lyricsFollow: LyricsFollow
  /** Show translation / secondary text under lyric lines when available */
  lyricsShowTranslation: boolean
  /** Lyrics lookup order and per-provider enable */
  lyricsProviders: LyricsProviderConfig[]
  /** Try every enabled provider for synced lyrics before settling for plain */
  lyricsPreferSynced: boolean
  /** Gapless-style crossfade hint (client soft fade on track change) */
  softCrossfade: boolean
  /** Now Playing: format / sample rate / transcode line under the title */
  /** ReplayGain volume normalization */
  replayGainMode: ReplayGainMode
  /** dB added on top of tag gain (-15..+15) */
  replayGainPreamp: number
  /** dB applied to tracks without ReplayGain tags */
  replayGainFallback: number
  /** Always-on volume trim in dB (−12..+12, 0.1 steps). Independent of ReplayGain. */
  volumeTrimDb: number
  /** 10-band EQ state */
  eqEnabled: boolean
  eqPreset: string
  eqGains: number[]
  /** Lyric timing sync offset in seconds */
  lyricOffset: number
  /** Visualizer mode in Now Playing overlay */
  visualizerMode: 'none' | 'bars' | 'wave' | 'aura'
  /** Display name shown on You tab (also synced to account) */
  displayName: string
  /** Record listening history locally */
  historyEnabled: boolean
  /** Let history feed “Because you played” / rediscover rails */
  historyInfluencesDiscover: boolean
  /** Scrobble plays to the music server */
  scrobbleEnabled: boolean
  /** ListenBrainz username for the Stats page (public API, no token) */
  listenbrainzUser: string
  /** Modular home dashboard */
  homeSections: HomeSectionConfig[]
  /** Mobile bottom tab bar destinations (3–5 slots) */
  mobileNavSlots: MobileNavSlotId[]
  /**
   * Share the playback queue across devices signed into this account.
   * Off = this device keeps a private queue (car vs home, etc.).
   */
  queueSyncEnabled: boolean
  /** Last successful cloud sync ISO timestamp */
  lastCloudSync: string | null
  /** Cloud sync in flight / error */
  syncStatus: 'idle' | 'syncing' | 'ok' | 'error'
  syncError: string | null

  setAccent: (accent: AccentId) => void
  setDynamicTheme: (v: boolean) => void
  setReduceMotion: (v: boolean) => void
  setEnrichmentEnabled: (v: boolean) => void
  setLrclibBaseUrl: (v: string) => void
  setStreamQuality: (q: StreamQuality) => void
  setLosslessOnLan: (v: boolean) => void
  setStartTab: (t: StartTab) => void
  setOpenNowPlayingOnPlay: (v: boolean) => void
  setConfirmReplaceQueue: (v: boolean) => void
  setDenseLists: (v: boolean) => void
  setLivelyUi: (v: boolean) => void
  setCoverBlur: (v: number) => void
  setCoverZoom: (v: number) => void
  setKeepAwake: (v: boolean) => void
  setShowQueueHint: (v: boolean) => void
  setLyricsFollow: (v: LyricsFollow) => void
  setLyricsShowTranslation: (v: boolean) => void
  setLyricsProviders: (providers: LyricsProviderConfig[]) => void
  resetLyricsProviders: () => void
  setLyricsPreferSynced: (v: boolean) => void
  setSoftCrossfade: (v: boolean) => void
  setReplayGainMode: (v: ReplayGainMode) => void
  setReplayGainPreamp: (v: number) => void
  setReplayGainFallback: (v: number) => void
  setVolumeTrimDb: (v: number) => void
  setEqEnabled: (v: boolean) => void
  setEqPreset: (v: string) => void
  setEqGains: (gains: number[]) => void
  setLyricOffset: (v: number) => void
  setVisualizerMode: (v: 'none' | 'bars' | 'wave' | 'aura') => void
  setDisplayName: (v: string) => void
  setHistoryEnabled: (v: boolean) => void
  setHistoryInfluencesDiscover: (v: boolean) => void
  setScrobbleEnabled: (v: boolean) => void
  setListenbrainzUser: (v: string) => void
  setHomeSections: (sections: HomeSectionConfig[]) => void
  resetHomeSections: () => void
  setMobileNavSlots: (slots: MobileNavSlotId[]) => void
  resetMobileNavSlots: () => void
  setQueueSyncEnabled: (v: boolean) => void
  /** Pull prefs from Cirrus account (after login) */
  pullFromCloud: () => Promise<void>
  /** Push current prefs to Cirrus account */
  pushToCloud: () => Promise<void>
  /** Snapshot of fields that sync to the server */
  cloudPayload: () => Record<string, unknown>
}

export const ACCENT_PRESETS: Record<
  AccentId,
  { label: string; accent: string; strong: string; soft: string }
> = {
  blue: {
    label: 'Sky',
    accent: '#6c8cff',
    strong: '#8aa4ff',
    soft: 'rgba(108, 140, 255, 0.15)',
  },
  violet: {
    label: 'Violet',
    accent: '#a78bfa',
    strong: '#c4b5fd',
    soft: 'rgba(167, 139, 250, 0.16)',
  },
  orange: {
    label: 'Ember',
    accent: '#f6821f',
    strong: '#ffb06b',
    soft: 'rgba(246, 130, 31, 0.14)',
  },
  green: {
    label: 'Moss',
    accent: '#34d399',
    strong: '#6ee7b7',
    soft: 'rgba(52, 211, 153, 0.14)',
  },
  rose: {
    label: 'Rose',
    accent: '#fb7185',
    strong: '#fda4af',
    soft: 'rgba(251, 113, 133, 0.15)',
  },
}

const CLOUD_KEYS = [
  'accent',
  'dynamicTheme',
  'reduceMotion',
  'enrichmentEnabled',
  'lrclibBaseUrl',
  'streamQuality',
  'losslessOnLan',
  'startTab',
  'openNowPlayingOnPlay',
  'confirmReplaceQueue',
  'denseLists',
  'livelyUi',
  'coverBlur',
  'coverZoom',
  'keepAwake',
  'showQueueHint',
  'lyricsFollow',
  'lyricsShowTranslation',
  'lyricsProviders',
  'lyricsPreferSynced',
  'softCrossfade',
  'replayGainMode',
  'replayGainPreamp',
  'replayGainFallback',
  'volumeTrimDb',
  'displayName',
  'historyEnabled',
  'historyInfluencesDiscover',
  'scrobbleEnabled',
  'listenbrainzUser',
  'homeSections',
  'mobileNavSlots',
  'queueSyncEnabled',
] as const

type CloudKey = (typeof CLOUD_KEYS)[number]

let pushTimer: number | null = null

function schedulePush() {
  try {
    if (localStorage.getItem('cirrus-connection-mode') === 'direct') return
  } catch {
    /* ignore */
  }
  if (pushTimer != null) window.clearTimeout(pushTimer)
  pushTimer = window.setTimeout(() => {
    pushTimer = null
    void usePrefsStore.getState().pushToCloud()
  }, 900)
}

function applyCloudPrefs(prefs: Record<string, unknown>) {
  const patch: Partial<PrefsState> = {}
  if (typeof prefs.accent === 'string' && prefs.accent in ACCENT_PRESETS) {
    patch.accent = prefs.accent as AccentId
  }
  if (typeof prefs.dynamicTheme === 'boolean') patch.dynamicTheme = prefs.dynamicTheme
  if (typeof prefs.reduceMotion === 'boolean') patch.reduceMotion = prefs.reduceMotion
  if (typeof prefs.enrichmentEnabled === 'boolean')
    patch.enrichmentEnabled = prefs.enrichmentEnabled
  if (typeof prefs.lrclibBaseUrl === 'string')
    patch.lrclibBaseUrl = prefs.lrclibBaseUrl.trim()
  if (
    prefs.streamQuality === 'raw' ||
    prefs.streamQuality === 'high' ||
    prefs.streamQuality === 'medium'
  ) {
    patch.streamQuality = prefs.streamQuality
  }
  if (
    prefs.startTab === 'home' ||
    prefs.startTab === 'albums' ||
    prefs.startTab === 'stars'
  ) {
    patch.startTab = prefs.startTab
  }
  if (typeof prefs.openNowPlayingOnPlay === 'boolean')
    patch.openNowPlayingOnPlay = prefs.openNowPlayingOnPlay
  if (typeof prefs.confirmReplaceQueue === 'boolean')
    patch.confirmReplaceQueue = prefs.confirmReplaceQueue
  if (typeof prefs.denseLists === 'boolean') patch.denseLists = prefs.denseLists
  if (typeof prefs.livelyUi === 'boolean') patch.livelyUi = prefs.livelyUi
  if (typeof prefs.coverBlur === 'number') patch.coverBlur = clampCoverBlur(prefs.coverBlur)
  if (typeof prefs.coverZoom === 'number') patch.coverZoom = clampCoverZoom(prefs.coverZoom)
  if (typeof prefs.keepAwake === 'boolean') patch.keepAwake = prefs.keepAwake
  if (typeof prefs.losslessOnLan === 'boolean') patch.losslessOnLan = prefs.losslessOnLan
  if (typeof prefs.showQueueHint === 'boolean')
    patch.showQueueHint = prefs.showQueueHint
  if (prefs.lyricsFollow === 'auto' || prefs.lyricsFollow === 'tap') {
    patch.lyricsFollow = prefs.lyricsFollow
  }
  if (typeof prefs.lyricsShowTranslation === 'boolean')
    patch.lyricsShowTranslation = prefs.lyricsShowTranslation
  if (Array.isArray(prefs.lyricsProviders))
    patch.lyricsProviders = normalizeLyricsProviders(prefs.lyricsProviders)
  if (typeof prefs.lyricsPreferSynced === 'boolean')
    patch.lyricsPreferSynced = prefs.lyricsPreferSynced
  if (typeof prefs.softCrossfade === 'boolean')
    patch.softCrossfade = prefs.softCrossfade
  if (
    prefs.replayGainMode === 'off' ||
    prefs.replayGainMode === 'track' ||
    prefs.replayGainMode === 'album' ||
    prefs.replayGainMode === 'auto'
  ) {
    patch.replayGainMode = prefs.replayGainMode
  }
  if (typeof prefs.replayGainPreamp === 'number')
    patch.replayGainPreamp = clampDb(prefs.replayGainPreamp)
  if (typeof prefs.replayGainFallback === 'number')
    patch.replayGainFallback = clampDb(prefs.replayGainFallback)
  if (typeof prefs.volumeTrimDb === 'number')
    patch.volumeTrimDb = clampVolumeTrimDb(prefs.volumeTrimDb)
  if (typeof prefs.displayName === 'string') patch.displayName = prefs.displayName
  if (typeof prefs.historyEnabled === 'boolean')
    patch.historyEnabled = prefs.historyEnabled
  if (typeof prefs.historyInfluencesDiscover === 'boolean')
    patch.historyInfluencesDiscover = prefs.historyInfluencesDiscover
  if (typeof prefs.scrobbleEnabled === 'boolean')
    patch.scrobbleEnabled = prefs.scrobbleEnabled
  if (typeof prefs.listenbrainzUser === 'string')
    patch.listenbrainzUser = prefs.listenbrainzUser.trim()
  if (Array.isArray(prefs.homeSections)) {
    patch.homeSections = mergeHomeSections(
      prefs.homeSections as HomeSectionConfig[],
    )
  }
  if (Array.isArray(prefs.mobileNavSlots)) {
    patch.mobileNavSlots = normalizeMobileNav(prefs.mobileNavSlots)
  }
  if (typeof prefs.queueSyncEnabled === 'boolean')
    patch.queueSyncEnabled = prefs.queueSyncEnabled
  if (typeof prefs.lastSyncedAt === 'string')
    patch.lastCloudSync = prefs.lastSyncedAt
  return patch
}

function clampDb(v: number): number {
  return Number.isFinite(v) ? Math.max(-15, Math.min(15, v)) : 0
}

/** Cover backdrop blur in px. */
export function clampCoverBlur(v: number): number {
  if (!Number.isFinite(v)) return 60
  return Math.max(0, Math.min(100, Math.round(v)))
}

/** Cover backdrop zoom as a viewport % (100 = fill, 150 = default crop). */
export function clampCoverZoom(v: number): number {
  if (!Number.isFinite(v)) return 150
  // Snap to 5s so the slider and cloud prefs stay tidy
  return Math.max(100, Math.min(250, Math.round(v / 5) * 5))
}

function mergeHomeSections(incoming: HomeSectionConfig[]): HomeSectionConfig[] {
  const byId = new Map(
    incoming
      .filter((s) => s && typeof s.id === 'string')
      .map((s) => [s.id, s] as const),
  )
  // New section ids mean the home layout grew — re-apply default order so
  // Discover / Daily mixes land above Quick picks instead of colliding on old ranks.
  const hasNew = DEFAULT_HOME_SECTIONS.some((def) => !byId.has(def.id))
  return DEFAULT_HOME_SECTIONS.map((def) => {
    const got = byId.get(def.id)
    if (!got) return { ...def }
    return {
      id: def.id,
      visible: typeof got.visible === 'boolean' ? got.visible : def.visible,
      order: hasNew || typeof got.order !== 'number' ? def.order : got.order,
      size:
        got.size === 'compact' || got.size === 'comfortable' || got.size === 'wide'
          ? got.size
          : def.size,
    }
  }).sort((a, b) => a.order - b.order)
}

export const usePrefsStore = create<PrefsState>()(
  persist(
    (set, get) => ({
      accent: 'blue',
      dynamicTheme: false,
      reduceMotion: false,
      enrichmentEnabled: true,
      lrclibBaseUrl: '',
      // high (320) default — raw FLAC often stutters on mobile cold start
      streamQuality: 'high',
      losslessOnLan: true,
      startTab: 'home',
      openNowPlayingOnPlay: false,
      confirmReplaceQueue: true,
      denseLists: false,
      livelyUi: true,
      coverBlur: 60,
      coverZoom: 150,
      keepAwake: false,
      showQueueHint: true,
      lyricsFollow: 'auto',
      lyricsShowTranslation: true,
      lyricsProviders: DEFAULT_LYRICS_PROVIDERS.map((p) => ({ ...p })),
      lyricsPreferSynced: true,
      softCrossfade: false,
      replayGainMode: 'off',
      replayGainPreamp: 0,
      replayGainFallback: 0,
      volumeTrimDb: 0,
      eqEnabled: true,
      eqPreset: 'Flat',
      eqGains: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
      lyricOffset: 0,
      visualizerMode: 'bars',
      displayName: '',
      historyEnabled: true,
      historyInfluencesDiscover: true,
      scrobbleEnabled: true,
      listenbrainzUser: '',
      homeSections: DEFAULT_HOME_SECTIONS.map((s) => ({ ...s })),
      mobileNavSlots: [...DEFAULT_MOBILE_NAV],
      queueSyncEnabled: true,
      lastCloudSync: null,
      syncStatus: 'idle',
      syncError: null,

      setAccent: (accent) => {
        set({ accent })
        schedulePush()
      },
      setDynamicTheme: (dynamicTheme) => {
        set({ dynamicTheme })
        schedulePush()
      },
      setReduceMotion: (reduceMotion) => {
        set({ reduceMotion })
        schedulePush()
      },
      setEnrichmentEnabled: (enrichmentEnabled) => {
        set({ enrichmentEnabled })
        schedulePush()
      },
      setLrclibBaseUrl: (lrclibBaseUrl) => {
        set({ lrclibBaseUrl: lrclibBaseUrl.trim() })
        schedulePush()
      },
      setStreamQuality: (streamQuality) => {
        set({ streamQuality })
        schedulePush()
      },
      setLosslessOnLan: (losslessOnLan) => {
        set({ losslessOnLan })
        schedulePush()
      },
      setStartTab: (startTab) => {
        set({ startTab })
        schedulePush()
      },
      setOpenNowPlayingOnPlay: (openNowPlayingOnPlay) => {
        set({ openNowPlayingOnPlay })
        schedulePush()
      },
      setConfirmReplaceQueue: (confirmReplaceQueue) => {
        set({ confirmReplaceQueue })
        schedulePush()
      },
      setDenseLists: (denseLists) => {
        set({ denseLists })
        schedulePush()
      },
      setLivelyUi: (livelyUi) => {
        set({ livelyUi })
        schedulePush()
      },
      setCoverBlur: (coverBlur) => {
        set({ coverBlur: clampCoverBlur(coverBlur) })
        schedulePush()
      },
      setCoverZoom: (coverZoom) => {
        set({ coverZoom: clampCoverZoom(coverZoom) })
        schedulePush()
      },
      setKeepAwake: (keepAwake) => {
        set({ keepAwake })
        schedulePush()
      },
      setShowQueueHint: (showQueueHint) => {
        set({ showQueueHint })
        schedulePush()
      },
      setLyricsFollow: (lyricsFollow) => {
        set({ lyricsFollow })
        schedulePush()
      },
      setLyricsShowTranslation: (lyricsShowTranslation) => {
        set({ lyricsShowTranslation })
        schedulePush()
      },
      setLyricsProviders: (providers) => {
        set({ lyricsProviders: normalizeLyricsProviders(providers) })
        schedulePush()
      },
      resetLyricsProviders: () => {
        set({
          lyricsProviders: DEFAULT_LYRICS_PROVIDERS.map((p) => ({ ...p })),
          lyricsPreferSynced: true,
        })
        schedulePush()
      },
      setLyricsPreferSynced: (lyricsPreferSynced) => {
        set({ lyricsPreferSynced })
        schedulePush()
      },
      setSoftCrossfade: (softCrossfade) => {
        set({ softCrossfade })
        schedulePush()
      },
      setReplayGainMode: (replayGainMode) => {
        set({ replayGainMode })
        schedulePush()
      },
      setReplayGainPreamp: (v) => {
        set({ replayGainPreamp: clampDb(v) })
        schedulePush()
      },
      setReplayGainFallback: (v) => {
        set({ replayGainFallback: clampDb(v) })
        schedulePush()
      },
      setVolumeTrimDb: (v) => {
        set({ volumeTrimDb: clampVolumeTrimDb(v) })
        schedulePush()
      },
      setEqEnabled: (eqEnabled) => set({ eqEnabled }),
      setEqPreset: (eqPreset) => set({ eqPreset }),
      setEqGains: (eqGains) => set({ eqGains }),
      setLyricOffset: (lyricOffset) => set({ lyricOffset }),
      setVisualizerMode: (visualizerMode) => set({ visualizerMode }),
      setDisplayName: (displayName) => {
        set({ displayName })
        schedulePush()
      },
      setHistoryEnabled: (historyEnabled) => {
        set({ historyEnabled })
        schedulePush()
      },
      setHistoryInfluencesDiscover: (historyInfluencesDiscover) => {
        set({ historyInfluencesDiscover })
        schedulePush()
      },
      setScrobbleEnabled: (scrobbleEnabled) => {
        set({ scrobbleEnabled })
        schedulePush()
      },
      setListenbrainzUser: (listenbrainzUser) => {
        set({ listenbrainzUser: listenbrainzUser.trim() })
        schedulePush()
      },
      setHomeSections: (homeSections) => {
        set({ homeSections: mergeHomeSections(homeSections) })
        schedulePush()
      },
      resetHomeSections: () => {
        set({ homeSections: DEFAULT_HOME_SECTIONS.map((s) => ({ ...s })) })
        schedulePush()
      },
      setMobileNavSlots: (slots) => {
        set({ mobileNavSlots: normalizeMobileNav(slots) })
        schedulePush()
      },
      resetMobileNavSlots: () => {
        set({ mobileNavSlots: [...DEFAULT_MOBILE_NAV] })
        schedulePush()
      },
      setQueueSyncEnabled: (queueSyncEnabled) => {
        set({ queueSyncEnabled })
        schedulePush()
      },

      cloudPayload: () => {
        const s = get()
        const out: Record<string, unknown> = {}
        for (const k of CLOUD_KEYS) {
          out[k] = s[k as CloudKey]
        }
        return out
      },

      pullFromCloud: async () => {
        try {
          if (localStorage.getItem('cirrus-connection-mode') === 'direct') {
            set({ syncStatus: 'idle', syncError: null })
            return
          }
        } catch {
          /* ignore */
        }
        set({ syncStatus: 'syncing', syncError: null })
        try {
          const { preferences } = await fetchPreferences()
          const patch = applyCloudPrefs(preferences)
          set({
            ...patch,
            syncStatus: 'ok',
            lastCloudSync:
              typeof preferences.lastSyncedAt === 'string'
                ? preferences.lastSyncedAt
                : new Date().toISOString(),
          })
        } catch (e) {
          set({
            syncStatus: 'error',
            syncError: e instanceof Error ? e.message : String(e),
          })
        }
      },

      pushToCloud: async () => {
        try {
          if (localStorage.getItem('cirrus-connection-mode') === 'direct') {
            set({ syncStatus: 'idle', syncError: null })
            return
          }
        } catch {
          /* ignore */
        }
        set({ syncStatus: 'syncing', syncError: null })
        try {
          const { preferences } = await savePreferences(get().cloudPayload())
          set({
            syncStatus: 'ok',
            lastCloudSync:
              typeof preferences.lastSyncedAt === 'string'
                ? preferences.lastSyncedAt
                : new Date().toISOString(),
          })
        } catch (e) {
          set({
            syncStatus: 'error',
            syncError: e instanceof Error ? e.message : String(e),
          })
        }
      },
    }),
    {
      name: 'cirrus-prefs',
      partialize: (s) => ({
        accent: s.accent,
        dynamicTheme: s.dynamicTheme,
        reduceMotion: s.reduceMotion,
        enrichmentEnabled: s.enrichmentEnabled,
        lrclibBaseUrl: s.lrclibBaseUrl,
        streamQuality: s.streamQuality,
        losslessOnLan: s.losslessOnLan,
        startTab: s.startTab,
        openNowPlayingOnPlay: s.openNowPlayingOnPlay,
        confirmReplaceQueue: s.confirmReplaceQueue,
        denseLists: s.denseLists,
        livelyUi: s.livelyUi,
        coverBlur: s.coverBlur,
        coverZoom: s.coverZoom,
        keepAwake: s.keepAwake,
        showQueueHint: s.showQueueHint,
        lyricsFollow: s.lyricsFollow,
        lyricsShowTranslation: s.lyricsShowTranslation,
        lyricsProviders: s.lyricsProviders,
        lyricsPreferSynced: s.lyricsPreferSynced,
        softCrossfade: s.softCrossfade,
        replayGainMode: s.replayGainMode,
        replayGainPreamp: s.replayGainPreamp,
        replayGainFallback: s.replayGainFallback,
        volumeTrimDb: s.volumeTrimDb,
        displayName: s.displayName,
        historyEnabled: s.historyEnabled,
        historyInfluencesDiscover: s.historyInfluencesDiscover,
        scrobbleEnabled: s.scrobbleEnabled,
        listenbrainzUser: s.listenbrainzUser,
        homeSections: s.homeSections,
        mobileNavSlots: s.mobileNavSlots,
        queueSyncEnabled: s.queueSyncEnabled,
        lastCloudSync: s.lastCloudSync,
      }),
    },
  ),
)

/** Apply CSS variables for the chosen accent */
export function applyAccent(accent: AccentId) {
  const p = ACCENT_PRESETS[accent]
  const root = document.documentElement
  root.style.setProperty('--accent', p.accent)
  root.style.setProperty('--accent-strong', p.strong)
  root.style.setProperty('--accent-soft', p.soft)
  root.dataset.accent = accent
}

/**
 * Apply cover backdrop CSS vars (blur, zoom, opacity).
 * Avoids `blur(0)` — WKWebView often composites that as a white sheet —
 * and darkens the wash when blur is low so light covers don't blow out.
 */
export function applyCoverBlur(px: number) {
  applyCoverBackdrop(px, usePrefsStore.getState().coverZoom)
}

export function applyCoverZoom(zoom: number) {
  applyCoverBackdrop(usePrefsStore.getState().coverBlur, zoom)
}

export function applyCoverBackdrop(blurPx: number, zoomPct: number) {
  const blur = clampCoverBlur(blurPx)
  const zoom = clampCoverZoom(zoomPct)
  const npBlur = Math.round(blur * 0.8)
  const npZoom = Math.round(zoom * (160 / 150))
  // Keep the classic look at default blur (60). Only darken when blur is
  // very low — sharp light covers can otherwise blow out to a white sheet.
  const low = Math.max(0, (25 - blur) / 25) // 1 at 0px, 0 at ≥25px
  const coverOpacity = (0.4 - 0.22 * low).toFixed(3)
  const npOpacity = (0.85 - 0.3 * low).toFixed(3)
  const veilBoost = (0.45 * low).toFixed(3)

  const root = document.documentElement
  root.style.setProperty('--cover-blur', `${blur}px`)
  root.style.setProperty('--np-cover-blur', `${npBlur}px`)
  // Omit blur() entirely at 0 — `blur(0px)` whites out large layers on iOS
  root.style.setProperty(
    '--cover-blur-filter',
    blur > 0 ? `blur(${blur}px) saturate(1.25)` : 'saturate(1.25)',
  )
  root.style.setProperty(
    '--np-cover-blur-filter',
    npBlur > 0
      ? `blur(${npBlur}px) saturate(1.55) brightness(0.85)`
      : 'saturate(1.55) brightness(0.72)',
  )
  root.style.setProperty(
    '--np-cover-blur-filter-calm',
    npBlur > 0
      ? `blur(${Math.max(1, Math.round(npBlur * 0.67))}px) saturate(1.35) brightness(0.8)`
      : 'saturate(1.35) brightness(0.7)',
  )
  root.style.setProperty('--cover-zoom', String(zoom))
  root.style.setProperty('--np-cover-zoom', String(npZoom))
  root.style.setProperty('--cover-img-opacity', coverOpacity)
  root.style.setProperty('--np-cover-img-opacity', npOpacity)
  root.style.setProperty('--cover-veil-extra', veilBoost)
}

export function streamMaxBitRate(quality: StreamQuality): number | undefined {
  switch (quality) {
    case 'medium':
      return 160
    case 'high':
      return 320
    default:
      return undefined
  }
}
