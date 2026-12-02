import SparkMD5 from 'spark-md5'
import type {
  Album,
  AlbumListType,
  Artist,
  Genre,
  Playlist,
  SearchResult,
  ServerConfig,
  Song,
  SubsonicResponse,
} from './types'
import { isCirrusLibraryMediaId, isLocalLibrary } from './types'
import {
  buildCloudflareHeaders,
  shouldUseServerProxy,
} from '../lib/cloudflare'
import { getApiBase, getHostAccessHeaders } from '../lib/api-base'
import { cirrusFetch } from '../lib/cirrus-fetch'
import { activeHostLanBase, activeMusicLanUrl, reportLanFailure } from '../lib/lan-route'
import { getToken } from './account'
import { idbGet, idbSet } from '../lib/idb'
import {
  isNetworkError,
  isOffline,
  OfflineError,
  reportNetworkFailure,
} from '../lib/network'
import {
  compoundQueryExpansions,
  filterSearchResults,
  mergeSearchResults,
  searchResultEmpty,
} from '../lib/search-expand'

const CLIENT_NAME = 'Cirrus'
const API_VERSION = '1.16.1'

function randomSalt(length = 12): string {
  const chars = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'
  const arr = new Uint8Array(length)
  crypto.getRandomValues(arr)
  return Array.from(arr, (b) => chars[b % chars.length]).join('')
}

/**
 * Auth params for one-shot API calls. Uses a fresh salt each time (fine for
 * JSON endpoints that are not used as long-lived media URLs).
 */
function authParams(config: ServerConfig): Record<string, string> {
  if (config.legacyAuth) {
    return {
      u: config.username,
      p: config.password,
      v: API_VERSION,
      c: CLIENT_NAME,
      f: 'json',
    }
  }
  const salt = randomSalt()
  const token = SparkMD5.hash(config.password + salt)
  return {
    u: config.username,
    t: token,
    s: salt,
    v: API_VERSION,
    c: CLIENT_NAME,
    f: 'json',
  }
}

/**
 * Stable auth for media URLs (stream / cover art). Reusing a session salt keeps
 * <audio src> and <img src> stable across React re-renders so the browser does
 * not constantly reload the media element.
 */
const mediaAuthCache = new Map<string, { salt: string; token: string; password: string }>()

function mediaAuthParams(config: ServerConfig): Record<string, string> {
  // Do NOT include f=json — stream/cover endpoints return binary; some servers
  // mis-handle f=json on media URLs.
  if (config.legacyAuth) {
    return {
      u: config.username,
      p: config.password,
      v: API_VERSION,
      c: CLIENT_NAME,
    }
  }
  const key = `${config.url}|${config.username}`
  const cached = mediaAuthCache.get(key)
  if (cached && cached.password === config.password) {
    return {
      u: config.username,
      t: cached.token,
      s: cached.salt,
      v: API_VERSION,
      c: CLIENT_NAME,
    }
  }
  const salt = randomSalt(16)
  const token = SparkMD5.hash(config.password + salt)
  mediaAuthCache.set(key, { salt, token, password: config.password })
  return {
    u: config.username,
    t: token,
    s: salt,
    v: API_VERSION,
    c: CLIENT_NAME,
  }
}

function localOrigin(): string {
  const api = getApiBase()
  if (api) return api
  try {
    if (typeof window !== 'undefined' && /^https?:/.test(window.location.protocol)) {
      return window.location.origin
    }
  } catch {
    /* ignore */
  }
  return ''
}

/** Route through the Cirrus proxy (Zero Trust) — never while the LAN URL answers */
function usesProxy(config: ServerConfig): boolean {
  return (
    !isLocalLibrary(config) &&
    !activeMusicLanUrl(config) &&
    shouldUseServerProxy(config.cloudflare)
  )
}

/** Media that must hit Cirrus `/rest` (local mode, or a library entity id). */
function viaCirrusLibrary(
  config: ServerConfig,
  mediaId?: string | null,
): boolean {
  return isLocalLibrary(config) || isCirrusLibraryMediaId(mediaId)
}

