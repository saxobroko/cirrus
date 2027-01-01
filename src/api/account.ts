import type { ServerConfig } from './types'
import {
  apiUrl,
  CF_ACCESS_HELP,
  getApiBase,
  looksLikeCloudflareAccess,
  setStoredApiBase,
  validateApiBaseUrl,
} from '../lib/api-base'
import { cirrusFetch, RequestTimeoutError, type CirrusFetchInit } from '../lib/cirrus-fetch'
import { activeHostLanBase, probeHostLan, reportLanFailure } from '../lib/lan-route'
import { NetworkError } from '../lib/network'

const TOKEN_KEY = 'cirrus-auth-token'

export function getToken(): string | null {
  return localStorage.getItem(TOKEN_KEY)
}

export function setToken(token: string | null) {
  if (token) {
    localStorage.setItem(TOKEN_KEY, token)
    // Cookie so same-origin media (/api/proxy streams) authenticate without custom headers
    const maxAge = 60 * 60 * 24 * 30
    document.cookie = `cirrus_token=${encodeURIComponent(token)}; Path=/; Max-Age=${maxAge}; SameSite=Lax`
  } else {
    localStorage.removeItem(TOKEN_KEY)
    document.cookie = 'cirrus_token=; Path=/; Max-Age=0; SameSite=Lax'
  }
}

export async function api<T>(path: string, init?: CirrusFetchInit): Promise<T> {
  const token = getToken()
  const url = apiUrl(path)
  const headers: Record<string, string> = {
    Accept: 'application/json',
    'Content-Type': 'application/json',
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
    ...(init?.headers as Record<string, string> | undefined),
  }

  let res: Response
  try {
    res = await cirrusFetch(url, {
      ...init,
      headers,
      credentials: 'omit',
      mode: 'cors',
      redirect: 'manual',
    })
  } catch (err) {
    if (activeHostLanBase()) {
      // A slow answer from a live LAN host shouldn't be resent over WAN
      const slow = err instanceof RequestTimeoutError && (await probeHostLan()) === 'lan'
      if (!slow) {
        reportLanFailure('host')
        return api<T>(path, init)
      }
    }
    const detail = err instanceof Error ? err.message : String(err)
    throw new NetworkError(
      `Could not reach Cirrus at ${url}. ` +
        `If this host is behind Cloudflare Access, turn on “Cirrus is behind Cloudflare Access” and paste a Service Token. ` +
        `(${detail})`,
    )
  }

  // CF Access often 302s to login HTML — treat as blocked
  if (res.type === 'opaqueredirect' || res.status === 0 || res.status === 302) {
    throw new Error(CF_ACCESS_HELP)
  }

  const text = await res.text()
  if (looksLikeCloudflareAccess(res, text)) {
    throw new Error(CF_ACCESS_HELP)
  }

  if (!res.ok) {
    let msg = `${res.status}`
    try {
      const j = JSON.parse(text) as { error?: string }
      if (j.error) msg = j.error
    } catch {
      if (text.trimStart().startsWith('<')) {
        throw new Error(CF_ACCESS_HELP)
      }
      msg = text.slice(0, 120) || msg
    }
    if (msg.includes('pattern') || msg.includes('Regex')) {
      msg =
        'Username must be letters, numbers, dots, underscores, or hyphens (2–64 chars).'
    }
    throw new Error(msg)
  }

  if (!text) return {} as T
  try {
    return JSON.parse(text) as T
  } catch {
    if (text.trimStart().startsWith('<')) {
      throw new Error(CF_ACCESS_HELP)
    }
    throw new Error('Cirrus returned non-JSON (is Zero Trust blocking the API?)')
  }
}

