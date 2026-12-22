/**
 * ListenBrainz public stats + listens (https://listenbrainz.readthedocs.io).
 *
 * All read endpoints are public per username and send `Access-Control-Allow-Origin: *`,
 * so the client calls them directly — works the same for Navidrome and the
 * built-in library. Stats are computed in batches server-side: a 204 means
 * "not calculated yet" for that range, not an error.
 */

export const LISTENBRAINZ_API = 'https://api.listenbrainz.org'
export const LISTENBRAINZ_WEB = 'https://listenbrainz.org'

export type LbRange =
  | 'this_week'
  | 'this_month'
  | 'this_year'
  | 'week'
  | 'month'
  | 'year'
  | 'all_time'

export const LB_RANGES: { id: LbRange; label: string }[] = [
  { id: 'this_week', label: 'This week' },
  { id: 'this_month', label: 'This month' },
  { id: 'this_year', label: 'This year' },
  { id: 'all_time', label: 'All time' },
]

export class ListenBrainzError extends Error {
  status: number
  constructor(message: string, status: number) {
    super(message)
    this.status = status
  }
}

export interface LbTopArtist {
  artist_name: string
  artist_mbid?: string | null
  listen_count: number
}

export interface LbTopRelease {
  release_name: string
  artist_name: string
  release_mbid?: string | null
  caa_release_mbid?: string | null
  caa_id?: number | null
  listen_count: number
}

export interface LbTopRecording {
  track_name: string
  artist_name: string
  release_name?: string | null
  recording_mbid?: string | null
  release_mbid?: string | null
  caa_release_mbid?: string | null
  caa_id?: number | null
  listen_count: number
}

export interface LbActivityBucket {
  from_ts: number
  to_ts: number
  time_range: string
  listen_count: number
}

export interface LbListen {
  listened_at?: number
  playing_now?: boolean
  track_metadata: {
    artist_name: string
    track_name: string
    release_name?: string | null
    additional_info?: {
      duration_ms?: number
      release_mbid?: string
      recording_mbid?: string
      submission_client?: string
      /** Set on listens stored by Cirrus */
      cirrus_song_id?: string
      cirrus_source?: 'cirrus' | 'import' | 'listenbrainz' | 'spotify'
    }
    mbid_mapping?: {
      recording_mbid?: string
      release_mbid?: string
      caa_release_mbid?: string
      caa_id?: number
    } | null
  }
}

export interface LbStatsPage<T> {
  items: T[]
  total: number
  lastUpdated: number | null
}

const cache = new Map<string, { at: number; data: unknown }>()
const CACHE_MS = 5 * 60_000

async function lbGet<T>(path: string, opts?: { fresh?: boolean }): Promise<T | null> {
  const url = `${LISTENBRAINZ_API}${path}`
  const hit = cache.get(url)
  if (!opts?.fresh && hit && Date.now() - hit.at < CACHE_MS) return hit.data as T | null
  let res: Response
  try {
    res = await fetch(url, {
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(15_000),
    })
  } catch (err) {
    if (err instanceof DOMException && err.name === 'TimeoutError') {
      throw new ListenBrainzError('ListenBrainz is slow to respond — try again', 0)
    }
    throw err
  }
  if (res.status === 204) {
    cache.set(url, { at: Date.now(), data: null })
    return null
  }
  if (res.status === 404) throw new ListenBrainzError('User not found on ListenBrainz', 404)
  if (res.status === 429) throw new ListenBrainzError('ListenBrainz rate limit — try again shortly', 429)
  if (!res.ok) throw new ListenBrainzError(`ListenBrainz error ${res.status}`, res.status)
  const data = (await res.json()) as T
  cache.set(url, { at: Date.now(), data })
  return data
}

export function clearListenBrainzCache() {
  cache.clear()
}

const enc = encodeURIComponent

export async function getListenCount(user: string): Promise<number> {
  const body = await lbGet<{ payload?: { count?: number } }>(`/1/user/${enc(user)}/listen-count`)
  return body?.payload?.count ?? 0
}

export async function getRecentListens(
  user: string,
  count = 25,
  opts?: { fresh?: boolean; maxTs?: number },
): Promise<LbListen[]> {
  const before = opts?.maxTs ? `&max_ts=${opts.maxTs}` : ''
  const body = await lbGet<{ payload?: { listens?: LbListen[] } }>(
    `/1/user/${enc(user)}/listens?count=${count}${before}`,
    opts,
  )
  return body?.payload?.listens ?? []
}

export async function getPlayingNow(user: string): Promise<LbListen | null> {
  const body = await lbGet<{ payload?: { listens?: LbListen[] } }>(
    `/1/user/${enc(user)}/playing-now`,
    { fresh: true },
  )
  return body?.payload?.listens?.[0] ?? null
}

type StatsKey = 'artists' | 'releases' | 'recordings'

async function getTop<T>(
  user: string,
  kind: StatsKey,
  range: LbRange,
  count: number,
): Promise<LbStatsPage<T> | null> {
  const body = await lbGet<{
    payload?: Record<string, unknown> & { last_updated?: number }
  }>(`/1/stats/user/${enc(user)}/${kind}?range=${range}&count=${count}`)
  const p = body?.payload
  if (!p) return null
  const totalKey = `total_${kind.replace(/s$/, '')}_count`
  return {
    items: (p[kind] as T[] | undefined) ?? [],
    total: typeof p[totalKey] === 'number' ? (p[totalKey] as number) : 0,
    lastUpdated: p.last_updated ?? null,
  }
}

export const getTopArtists = (user: string, range: LbRange, count = 10) =>
  getTop<LbTopArtist>(user, 'artists', range, count)

export const getTopReleases = (user: string, range: LbRange, count = 10) =>
  getTop<LbTopRelease>(user, 'releases', range, count)

export const getTopRecordings = (user: string, range: LbRange, count = 10) =>
  getTop<LbTopRecording>(user, 'recordings', range, count)

export async function getListeningActivity(
  user: string,
  range: LbRange,
): Promise<LbActivityBucket[] | null> {
  const body = await lbGet<{ payload?: { listening_activity?: LbActivityBucket[] } }>(
    `/1/stats/user/${enc(user)}/listening-activity?range=${range}`,
  )
  return body?.payload?.listening_activity ?? null
}

/** Cover Art Archive thumbnail for a release (250px is plenty for list rows). */
export function caaThumb(
  item: { caa_release_mbid?: string | null; caa_id?: number | null; release_mbid?: string | null },
  size: 250 | 500 = 250,
): string | null {
  if (item.caa_release_mbid && item.caa_id) {
    return `https://coverartarchive.org/release/${item.caa_release_mbid}/${item.caa_id}-${size}.jpg`
  }
  const mbid = item.caa_release_mbid || item.release_mbid
  return mbid ? `https://coverartarchive.org/release/${mbid}/front-${size}` : null
}

export function listenCover(l: LbListen): string | null {
  const m = l.track_metadata.mbid_mapping
  return caaThumb({
    caa_release_mbid: m?.caa_release_mbid,
    caa_id: m?.caa_id,
    release_mbid: m?.release_mbid || l.track_metadata.additional_info?.release_mbid,
  })
}

export function profileUrl(user: string): string {
  return `${LISTENBRAINZ_WEB}/user/${enc(user)}/`
}

export function normalizeLbUser(raw: string): string {
  let t = raw.trim()
  const m = t.match(/listenbrainz\.org\/user\/([^/?#]+)/i)
  if (m) t = decodeURIComponent(m[1])
  return t.replace(/^@/, '')
}
