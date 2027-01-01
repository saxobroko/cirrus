import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { decrypt, encrypt } from './crypto.js'
import { DATA_DIR, ensureDataDir } from './db.js'

const SETTINGS_PATH = join(DATA_DIR, 'app-settings.json')
const SETTINGS_TMP = join(DATA_DIR, 'app-settings.json.tmp')

export type AppSettings = {
  /**
   * Optional MusicBrainz web-service base (LAN mirror). Empty = public
   * musicbrainz.org.
   * Example: http://192.168.1.20:30600
   */
  musicbrainzUrl: string
  lidarrUrl: string
  lidarrApiKey: string
  slskdUrl: string
  slskdApiKey: string
  /** Path Cirrus sees for completed slskd downloads. */
  slskdDownloadDir: string
  /** Same folder as Lidarr sees it, used for DownloadedAlbumsScan. */
  lidarrDownloadDir: string
  lidarrRootFolder: string
  qualityProfileId: number
  metadataProfileId: number
}

type StoredSettings = Partial<AppSettings> & {
  lidarrApiKeyEnc?: string
  slskdApiKeyEnc?: string
}

const DEFAULTS: AppSettings = {
  musicbrainzUrl: '',
  lidarrUrl: '',
  lidarrApiKey: '',
  slskdUrl: '',
  slskdApiKey: '',
  slskdDownloadDir: '',
  lidarrDownloadDir: '',
  lidarrRootFolder: '',
  qualityProfileId: 0,
  metadataProfileId: 0,
}

function secret(): string {
  return process.env.CIRRUS_SECRET || process.env.JWT_SECRET || 'change-me-in-production'
}

function trimUrl(value: unknown): string {
  return typeof value === 'string' ? value.trim().replace(/\/+$/, '') : ''
}