/** Ping /api/health — used by the login “Test connection” control */
export async function testCirrusConnection(baseOverride?: string): Promise<{
  ok: boolean
  url: string
  name?: string
  allowRegister?: boolean
}> {
  if (baseOverride != null && baseOverride.trim()) {
    const base = validateApiBaseUrl(baseOverride)
    setStoredApiBase(base)
  }
  const base = getApiBase()
  if (!base) {
    throw new Error('Enter a Cirrus server URL first.')
  }
  const url = `${base}/api/health`
  let res: Response
  try {
    res = await cirrusFetch(url, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      credentials: 'omit',
      mode: 'cors',
      redirect: 'manual',
    })
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err)
    throw new Error(
      `No response from ${url}. Check network / DNS. If behind Cloudflare Access, add a Service Token. (${detail})`,
    )
  }

  if (res.type === 'opaqueredirect' || res.status === 0 || res.status === 302) {
    throw new Error(CF_ACCESS_HELP)
  }

  const text = await res.text()
  if (looksLikeCloudflareAccess(res, text)) {
    throw new Error(CF_ACCESS_HELP)
  }
  if (!res.ok) {
    throw new Error(`Server responded HTTP ${res.status} at ${url}`)
  }
  let data: { ok?: boolean; name?: string; allowRegister?: boolean }
  try {
    data = JSON.parse(text) as typeof data
  } catch {
    throw new Error(CF_ACCESS_HELP)
  }
  return {
    ok: data.ok !== false,
    url,
    name: data.name,
    allowRegister: data.allowRegister,
  }
}

export type UserRole = 'admin' | 'user'

export interface AccountUser {
  id: string
  username: string
  displayName: string | null
  role?: UserRole
  isAdmin?: boolean
  createdAt: string
  hasServer: boolean
  sync?: {
    server: boolean
    preferences: boolean
    lastSyncedAt: string | null
  }
}

export interface AdminListUser {
  id: string
  username: string
  displayName: string | null
  role: UserRole
  isAdmin: boolean
  createdAt: string
  hasServer: boolean
}

export async function health() {
  return api<{
    ok: boolean
    allowRegister: boolean
    bootstrap?: boolean
    openRegistration?: boolean
    userCount?: number
    libraryEnabled?: boolean
    libraryReady?: boolean
    library?: {
      songs?: number
      albums?: number
      artists?: number
      lastScanAt?: string | null
      lastScanStatus?: string
    }
  }>('/api/health')
}

export async function libraryStatus() {
  return api<{
    enabled: boolean
    ready: boolean
    songs: number
    albums: number
    artists: number
    lastScanAt: string | null
    lastScanStatus: string
    lastScanError: string | null
    musicPaths: string[]
    scan?: {
      status: string
      filesSeen: number
      filesIndexed: number
      error: string | null
    }
  }>('/api/library/status')
}

export async function adminLibraryStatus() {
  return api<{
    enabled: boolean
    ready: boolean
    songs: number
    albums: number
    artists: number
    lastScanAt: string | null
    lastScanStatus: string
    lastScanError: string | null
    musicPaths: string[]
    scan?: {
      status: string
      filesSeen: number
      filesIndexed: number
      error: string | null
    }
  }>('/api/admin/library')
}

export async function adminLibraryScan(force = false) {
  return api<{ ok: boolean }>('/api/admin/library/scan', {
    method: 'POST',
    body: JSON.stringify({ force }),
  })
}

export type AdminAppSettings = {
  musicbrainzUrl: string
  envDefaultMusicbrainzUrl: string | null
  lidarrUrl: string
  lidarrApiKeySet: boolean
  slskdUrl: string
  slskdApiKeySet: boolean
  slskdDownloadDir: string
  lidarrDownloadDir: string
  lidarrRootFolder: string
  qualityProfileId: number
  metadataProfileId: number
  acquireConfigured: boolean
  acquireGrabber?: 'slskd' | 'lidarr'
}

export type AdminSettingsPatch = {
  musicbrainzUrl?: string
  lidarrUrl?: string
  lidarrApiKey?: string
  slskdUrl?: string
  slskdApiKey?: string
  slskdDownloadDir?: string
  lidarrDownloadDir?: string
  lidarrRootFolder?: string
  qualityProfileId?: number
  metadataProfileId?: number
}

export function adminGetSettings() {
  return api<AdminAppSettings>('/api/admin/settings')
}

export function adminPutSettings(body: AdminSettingsPatch) {
  return api<AdminAppSettings>('/api/admin/settings', {
    method: 'PUT',
    body: JSON.stringify(body),
  })
}