/** Cloudflare headers for requests that go straight to the music server */
export function musicDirectHeaders(config: ServerConfig): Record<string, string> {
  if (isLocalLibrary(config) || activeMusicLanUrl(config) || usesProxy(config)) return {}
  return buildCloudflareHeaders(config.cloudflare)
}

function baseUrl(config: ServerConfig, mediaId?: string | null): string {
  // Built-in Cirrus library — hit /rest on this Cirrus host (no Navidrome).
  // Also used for library entity ids while the account still points at Navidrome.
  if (viaCirrusLibrary(config, mediaId)) {
    return localOrigin()
  }
  const lan = activeMusicLanUrl(config)
  if (lan) return lan
  // Same-origin proxy when Cloudflare Zero Trust is enabled (service token / JWT)
  if (usesProxy(config)) {
    const api = getApiBase()
    if (api) return `${api}/api/proxy`
    return `${window.location.origin}/api/proxy`
  }
  return config.url.replace(/\/+$/, '')
}

function needsAccessToken(config: ServerConfig, mediaId?: string | null): boolean {
  return viaCirrusLibrary(config, mediaId) || usesProxy(config)
}

/**
 * GET a Subsonic URL with the right headers for the current route. If a LAN
 * route fails at the network level, drop to WAN and retry once.
 */
async function musicGet(
  config: ServerConfig,
  makeUrl: () => string,
  mediaId?: string | null,
): Promise<Response> {
  const library = viaCirrusLibrary(config, mediaId)
  const viaCirrus = library || usesProxy(config)
  const onLan = viaCirrus ? Boolean(activeHostLanBase()) : Boolean(activeMusicLanUrl(config))

  const headers: Record<string, string> = {}
  if (viaCirrus) {
    const token = getToken()
    if (token) headers.Authorization = `Bearer ${token}`
    Object.assign(headers, getHostAccessHeaders())
  } else {
    Object.assign(headers, musicDirectHeaders(config))
  }

  const url = makeUrl()
  try {
    return viaCirrus
      ? await cirrusFetch(url, { method: 'GET', headers, credentials: 'omit' })
      : await fetch(url, { method: 'GET', headers, credentials: 'omit' })
  } catch (err) {
    if (!onLan) throw err
    reportLanFailure(viaCirrus ? 'host' : 'music')
    return musicGet(config, makeUrl, mediaId)
  }
}

function buildUrl(
  config: ServerConfig,
  endpoint: string,
  params: Record<string, string | number | boolean | undefined> = {},
  opts?: { stableAuth?: boolean },
): string {
  const mediaId = typeof params.id === 'string' ? params.id : null
  const library = viaCirrusLibrary(config, mediaId)
  const root = baseUrl(config, mediaId).replace(/\/+$/, '')
  let origin = root
  if (!origin) {
    origin =
      typeof window !== 'undefined' && /^https?:/.test(window.location.protocol)
        ? window.location.origin
        : 'http://127.0.0.1'
  }
  // proxy base already ends with /api/proxy; local/external root is host
  const url = new URL(`${origin}/rest/${endpoint}`)
  // Library media authenticates with Cirrus bearer/access_token — Navidrome
  // u/t/s on those URLs is useless and can confuse older clients.
  const auth = library
    ? { v: API_VERSION, c: CLIENT_NAME, ...(opts?.stableAuth ? {} : { f: 'json' }) }
    : opts?.stableAuth
      ? mediaAuthParams(config)
      : authParams(config)
  const all = { ...auth, ...params }
  for (const [k, v] of Object.entries(all)) {
    if (v !== undefined && v !== '') url.searchParams.set(k, String(v))
  }
  if (needsAccessToken(config, mediaId)) {
    const token = getToken()
    if (token) url.searchParams.set('access_token', token)
  }
  return url.toString()
}