function trimText(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

function trimId(value: unknown): number {
  const n = typeof value === 'number' ? value : Number(value)
  return Number.isInteger(n) && n > 0 ? n : 0
}

function envDefault(): Partial<AppSettings> {
  const out: Partial<AppSettings> = {}
  const mb = trimUrl(process.env.CIRRUS_MUSICBRAINZ_URL)
  if (mb) out.musicbrainzUrl = mb
  const lidarrUrl = trimUrl(process.env.CIRRUS_LIDARR_URL)
  if (lidarrUrl) out.lidarrUrl = lidarrUrl
  const lidarrApiKey = trimText(process.env.CIRRUS_LIDARR_API_KEY)
  if (lidarrApiKey) out.lidarrApiKey = lidarrApiKey
  const slskdUrl = trimUrl(process.env.CIRRUS_SLSKD_URL)
  if (slskdUrl) out.slskdUrl = slskdUrl
  const slskdApiKey = trimText(process.env.CIRRUS_SLSKD_API_KEY)
  if (slskdApiKey) out.slskdApiKey = slskdApiKey
  const slskdDownloadDir = trimText(process.env.CIRRUS_SLSKD_DOWNLOAD_DIR)
  if (slskdDownloadDir) out.slskdDownloadDir = slskdDownloadDir
  const lidarrDownloadDir = trimText(process.env.CIRRUS_LIDARR_DOWNLOAD_DIR)
  if (lidarrDownloadDir) out.lidarrDownloadDir = lidarrDownloadDir
  const lidarrRootFolder = trimText(process.env.CIRRUS_LIDARR_ROOT)
  if (lidarrRootFolder) out.lidarrRootFolder = lidarrRootFolder
  const qualityProfileId = trimId(process.env.CIRRUS_LIDARR_QUALITY_PROFILE)
  if (qualityProfileId) out.qualityProfileId = qualityProfileId
  const metadataProfileId = trimId(process.env.CIRRUS_LIDARR_METADATA_PROFILE)
  if (metadataProfileId) out.metadataProfileId = metadataProfileId
  return out
}

let cache: AppSettings | null = null

function decodeKey(plain: unknown, enc: unknown): string {
  if (typeof plain === 'string' && plain.trim()) return plain.trim()
  if (typeof enc === 'string' && enc.trim()) {
    try {
      return decrypt(enc.trim(), secret())
    } catch {
      return ''
    }
  }
  return ''
}

function normalize(raw: StoredSettings | null | undefined): AppSettings {
  return {
    musicbrainzUrl: trimUrl(raw?.musicbrainzUrl),
    lidarrUrl: trimUrl(raw?.lidarrUrl),
    lidarrApiKey: decodeKey(raw?.lidarrApiKey, raw?.lidarrApiKeyEnc),
    slskdUrl: trimUrl(raw?.slskdUrl),
    slskdApiKey: decodeKey(raw?.slskdApiKey, raw?.slskdApiKeyEnc),
    slskdDownloadDir: trimText(raw?.slskdDownloadDir),
    lidarrDownloadDir: trimText(raw?.lidarrDownloadDir),
    lidarrRootFolder: trimText(raw?.lidarrRootFolder),
    qualityProfileId: trimId(raw?.qualityProfileId),
    metadataProfileId: trimId(raw?.metadataProfileId),
  }
}

function readFileSettings(): StoredSettings | null {
  if (!existsSync(SETTINGS_PATH)) return null
  try {
    return JSON.parse(readFileSync(SETTINGS_PATH, 'utf8')) as StoredSettings
  } catch {
    return null
  }
}

function mergeLoaded(file: StoredSettings | null, fromEnv: Partial<AppSettings>): AppSettings {
  if (!file) return normalize({ ...DEFAULTS, ...fromEnv })
  const merged: StoredSettings = { ...file }
  // MusicBrainz: once the file exists it wins, including an explicit empty URL.
  if (!('musicbrainzUrl' in file) && fromEnv.musicbrainzUrl) {
    merged.musicbrainzUrl = fromEnv.musicbrainzUrl
  }
  // Acquire fields: env fills gaps until an admin saves that field.
  const keys: (keyof AppSettings)[] = [
    'lidarrUrl',
    'slskdUrl',
    'slskdDownloadDir',
    'lidarrDownloadDir',
    'lidarrRootFolder',
    'qualityProfileId',
    'metadataProfileId',
  ]
  for (const key of keys) {
    if (!(key in file) && fromEnv[key]) (merged as Record<string, unknown>)[key] = fromEnv[key]
  }
  if (!file.lidarrApiKey && !file.lidarrApiKeyEnc && fromEnv.lidarrApiKey) {
    merged.lidarrApiKey = fromEnv.lidarrApiKey
  }
  if (!file.slskdApiKey && !file.slskdApiKeyEnc && fromEnv.slskdApiKey) {
    merged.slskdApiKey = fromEnv.slskdApiKey
  }
  return normalize(merged)
}

export function loadAppSettings(): AppSettings {
  if (cache) return cache
  ensureDataDir()
  cache = mergeLoaded(readFileSettings(), envDefault())
  return cache
}

export function saveAppSettings(next: AppSettings): AppSettings {
  ensureDataDir()
  mkdirSync(DATA_DIR, { recursive: true })
  const normalized = normalize(next)
  const stored = {
    musicbrainzUrl: normalized.musicbrainzUrl,
    lidarrUrl: normalized.lidarrUrl,
    lidarrApiKeyEnc: normalized.lidarrApiKey ? encrypt(normalized.lidarrApiKey, secret()) : '',
    slskdUrl: normalized.slskdUrl,
    slskdApiKeyEnc: normalized.slskdApiKey ? encrypt(normalized.slskdApiKey, secret()) : '',
    slskdDownloadDir: normalized.slskdDownloadDir,
    lidarrDownloadDir: normalized.lidarrDownloadDir,
    lidarrRootFolder: normalized.lidarrRootFolder,
    qualityProfileId: normalized.qualityProfileId,
    metadataProfileId: normalized.metadataProfileId,
  }
  writeFileSync(SETTINGS_TMP, JSON.stringify(stored, null, 2) + '\n', { mode: 0o600 })
  renameSync(SETTINGS_TMP, SETTINGS_PATH)
  cache = normalized
  return cache
}

export function updateAppSettings(patch: Partial<AppSettings>): AppSettings {
  const cur = loadAppSettings()
  return saveAppSettings({ ...cur, ...patch })
}

/** Active MusicBrainz base for song search, or '' to use public musicbrainz.org. */
export function musicbrainzBaseUrl(): string {
  return loadAppSettings().musicbrainzUrl
}

export function lidarrConfigured(settings = loadAppSettings()): boolean {
  return Boolean(settings.lidarrUrl && settings.lidarrApiKey)
}

export function slskdConfigured(settings = loadAppSettings()): boolean {
  return Boolean(settings.slskdUrl && settings.slskdApiKey)
}

/** Lidarr is enough. slskd is used when both slskd URL and API key are set. */
export function acquireConfigured(settings = loadAppSettings()): boolean {
  return lidarrConfigured(settings)
}

export function acquireGrabber(settings = loadAppSettings()): 'slskd' | 'lidarr' {
  return slskdConfigured(settings) ? 'slskd' : 'lidarr'
}

export function publicAdminSettings() {
  const s = loadAppSettings()
  return {
    musicbrainzUrl: s.musicbrainzUrl,
    envDefaultMusicbrainzUrl: trimUrl(process.env.CIRRUS_MUSICBRAINZ_URL) || null,
    lidarrUrl: s.lidarrUrl,
    lidarrApiKeySet: Boolean(s.lidarrApiKey),
    slskdUrl: s.slskdUrl,
    slskdApiKeySet: Boolean(s.slskdApiKey),
    slskdDownloadDir: s.slskdDownloadDir,
    lidarrDownloadDir: s.lidarrDownloadDir,
    lidarrRootFolder: s.lidarrRootFolder,
    qualityProfileId: s.qualityProfileId,
    metadataProfileId: s.metadataProfileId,
    acquireConfigured: acquireConfigured(s),
    acquireGrabber: acquireGrabber(s),
  }
}