export function adminProbeMusicBrainz(url: string) {
  return api<{ ok: boolean; ms: number; error?: string }>('/api/admin/settings/musicbrainz-probe', {
    method: 'POST',
    body: JSON.stringify({ url }),
  })
}

export function adminProbeLidarr(url: string, apiKey?: string) {
  return api<{ ok: boolean; ms: number; error?: string }>('/api/admin/settings/lidarr-probe', {
    method: 'POST',
    body: JSON.stringify({ url, apiKey }),
  })
}

export function adminProbeSlskd(url: string, apiKey?: string) {
  return api<{ ok: boolean; ms: number; error?: string }>('/api/admin/settings/slskd-probe', {
    method: 'POST',
    body: JSON.stringify({ url, apiKey }),
  })
}

export interface ImportNavidromeReport {
  ok: boolean
  stars: {
    remoteSongs: number
    matched: number
    unmatched: number
    samples: string[]
  }
  playlists: {
    remote: number
    created: number
    updated: number
    skippedEmpty: number
    songsMatched: number
    songsUnmatched: number
    samples: string[]
  }
  errors: string[]
}

/** Pull likes + playlists from remote Navidrome into local Cirrus library */
export async function importFromNavidrome(body: {
  url: string
  username: string
  password: string
  legacyAuth?: boolean
  importStars?: boolean
  importPlaylists?: boolean
  replacePlaylists?: boolean
  cloudflare?: {
    mode?: 'none' | 'service-token' | 'jwt' | 'custom'
    clientId?: string
    clientSecret?: string
    jwt?: string
    customHeaders?: Record<string, string>
  }
}) {
  return api<{ report: ImportNavidromeReport }>('/api/me/import/navidrome', {
    method: 'POST',
    body: JSON.stringify(body),
  })
}

export async function register(username: string, password: string) {
  const data = await api<{ token: string; user: AccountUser }>('/api/auth/register', {
    method: 'POST',
    body: JSON.stringify({ username, password }),
  })
  setToken(data.token)
  return data
}

export async function login(username: string, password: string) {
  const data = await api<{ token: string; user: AccountUser }>('/api/auth/login', {
    method: 'POST',
    body: JSON.stringify({ username, password }),
  })
  setToken(data.token)
  return data
}

export async function me() {
  return api<{ user: AccountUser }>('/api/auth/me')
}

export async function fetchServerConfig() {
  return api<{ server: ServerConfig | null }>('/api/me/server')
}

export async function saveServerConfig(server: ServerConfig) {
  return api<{ server: ServerConfig }>('/api/me/server', {
    method: 'PUT',
    body: JSON.stringify(server),
  })
}

export async function testServerConfig(server: ServerConfig) {
  return api<{
    ok: boolean
    type?: string
    version?: string
    serverVersion?: string
    openSubsonic?: boolean
  }>('/api/me/server/test', {
    method: 'POST',
    body: JSON.stringify(server),
  })
}

export async function deleteServerConfig() {
  return api<{ ok: boolean }>('/api/me/server', { method: 'DELETE' })
}

export async function fetchPreferences() {
  return api<{ preferences: Record<string, unknown> }>('/api/me/preferences')
}

export async function savePreferences(preferences: Record<string, unknown>) {
  return api<{ preferences: Record<string, unknown>; user?: AccountUser }>(
    '/api/me/preferences',
    {
      method: 'PUT',
      body: JSON.stringify({ preferences }),
    },
  )
}

export async function translateLyricsOnServer(lines: string[], targetLang: string) {
  return api<{
    translations: string[]
    sourceLang: string | null
    targetLang: string
    provider: 'gtx' | 'mymemory' | 'passthrough'
  }>('/api/lyrics/translate', {
    method: 'POST',
    body: JSON.stringify({ lines, targetLang }),
  })
}

export async function requestLyricsGeneration(song: {
  title: string
  artist?: string
  duration?: number
}) {
  return api<{
    status: 'queued' | 'already-queued' | 'has-lyrics' | 'not-in-library' | 'disabled'
  }>('/api/lyrics/generate', {
    method: 'POST',
    body: JSON.stringify(song),
  })
}