async function readSubsonicJson<T>(res: Response): Promise<T> {
  const text = await res.text()
  if (!text) throw new Error('Empty response from music server')

  const contentType = res.headers.get('content-type') || ''
  if (contentType.includes('text/html') || text.trimStart().startsWith('<')) {
    throw new Error(
      'Received HTML instead of JSON — Cloudflare Access login page or proxy error. Check Zero Trust credentials.',
    )
  }

  let json: SubsonicResponse<T> | { error?: string }
  try {
    json = JSON.parse(text) as SubsonicResponse<T> | { error?: string }
  } catch {
    const snippet = text.slice(0, 160).replace(/\s+/g, ' ')
    const truncated =
      !text.trimEnd().endsWith('}') && !text.trimEnd().endsWith(']')
        ? ' Response looks truncated — update Cirrus so the proxy buffers JSON API calls.'
        : ''
    throw new Error(
      `Music server returned invalid JSON (${snippet}…).${truncated}`,
    )
  }

  if ('error' in json && json.error && !('subsonic-response' in json)) {
    throw new Error(String(json.error))
  }

  const body = (json as SubsonicResponse<T>)['subsonic-response']
  if (!body) throw new Error('Invalid Subsonic response (missing subsonic-response)')
  if (body.status === 'failed') {
    throw new Error(body.error?.message || `Subsonic error ${body.error?.code}`)
  }
  return body as T
}

/** Read-only endpoints whose last response is kept on-device for offline use */
const OFFLINE_CACHEABLE = new Set([
  'getAlbumList2.view',
  'getAlbum.view',
  'getArtist.view',
  'getArtists.view',
  'getPlaylists.view',
  'getPlaylist.view',
  'getStarred2.view',
  'getGenres.view',
  'getSong.view',
  'getLyrics.view',
  'getLyricsBySongId.view',
  'getTopSongs.view',
  'search3.view',
])

