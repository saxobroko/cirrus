/** OpenSubsonic / Subsonic API types used by Cirrus */

export interface SubsonicResponse<T = Record<string, unknown>> {
  'subsonic-response': {
    status: 'ok' | 'failed'
    version: string
    type?: string
    serverVersion?: string
    openSubsonic?: boolean
    error?: { code: number; message: string }
  } & T
}

export interface Artist {
  id: string
  name: string
  albumCount?: number
  coverArt?: string
  artistImageUrl?: string
  starred?: string
}

/** OpenSubsonic ArtistID3Ref — credited artist with optional id */
export interface ArtistRef {
  id?: string
  name: string
}

export interface Album {
  id: string
  name: string
  artist?: string
  artistId?: string
  /** OpenSubsonic: all album artists */
  artists?: ArtistRef[]
  /** OpenSubsonic: single display credit (may include feat. / ×) */
  displayArtist?: string
  coverArt?: string
  songCount?: number
  duration?: number
  year?: number
  genre?: string
  created?: string
  starred?: string
  playCount?: number
  userRating?: number
  song?: Song[]
}

export interface Song {
  id: string
  parent?: string
  title: string
  album?: string
  albumId?: string
  artist?: string
  artistId?: string
  /** OpenSubsonic: all track artists */
  artists?: ArtistRef[]
  /** OpenSubsonic: single display credit (may include feat. / ×) */
  displayArtist?: string
  /** OpenSubsonic: album artists for this track */
  albumArtists?: ArtistRef[]
  track?: number
  year?: number
  genre?: string
  size?: number
  contentType?: string
  suffix?: string
  duration?: number
  bitRate?: number
  samplingRate?: number
  bitDepth?: number
  channelCount?: number
  replayGain?: ReplayGain
  path?: string
  coverArt?: string
  userRating?: number
  averageRating?: number
  playCount?: number
  discNumber?: number
  created?: string
  starred?: string
  type?: string
  isDir?: boolean
  isVideo?: boolean
  /**
   * OpenSubsonic explicitStatus: "explicit" | "clean" | "unknown"
   * Not all servers send this — client also heuristics title/path.
   */
  explicitStatus?: string
}

/** OpenSubsonic replayGain — gains in dB, peaks linear */
export interface ReplayGain {
  trackGain?: number
  albumGain?: number
  trackPeak?: number
  albumPeak?: number
  baseGain?: number
  fallbackGain?: number
}

export interface Playlist {
  id: string
  name: string
  comment?: string
  owner?: string
  public?: boolean
  songCount?: number
  duration?: number
  created?: string
  changed?: string
  coverArt?: string
  /** OpenSubsonic: track list is server-managed (Navidrome smart / synced playlists) */
  readonly?: boolean
  entry?: Song[]
}

export interface SearchResult {
  artist?: Artist[]
  album?: Album[]
  song?: Song[]
  /** Client-side / local library only — not all servers return this */
  playlist?: Playlist[]
}

export interface Genre {
  value: string
  songCount: number
  albumCount: number
}

/** Plain lyrics from classic getLyrics */
export interface Lyrics {
  artist?: string
  title?: string
  value?: string
}

/** OpenSubsonic structured lyrics line */
export interface StructuredLyricLine {
  start?: number
  value: string
}

export interface StructuredLyrics {
  lang?: string
  /** OpenSubsonic songLyrics v2: main | translation | pronunciation */
  kind?: string
  synced?: boolean
  displayArtist?: string
  displayTitle?: string
  offset?: number
  line?: StructuredLyricLine[]
}

export type AlbumListType =
  | 'random'
  | 'newest'
  | 'highest'
  | 'frequent'
  | 'recent'
  | 'alphabeticalByName'
  | 'alphabeticalByArtist'
  | 'starred'
  | 'byYear'
  | 'byGenre'

export type CloudflareAuthMode = 'none' | 'service-token' | 'jwt' | 'custom'

export interface CloudflareConfig {
  mode: CloudflareAuthMode
  /** Access Service Token Client ID */
  clientId: string
  /** Access Service Token Client Secret */
  clientSecret: string
  /** CF_Authorization / Cf-Access-Jwt-Assertion JWT */
  jwt: string
  /** Extra headers (name → value) for custom mode or extras */
  customHeaders: Record<string, string>
}

/** Where music comes from for this account */
export type LibraryKind = 'local' | 'external'

export interface ServerConfig {
  name: string
  url: string
  /** Optional home-network URL, preferred while reachable (skips Zero Trust) */
  lanUrl?: string
  username: string
  /** Stored only for token generation; prefer not logging */
  password: string
  /** Use plaintext password auth (legacy Subsonic) */
  legacyAuth: boolean
  cloudflare: CloudflareConfig
  /**
   * local = Cirrus hosts the library (built-in media server / Navidrome alternative)
   * external = remote Subsonic/Navidrome URL
   */
  kind?: LibraryKind
}

/** Sentinel URL stored for local library mode */
export const LOCAL_LIBRARY_URL = '__cirrus_local__'

export function isLocalLibrary(config: ServerConfig | null | undefined): boolean {
  if (!config) return false
  return config.kind === 'local' || config.url === LOCAL_LIBRARY_URL
}

/**
 * Cirrus library entity ids are sha1 prefixes: 16 lowercase hex chars
 * (`idFrom` / `newId` in server/library/db). Navidrome ids are longer mixed-case
 * base62. Used so library tracks/covers still hit Cirrus `/rest` when the
 * account's music server is external Navidrome.
 */
export function isCirrusLibraryMediaId(id: string | null | undefined): boolean {
  return typeof id === 'string' && /^[a-f0-9]{16}$/.test(id)
}

export const defaultCloudflareConfig = (): CloudflareConfig => ({
  mode: 'none',
  clientId: '',
  clientSecret: '',
  jwt: '',
  customHeaders: {},
})

export const defaultServerConfig = (): ServerConfig => ({
  name: 'My Server',
  url: '',
  username: '',
  password: '',
  legacyAuth: false,
  cloudflare: defaultCloudflareConfig(),
  kind: 'external',
})

export const localLibraryConfig = (username: string): ServerConfig => ({
  name: 'Cirrus Library',
  url: LOCAL_LIBRARY_URL,
  username: username || 'user',
  password: 'local',
  legacyAuth: true,
  cloudflare: defaultCloudflareConfig(),
  kind: 'local',
})