export async function updateProfile(displayName: string) {
  return api<{ user: AccountUser }>('/api/me/profile', {
    method: 'PUT',
    body: JSON.stringify({ displayName }),
  })
}

export async function changePassword(currentPassword: string, newPassword: string) {
  return api<{ ok: boolean }>('/api/me/password', {
    method: 'POST',
    body: JSON.stringify({ currentPassword, newPassword }),
  })
}

/** Permanently delete the signed-in Cirrus account on this host. */
export async function deleteMyAccount() {
  return api<{ ok: boolean }>('/api/me', { method: 'DELETE' })
}

export function logout() {
  setToken(null)
}

// ── Admin ────────────────────────────────────────────

export async function adminListUsers() {
  return api<{ users: AdminListUser[]; openRegistration: boolean }>(
    '/api/admin/users',
  )
}

export async function adminCreateUser(input: {
  username: string
  password: string
  role?: UserRole
}) {
  return api<{ user: AdminListUser }>('/api/admin/users', {
    method: 'POST',
    body: JSON.stringify(input),
  })
}

export async function adminUpdateUser(
  id: string,
  input: { role?: UserRole; password?: string },
) {
  return api<{ user: AdminListUser }>(`/api/admin/users/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    body: JSON.stringify(input),
  })
}

export async function adminDeleteUser(id: string) {
  return api<{ ok: boolean }>(`/api/admin/users/${encodeURIComponent(id)}`, {
    method: 'DELETE',
  })
}

// ── Admin · beets library tools ──────────────────────

export type BeetsJobStatus = 'running' | 'done' | 'failed' | 'cancelled'

export interface BeetsJob {
  id: string
  action: string
  label: string
  status: BeetsJobStatus
  startedAt: string
  endedAt: string | null
  exitCode: number | null
  lineCount: number
  progress: BeetsProgress | null
}

export interface BeetsProgress {
  step: number
  steps: number
  label: string
  unit: 'songs' | 'albums' | null
  done: number
  total: number | null
  stepStartedAt: string
}

export interface BeetsAction {
  id: string
  label: string
  description: string
  group: 'import' | 'metadata' | 'files' | 'report'
  destructive: boolean
  unavailable: string | null
}

export interface BeetsStatus {
  available: boolean
  version: string | null
  error: string | null
  libraryDir: string
  libraryWritable: boolean
  inbox: string
  inboxExists: boolean
  configPath: string
  actions: BeetsAction[]
  current: BeetsJob | null
  jobs: BeetsJob[]
}

export async function adminBeetsStatus() {
  return api<BeetsStatus>('/api/admin/beets')
}

export async function adminBeetsRun(action: string, options: { asis?: boolean } = {}) {
  return api<{ job: BeetsJob }>('/api/admin/beets/run', {
    method: 'POST',
    body: JSON.stringify({ action, options }),
  })
}

export async function adminBeetsJob(id: string, since = 0) {
  return api<{ job: BeetsJob; lines: string[]; next: number }>(
    `/api/admin/beets/jobs/${encodeURIComponent(id)}?since=${since}`,
  )
}

export interface BeetsNeed {
  count: number
  of: number | null
  unit: 'songs' | 'albums'
  text: string
  clear?: string
}

export interface BeetsNeeds {
  computedAt: string
  beetsSongs: number | null
  beetsAlbums: number | null
  librarySongs: number | null
  items: Record<string, BeetsNeed[]>
  error: string | null
}

export async function adminBeetsNeeds(refresh = false) {
  return api<BeetsNeeds>(`/api/admin/beets/needs${refresh ? '?refresh=1' : ''}`)
}

export async function adminBeetsCancel() {
  return api<{ ok: boolean }>('/api/admin/beets/cancel', { method: 'POST', body: '{}' })
}

export async function adminBeetsConfig() {
  return api<{ path: string; text: string }>('/api/admin/beets/config')
}

export async function adminBeetsSaveConfig(text: string) {
  return api<{ ok: boolean }>('/api/admin/beets/config', {
    method: 'PUT',
    body: JSON.stringify({ text }),
  })
}