function offlineCacheKey(
  config: ServerConfig,
  endpoint: string,
  params: Record<string, string | number | boolean | undefined>,
): string {
  const query = Object.entries(params)
    .filter(([, v]) => v !== undefined && v !== '')
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}=${v}`)
    .join('&')
  return `${config.url}|${config.username}|${endpoint}?${query}`
}

/** Entries written before timestamps were added are bare bodies (`at` = 0) */
interface CachedEntry<T> {
  cachedAt: number
  body: T
}

function unwrapCached<T>(raw: unknown): { body: T; at: number } | undefined {
  if (raw === undefined) return undefined
  if (raw && typeof raw === 'object' && 'cachedAt' in raw && 'body' in raw) {
    const entry = raw as CachedEntry<T>
    return { body: entry.body, at: entry.cachedAt }
  }
  return { body: raw as T, at: 0 }
}

/** Last stored response for a read-only call, without touching the network */
async function peekCached<T>(
  config: ServerConfig,
  endpoint: string,
  params: Record<string, string | number | boolean | undefined> = {},
): Promise<{ body: T; at: number } | undefined> {
  if (!OFFLINE_CACHEABLE.has(endpoint)) return undefined
  return unwrapCached<T>(await idbGet('api', offlineCacheKey(config, endpoint, params)))
}

export async function subsonicFetch<T>(
  config: ServerConfig,
  endpoint: string,
  params: Record<string, string | number | boolean | undefined> = {},
): Promise<T> {
  const cacheKey = OFFLINE_CACHEABLE.has(endpoint)
    ? offlineCacheKey(config, endpoint, params)
    : null
  const fromCache = async () =>
    cacheKey ? unwrapCached<T>(await idbGet('api', cacheKey))?.body : undefined

  // ping is how the reconnect loop finds out we're back
  if (isOffline() && endpoint !== 'ping.view') {
    const hit = await fromCache()
    if (hit !== undefined) return hit
    throw new OfflineError()
  }

  const mediaId = typeof params.id === 'string' ? params.id : null
  let res: Response
  try {
    res = await musicGet(config, () => buildUrl(config, endpoint, params), mediaId)
  } catch (err) {
    if (isNetworkError(err)) {
      if (endpoint !== 'ping.view') reportNetworkFailure()
      const hit = await fromCache()
      if (hit !== undefined) return hit
    }
    throw err
  }

  if (res.status === 302 || res.status === 401 || res.status === 403) {
    const text = await res.text().catch(() => '')
    if (
      res.headers.get('cf-mitigated') ||
      text.includes('cloudflare') ||
      text.includes('Access') ||
      res.status === 302
    ) {
      throw new Error(
        'Blocked by Cloudflare Zero Trust. Check your Access service token or JWT configuration.',
      )
    }
    throw new Error(`HTTP ${res.status}: ${res.statusText || text.slice(0, 80)}`)
  }

  if (!res.ok) {
    let detail = res.statusText || ''
    try {
      const errBody = JSON.parse(await res.clone().text()) as { error?: string }
      if (errBody.error) detail = errBody.error
    } catch {
      /* ignore */
    }
    throw new Error(detail ? `HTTP ${res.status}: ${detail}` : `HTTP ${res.status}`)
  }

  const body = await readSubsonicJson<T>(res)
  if (cacheKey) {
    void idbSet('api', cacheKey, { cachedAt: Date.now(), body } satisfies CachedEntry<T>)
  }
  return body
}

/** Like subsonicFetch but supports repeated query keys (songId, songIdToAdd, …). */
async function subsonicFetchMultiParam<T>(
  config: ServerConfig,
  endpoint: string,
  params: Record<string, string | number | boolean | undefined> = {},
  multi: [string, string][] = [],
): Promise<T> {
  const makeUrl = () => {
    const url = new URL(`${baseUrl(config)}/rest/${endpoint}`)
    const auth = authParams(config)
    for (const [k, v] of Object.entries({ ...auth, ...params })) {
      if (v !== undefined && v !== '') url.searchParams.set(k, String(v))
    }
    for (const [k, v] of multi) {
      url.searchParams.append(k, v)
    }
    if (usesProxy(config)) {
      const token = getToken()
      if (token) url.searchParams.set('access_token', token)
    }
    return url.toString()
  }
  const res = await musicGet(config, makeUrl)

  if (!res.ok) {
    let detail = res.statusText || ''
    try {
      const errBody = JSON.parse(await res.clone().text()) as { error?: string }
      if (errBody.error) detail = errBody.error
    } catch {
      /* ignore */
    }
    throw new Error(detail ? `HTTP ${res.status}: ${detail}` : `HTTP ${res.status}`)
  }
  return readSubsonicJson<T>(res)
}

export async function ping(config: ServerConfig) {
  return subsonicFetch<{
    status: string
    version: string
    type?: string
    serverVersion?: string
    openSubsonic?: boolean
  }>(config, 'ping.view')
}

export async function getAlbumList2(
  config: ServerConfig,
  type: AlbumListType = 'newest',
  size = 50,
  offset = 0,
  extra: Record<string, string | number | undefined> = {},
) {
  const body = await subsonicFetch<{ albumList2?: { album?: Album[] } }>(
    config,
    'getAlbumList2.view',
    { type, size, offset, ...extra },
  )
  return body.albumList2?.album ?? []
}

export async function getAlbum(config: ServerConfig, id: string) {
  const body = await subsonicFetch<{ album?: Album }>(config, 'getAlbum.view', { id })
  return body.album
}

export async function peekAlbum(config: ServerConfig, id: string) {
  const hit = await peekCached<{ album?: Album }>(config, 'getAlbum.view', { id })
  return hit?.body.album ? { value: hit.body.album, at: hit.at } : undefined
}

export async function getArtist(config: ServerConfig, id: string) {
  const body = await subsonicFetch<{
    artist?: Artist & { album?: Album[] }
  }>(config, 'getArtist.view', { id })
  return body.artist
}

export async function peekArtist(config: ServerConfig, id: string) {
  const hit = await peekCached<{ artist?: Artist & { album?: Album[] } }>(
    config,
    'getArtist.view',
    { id },
  )
  return hit?.body.artist ? { value: hit.body.artist, at: hit.at } : undefined
}

export async function getArtists(config: ServerConfig) {
  const body = await subsonicFetch<{
    artists?: { index?: { name: string; artist?: Artist[] }[] }
  }>(config, 'getArtists.view')
  const list: Artist[] = []
  for (const idx of body.artists?.index ?? []) {
    for (const a of idx.artist ?? []) list.push(a)
  }
  return list
}

async function search3Raw(config: ServerConfig, query: string, count: number) {
  const body = await subsonicFetch<{ searchResult3?: SearchResult }>(
    config,
    'search3.view',
    {
      query,
      artistCount: count,
      albumCount: count,
      songCount: count,
    },
  )
  return body.searchResult3 ?? {}
}

/**
 * Subsonic search3. For Navidrome/FTS servers, glued queries like "skywalker"
 * miss spaced titles ("Sky Walker") — when the primary hit is empty we retry
 * with compound-token splits. Always strip fuzzy false positives so "park"
 * does not keep "Patchwork" / "Pacific Daydream".
 */
export async function search3(config: ServerConfig, query: string, count = 20) {
  const primary = await search3Raw(config, query, count)
  const expansions = compoundQueryExpansions(query)
  let merged = primary
  if (expansions.length && searchResultEmpty(primary)) {
    const extras = await Promise.all(
      expansions.map((q) => search3Raw(config, q, count).catch(() => ({} as SearchResult))),
    )
    merged = mergeSearchResults(primary, ...extras)
  }
  return filterSearchResults(merged, query)
}

export async function getPlaylists(config: ServerConfig) {
  const body = await subsonicFetch<{ playlists?: { playlist?: Playlist[] } }>(
    config,
    'getPlaylists.view',
  )
  return body.playlists?.playlist ?? []
}

export async function getPlaylist(config: ServerConfig, id: string) {
  const body = await subsonicFetch<{ playlist?: Playlist }>(config, 'getPlaylist.view', {
    id,
  })
  return body.playlist
}

export async function peekPlaylist(config: ServerConfig, id: string) {
  const hit = await peekCached<{ playlist?: Playlist }>(config, 'getPlaylist.view', { id })
  return hit?.body.playlist ? { value: hit.body.playlist, at: hit.at } : undefined
}

/** Create a playlist. Optionally seed with song IDs. */
export async function createPlaylist(
  config: ServerConfig,
  name: string,
  songIds: string[] = [],
) {
  const params: Record<string, string | number | boolean | undefined> = { name }
  // Subsonic accepts repeated songId params; encode manually if needed
  const body = await subsonicFetchMultiParam<{ playlist?: Playlist }>(
    config,
    'createPlaylist.view',
    params,
    songIds.map((id) => ['songId', id]),
  )
  return body.playlist
}

/** Replace playlist name / add or remove songs by id. */
export async function updatePlaylist(
  config: ServerConfig,
  playlistId: string,
  opts: {
    name?: string
    comment?: string
    songIdsToAdd?: string[]
    songIndicesToRemove?: number[]
  } = {},
) {
  const params: Record<string, string | number | boolean | undefined> = {
    playlistId,
    name: opts.name,
    comment: opts.comment,
  }
  const multi: [string, string][] = []
  for (const id of opts.songIdsToAdd ?? []) multi.push(['songIdToAdd', id])
  for (const idx of opts.songIndicesToRemove ?? []) {
    multi.push(['songIndexToRemove', String(idx)])
  }
  await subsonicFetchMultiParam(config, 'updatePlaylist.view', params, multi)
}

export async function deletePlaylist(config: ServerConfig, id: string) {
  await subsonicFetch(config, 'deletePlaylist.view', { id })
}

/** Classic lyrics by artist + title (widely supported, including Navidrome). */
export async function getLyrics(
  config: ServerConfig,
  artist: string,
  title: string,
) {
  const body = await subsonicFetch<{
    lyrics?: { artist?: string; title?: string; value?: string }
  }>(config, 'getLyrics.view', { artist, title })
  return body.lyrics ?? null
}

/** OpenSubsonic structured / synced lyrics by song id. */
export async function getLyricsBySongId(config: ServerConfig, id: string) {
  try {
    const body = await subsonicFetch<{
      lyricsList?: {
        structuredLyrics?: {
          lang?: string
          kind?: string
          synced?: boolean
          displayArtist?: string
          displayTitle?: string
          offset?: number
          line?: { start?: number; value: string }[]
        }[]
      }
      // enhanced=true asks songLyrics v2 servers for translation / pronunciation tracks
    }>(config, 'getLyricsBySongId.view', { id, enhanced: true })
    return body.lyricsList?.structuredLyrics ?? []
  } catch {
    return []
  }
}

export async function getStarred2(config: ServerConfig) {
  const body = await subsonicFetch<{
    starred2?: { artist?: Artist[]; album?: Album[]; song?: Song[] }
  }>(config, 'getStarred2.view')
  return body.starred2 ?? {}
}

export async function getRandomSongs(config: ServerConfig, size = 50) {
  const body = await subsonicFetch<{ randomSongs?: { song?: Song[] } }>(
    config,
    'getRandomSongs.view',
    { size },
  )
  return body.randomSongs?.song ?? []
}

/** Top songs for an artist (Navidrome: needs Last.fm; falls back empty). */
export async function getTopSongs(config: ServerConfig, artist: string, count = 20) {
  try {
    const body = await subsonicFetch<{ topSongs?: { song?: Song[] } }>(
      config,
      'getTopSongs.view',
      { artist, count },
    )
    return body.topSongs?.song ?? []
  } catch {
    return []
  }
}

/** Similar songs for radio-from-track (OpenSubsonic / Last.fm). */
export async function getSimilarSongs2(config: ServerConfig, id: string, count = 50) {
  try {
    const body = await subsonicFetch<{ similarSongs2?: { song?: Song[] } }>(
      config,
      'getSimilarSongs2.view',
      { id, count },
    )
    return body.similarSongs2?.song ?? []
  } catch {
    return []
  }
}

export async function getSong(config: ServerConfig, id: string) {
  const body = await subsonicFetch<{ song?: Song }>(config, 'getSong.view', { id })
  return body.song ?? null
}

export async function getGenres(config: ServerConfig) {
  const body = await subsonicFetch<{ genres?: { genre?: Genre[] } }>(config, 'getGenres.view')
  return body.genres?.genre ?? []
}

/** `time` is when the song was played (ms) — queued offline plays keep their original time */
export async function scrobble(
  config: ServerConfig,
  id: string,
  submission = true,
  time = Date.now(),
) {
  await subsonicFetch(config, 'scrobble.view', { id, submission, time })
}

export async function star(config: ServerConfig, id: string) {
  await subsonicFetch(config, 'star.view', { id })
}

export async function unstar(config: ServerConfig, id: string) {
  await subsonicFetch(config, 'unstar.view', { id })
}

type RatingListener = (config: ServerConfig, id: string, rating: number) => void
const ratingListeners = new Set<RatingListener>()

/** Called after every rating the music server accepted */
export function onRatingSaved(fn: RatingListener): () => void {
  ratingListeners.add(fn)
  return () => ratingListeners.delete(fn)
}

/** Rate a song/album/artist 1–5, or 0 to clear. */
export async function setRating(config: ServerConfig, id: string, rating: number) {
  const r = Math.max(0, Math.min(5, Math.round(rating)))
  await subsonicFetch(config, 'setRating.view', { id, rating: r })
  for (const fn of ratingListeners) fn(config, id, r)
}

/** Build a stream URL. Stable query params — never regenerate mid-play. */
export function streamUrl(
  config: ServerConfig,
  id: string,
  opts?: {
    maxBitRate?: number
    format?: 'raw' | 'mp3' | 'aac'
    /** Start a transcode this many seconds in (ignored by the server for raw files) */
    timeOffset?: number
  },
): string {
  // `raw` = original file (best quality, may start slower for huge FLACs).
  // With maxBitRate + mp3/aac the server can transcode for snappier mobile start.
  const maxBitRate = opts?.maxBitRate
  const format =
    opts?.format ??
    (maxBitRate != null && maxBitRate > 0 ? 'mp3' : 'raw')
  const timeOffset = Math.floor(opts?.timeOffset ?? 0)
  return buildUrl(
    config,
    'stream.view',
    {
      id,
      ...(maxBitRate != null && maxBitRate > 0 ? { maxBitRate } : {}),
      format,
      ...(timeOffset > 0 ? { timeOffset } : {}),
      // NOTE: no `estimateContentLength`. On a transcode Navidrome's estimate
      // never matches the real encoded size; WebKit trusts the first response's
      // Content-Length, and on pause/resume asks for the "missing" tail past the
      // real end → 416 Range Not Satisfiable in a tight retry loop, track dead
      // until skipped. Raw files have a real size anyway; transcodes stream
      // chunked (duration comes from song metadata for the seek bar).
    },
    { stableAuth: true },
  )
}

/** In-flight stream prefetches so we don't double-hit the same track */
const streamPrefetchInflight = new Set<string>()

type StreamFormatOpts = { maxBitRate?: number; format?: 'raw' | 'mp3' | 'aac' }

/**
 * When a full (offset 0) transcode of a track was first requested. Navidrome
 * finishes a transcode into its cache even after the client disconnects, and
 * once cached it serves the track with a Content-Length and byte ranges — so
 * a reload can resume inside the file instead of starting a new live transcode.
 */
const transcodeStartedAt = new Map<string, number>()
/** A ~4 min track transcodes in ~6s on the NAS; leave a little headroom */
const TRANSCODE_CACHED_AFTER_MS = 8_000

const transcodeKey = (id: string, opts?: StreamFormatOpts) =>
  `${id}|${opts?.maxBitRate ?? 'raw'}|${opts?.format ?? ''}`

export function noteTranscodeStarted(id: string, opts?: StreamFormatOpts) {
  const key = transcodeKey(id, opts)
  if (!transcodeStartedAt.has(key)) transcodeStartedAt.set(key, Date.now())
  while (transcodeStartedAt.size > 50) {
    const oldest = transcodeStartedAt.keys().next().value
    if (oldest === undefined) break
    transcodeStartedAt.delete(oldest)
  }
}

export function forgetTranscode(id: string, opts?: StreamFormatOpts) {
  transcodeStartedAt.delete(transcodeKey(id, opts))
}

export function transcodeLikelyCached(id: string, opts?: StreamFormatOpts): boolean {
  const at = transcodeStartedAt.get(transcodeKey(id, opts))
  return at != null && Date.now() - at >= TRANSCODE_CACHED_AFTER_MS
}

/**
 * Warm TCP/TLS + server for the next track.
 *
 * IMPORTANT: never put Range responses into the HTTP cache (`force-cache`).
 * Browsers can treat a partial 206 as the full body for that URL, then
 * <audio> only gets the first ~1MB and streaming "breaks" for that track.
 * Use `no-store` so we only warm the connection / origin, not poison cache.
 */
export function prefetchStream(
  config: ServerConfig,
  id: string,
  opts?: { maxBitRate?: number; format?: 'raw' | 'mp3' | 'aac' },
): void {
  try {
    const key = `${id}|${opts?.maxBitRate ?? 'raw'}|${opts?.format ?? ''}`
    if (streamPrefetchInflight.has(key)) return
    streamPrefetchInflight.add(key)
    // Allow re-prefetch after a while (e.g. looped playlist)
    window.setTimeout(() => streamPrefetchInflight.delete(key), 90_000)

    const url = streamUrl(config, id, opts)
    if (opts?.maxBitRate) noteTranscodeStarted(id, opts)
    // Small first slice only — enough to open the file handle / TLS session
    const end = opts?.maxBitRate ? 131_071 : 262_143 // 128KB vs 256KB
    let sameOrigin = false
    try {
      sameOrigin = new URL(url, window.location.href).origin === window.location.origin
    } catch {
      /* ignore */
    }
    const creds: RequestCredentials = sameOrigin ? 'include' : 'omit'
    void fetch(url, {
      method: 'GET',
      headers: { Range: `bytes=0-${end}` },
      mode: 'cors',
      credentials: creds,
      // MUST be no-store — see comment above
      cache: 'no-store',
    }).catch(() => {})
  } catch {
    /* ignore */
  }
}

/**
 * Lightweight next-track warm via a muted audio element.
 * preload="metadata" only — never "auto" (that would open a full second
 * download and starve the currently playing track).
 */
const preloadAudioPool: HTMLAudioElement[] = []

export function preloadTrackAudio(
  config: ServerConfig,
  id: string,
  opts?: { maxBitRate?: number; format?: 'raw' | 'mp3' | 'aac' },
): void {
  try {
    if (typeof Audio === 'undefined') return
    const url = streamUrl(config, id, opts)
    let el = preloadAudioPool.find((a) => a.dataset.songId === id)
    if (el && el.src === url) return
    if (!el) {
      el = new Audio()
      el.preload = 'metadata'
      el.muted = true
      ;(el as HTMLAudioElement & { playsInline?: boolean }).playsInline = true
      preloadAudioPool.push(el)
      while (preloadAudioPool.length > 2) {
        const old = preloadAudioPool.shift()
        if (old) {
          old.removeAttribute('src')
          old.load()
        }
      }
    }
    el.dataset.songId = id
    if (el.src !== url) {
      el.preload = 'metadata'
      el.src = url
      el.load()
    }
  } catch {
    /* ignore */
  }
}

export function coverArtUrl(
  config: ServerConfig,
  id: string | undefined,
  size = 300,
): string | null {
  if (!id) return null
  return buildUrl(config, 'getCoverArt.view', { id, size }, { stableAuth: true })
}

export function downloadUrl(config: ServerConfig, id: string): string {
  return buildUrl(config, 'download.view', { id }, { stableAuth: true })
}

/**
 * Headers a native request (outside the web view) needs on the current route:
 * Cirrus bearer + host Access when going through Cirrus, music-server Access
 * headers when talking to Navidrome directly.
 *
 * Pass `mediaId` when known so library tracks still get Cirrus auth while the
 * account music server is external Navidrome.
 */
export function nativeMediaHeaders(
  config: ServerConfig,
  mediaId?: string | null,
): Record<string, string> {
  if (needsAccessToken(config, mediaId)) {
    const headers: Record<string, string> = { ...getHostAccessHeaders() }
    const token = getToken()
    if (token) headers.Authorization = `Bearer ${token}`
    return headers
  }
  return musicDirectHeaders(config)
}

export type DownloadQuality = 'mp3-320' | 'mp3-192' | 'original'

/** URL + file extension for saving a track to the device */
export function offlineTrackSource(
  config: ServerConfig,
  song: Pick<Song, 'id' | 'suffix'>,
  quality: DownloadQuality,
): { url: string; ext: string } {
  if (quality === 'original') {
    const ext = (song.suffix || 'mp3').toLowerCase().replace(/[^a-z0-9]/g, '') || 'mp3'
    return { url: downloadUrl(config, song.id), ext }
  }
  return {
    url: streamUrl(config, song.id, {
      maxBitRate: quality === 'mp3-192' ? 192 : 320,
      format: 'mp3',
    }),
    ext: 'mp3',
  }
}
