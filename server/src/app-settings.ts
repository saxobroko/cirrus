import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DATA_DIR, ensureDataDir } from './db.js'

const SETTINGS_PATH = join(DATA_DIR, 'app-settings.json')
const SETTINGS_TMP = join(DATA_DIR, 'app-settings.json.tmp')

export type AppSettings = {
  /**
   * Optional MusicBrainz web-service base (LAN mirror). Empty = public
   * musicbrainz.org via the music downloads dashboard.
   * Example: http://192.168.2.203:30600
   */
  musicbrainzUrl: string
}

const DEFAULTS: AppSettings = {
  musicbrainzUrl: '',
}

function envDefault(): Partial<AppSettings> {
  const mb = (process.env.CIRRUS_MUSICBRAINZ_URL || '').trim().replace(/\/+$/, '')
  return mb ? { musicbrainzUrl: mb } : {}
}

let cache: AppSettings | null = null

function normalize(raw: Partial<AppSettings> | null | undefined): AppSettings {
  const url = typeof raw?.musicbrainzUrl === 'string' ? raw.musicbrainzUrl.trim().replace(/\/+$/, '') : ''
  return { musicbrainzUrl: url }
}

export function loadAppSettings(): AppSettings {
  if (cache) return cache
  ensureDataDir()
  const fromEnv = envDefault()
  // Env seeds only until an admin saves app-settings.json (then the file wins,
  // including an explicit empty URL to use public MusicBrainz).
  if (!existsSync(SETTINGS_PATH)) {
    cache = normalize({ ...DEFAULTS, ...fromEnv })
    return cache
  }
  try {
    const raw = JSON.parse(readFileSync(SETTINGS_PATH, 'utf8')) as Partial<AppSettings>
    cache = normalize(raw)
    return cache
  } catch {
    cache = normalize({ ...DEFAULTS, ...fromEnv })
    return cache
  }
}

export function saveAppSettings(next: AppSettings): AppSettings {
  ensureDataDir()
  mkdirSync(DATA_DIR, { recursive: true })
  const normalized = normalize(next)
  writeFileSync(SETTINGS_TMP, JSON.stringify(normalized, null, 2) + '\n', { mode: 0o600 })
  renameSync(SETTINGS_TMP, SETTINGS_PATH)
  cache = normalized
  return cache
}

export function updateAppSettings(patch: Partial<AppSettings>): AppSettings {
  const cur = loadAppSettings()
  return saveAppSettings({ ...cur, ...patch })
}

/** Active MusicBrainz base for song search, or '' to use the dashboard default (public). */
export function musicbrainzBaseUrl(): string {
  return loadAppSettings().musicbrainzUrl
}
