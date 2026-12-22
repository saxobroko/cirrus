/**
 * Listen history stored on the Cirrus server — the primary source for Stats.
 *
 * Cirrus records every play itself (plus an imported ListenBrainz export and
 * periodic pulls of newer ListenBrainz listens), and serves stats in the same
 * shapes as the ListenBrainz API. When the server can't answer (signed out,
 * older server without /api/listens, nothing stored yet) Stats falls back to
 * the public ListenBrainz API for the configured username.
 */
import { unzipSync } from 'fflate'
import type { Song } from './types'
import { api, getToken } from './account'
import {
  getListenCount,
  getListeningActivity,
  getPlayingNow,
  getRecentListens,
  getTopArtists,
  getTopRecordings,
  getTopReleases,
  type LbActivityBucket,
  type LbListen,
  type LbRange,
  type LbStatsPage,
  type LbTopArtist,
  type LbTopRecording,
  type LbTopRelease,
} from './listenbrainz'

export interface LocalListenSummary {
  count: number
  firstListenedAt: number | null
  lastListenedAt: number | null
  sources: Partial<Record<'cirrus' | 'import' | 'listenbrainz' | 'spotify', number>>
  loved: number
  lastSyncAt: number | null
  lastSyncError: string | null
  syncing: boolean
  listenbrainzUser: string | null
}

const enc = encodeURIComponent

export function getLocalSummary(lbUser?: string): Promise<LocalListenSummary> {
  const q = lbUser ? `?lbUser=${enc(lbUser)}` : ''
  return api<LocalListenSummary>(`/api/listens/summary${q}`)
}

export type ListenSourceId = 'cirrus' | 'import' | 'listenbrainz' | 'spotify'

export interface ListenHistoryPage {
  listens: LbListen[]
  /** Pass back to fetch the next (older) page; null at the end */
  cursor: string | null
  /** Matching listens across all pages (first page only) */
  total: number | null
}

export function getListenHistory(opts: {
  count?: number
  cursor?: string | null
  from?: number
  to?: number
  q?: string
  source?: ListenSourceId | null
}): Promise<ListenHistoryPage> {
  const p = new URLSearchParams({ count: String(opts.count ?? 50) })
  if (opts.cursor) p.set('cursor', opts.cursor)
  if (opts.from != null) p.set('from', String(opts.from))
  if (opts.to != null) p.set('to', String(opts.to))
  if (opts.q?.trim()) p.set('q', opts.q.trim())
  if (opts.source) p.set('source', opts.source)
  return api<ListenHistoryPage>(`/api/listens/history?${p}`)
}

export function syncLocalListens(lbUser?: string): Promise<{ added: number }> {
  return api<{ added: number }>('/api/listens/sync', {
    method: 'POST',
    body: JSON.stringify(lbUser ? { lbUser } : {}),
  })
}

// ── Recording Cirrus plays ──

type SubmitListen = {
  listened_at?: number
  track_metadata: {
    artist_name: string
    track_name: string
    release_name?: string
    additional_info: Record<string, unknown>
  }
}

const QUEUE_KEY = 'cirrus-listen-queue'
const QUEUE_MAX = 2000
let flushing = false

function readQueue(): SubmitListen[] {
  try {
    const raw = JSON.parse(localStorage.getItem(QUEUE_KEY) || '[]') as unknown
    return Array.isArray(raw) ? (raw as SubmitListen[]) : []
  } catch {
    return []
  }
}

function writeQueue(items: SubmitListen[]) {
  try {
    if (items.length) localStorage.setItem(QUEUE_KEY, JSON.stringify(items.slice(-QUEUE_MAX)))
    else localStorage.removeItem(QUEUE_KEY)
  } catch {
    /* storage full — drop silently */
  }
}

function songListen(song: Song, listenedAtMs?: number): SubmitListen | null {
  if (!song.artist || !song.title) return null
  return {
    ...(listenedAtMs ? { listened_at: Math.floor(listenedAtMs / 1000) } : {}),
    track_metadata: {
      artist_name: song.artist,
      track_name: song.title,
      ...(song.album ? { release_name: song.album } : {}),
      additional_info: {
        submission_client: 'cirrus',
        cirrus_song_id: song.id,
        ...(song.duration ? { duration_ms: Math.round(song.duration * 1000) } : {}),
        ...(song.track ? { tracknumber: song.track } : {}),
      },
    },
  }
}

/** Queue a finished play for the Cirrus listen store; survives offline/app restarts */
export function submitListen(song: Song, listenedAtMs: number) {
  const listen = songListen(song, listenedAtMs)
  if (!listen) return
  writeQueue([...readQueue(), listen])
  void flushListenQueue()
}

export async function flushListenQueue() {
  if (flushing || !getToken()) return
  const pending = readQueue()
  if (!pending.length) return
  flushing = true
  try {
    await api('/api/listens/submit', {
      method: 'POST',
      body: JSON.stringify({ listen_type: 'single', payload: pending }),
    })
    // Plays queued while the request was in flight stay for next time
    writeQueue(readQueue().slice(pending.length))
  } catch {
    /* offline or older server — keep queued */
  } finally {
    flushing = false
  }
}

export function reportPlayingNow(song: Song) {
  const listen = songListen(song)
  if (!listen || !getToken()) return
  void api('/api/listens/submit', {
    method: 'POST',
    body: JSON.stringify({ listen_type: 'playing_now', payload: [listen] }),
  }).catch(() => {})
}

if (typeof window !== 'undefined') {
  window.addEventListener('online', () => void flushListenQueue())
}

// ── Ranges in the listener's timezone ──

/**
 * A ListenBrainz range, or a specific local calendar period:
 * `year:2018`, `month:2018-3` (1-based month) or `day:2018-3-14`.
 */
export type StatsRange =
  | LbRange
  | `year:${number}`
  | `month:${number}-${number}`
  | `day:${number}-${number}-${number}`

type Period =
  | { unit: 'year'; y: number }
  | { unit: 'month'; y: number; m: number }
  | { unit: 'day'; y: number; m: number; d: number }

function parsePeriod(range: StatsRange): Period | null {
  const p = /^(year|month|day):(\d{4})(?:-(\d{1,2}))?(?:-(\d{1,2}))?$/.exec(range)
  if (!p) return null
  const [, unit, y, m, d] = p
  if (unit === 'year') return { unit, y: Number(y) }
  if (unit === 'month' && m) return { unit, y: Number(y), m: Number(m) - 1 }
  if (unit === 'day' && m && d) return { unit, y: Number(y), m: Number(m) - 1, d: Number(d) }
  return null
}

/** Normalises to the `this_*` chips when the period is the current one. */
function periodRange(p: Period): StatsRange {
  const now = new Date()
  if (p.unit === 'year') return p.y === now.getFullYear() ? 'this_year' : `year:${p.y}`
  if (p.unit === 'month') {
    return p.y === now.getFullYear() && p.m === now.getMonth() ? 'this_month' : `month:${p.y}-${p.m + 1}`
  }
  return `day:${p.y}-${p.m + 1}-${p.d}`
}

/** Local [start, end) of the selected period; null for all time. */
function periodBounds(range: StatsRange): { start: Date; end: Date } | null {
  const now = new Date()
  const y = now.getFullYear()
  const m = now.getMonth()
  const p = parsePeriod(range)
  if (p?.unit === 'year') return { start: new Date(p.y, 0, 1), end: new Date(p.y + 1, 0, 1) }
  if (p?.unit === 'month') return { start: new Date(p.y, p.m, 1), end: new Date(p.y, p.m + 1, 1) }
  if (p?.unit === 'day') return { start: new Date(p.y, p.m, p.d), end: new Date(p.y, p.m, p.d + 1) }
  if (range === 'this_week' || range === 'week') {
    const monday = new Date(y, m, now.getDate() - ((now.getDay() + 6) % 7))
    return { start: monday, end: new Date(y, monday.getMonth(), monday.getDate() + 7) }
  }
  if (range === 'this_month' || range === 'month') return { start: new Date(y, m, 1), end: new Date(y, m + 1, 1) }
  if (range === 'this_year' || range === 'year') return { start: new Date(y, 0, 1), end: new Date(y + 1, 0, 1) }
  return null
}

export function rangeBoundsSec(range: StatsRange): { start: number; end: number } | null {
  const b = periodBounds(range)
  return b && { start: sec(b.start), end: sec(b.end) }
}

/** Short chip label for a specific period (null for the built-in ranges). */
export function rangeLabel(range: StatsRange): string | null {
  const p = parsePeriod(range)
  if (!p) return null
  const sameYear = p.y === new Date().getFullYear()
  if (p.unit === 'year') return String(p.y)
  if (p.unit === 'month') {
    return new Date(p.y, p.m, 1).toLocaleDateString(undefined, { month: 'short', ...(sameYear ? {} : { year: 'numeric' }) })
  }
  return new Date(p.y, p.m, p.d).toLocaleDateString(undefined, {
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    ...(sameYear ? {} : { year: 'numeric' }),
  })
}

/** The period one level down that an activity bucket stands for (year → month → day). */
export function drillRange(range: StatsRange, bucket: { from_ts: number; to_ts: number }): StatsRange | null {
  // Midpoint keeps UTC (ListenBrainz) and local-midnight (Cirrus) buckets on the right date
  const mid = new Date(((bucket.from_ts + bucket.to_ts) / 2) * 1000)
  const y = mid.getFullYear()
  const m = mid.getMonth()
  const unit = parsePeriod(range)?.unit
  if (range === 'all_time') return periodRange({ unit: 'year', y })
  if (unit === 'year' || range === 'this_year') return periodRange({ unit: 'month', y, m })
  if (unit === 'month' || range === 'this_month' || range === 'this_week') {
    return periodRange({ unit: 'day', y, m, d: mid.getDate() })
  }
  return null
}

/** One level up from a specific period (day → month → year → all time). */
export function parentRange(range: StatsRange): StatsRange {
  const p = parsePeriod(range)
  if (p?.unit === 'day') return periodRange({ unit: 'month', y: p.y, m: p.m })
  if (p?.unit === 'month') return periodRange({ unit: 'year', y: p.y })
  return 'all_time'
}

/** ListenBrainz only has the current and previous week/month/year. */
function lbRangeFor(range: StatsRange): LbRange | null {
  const p = parsePeriod(range)
  if (!p) return range as LbRange
  const now = new Date()
  if (p.unit === 'year') {
    return p.y === now.getFullYear() ? 'this_year' : p.y === now.getFullYear() - 1 ? 'year' : null
  }
  if (p.unit === 'month') {
    const back = (now.getFullYear() - p.y) * 12 + now.getMonth() - p.m
    return back === 0 ? 'this_month' : back === 1 ? 'month' : null
  }
  return null
}

interface RangeWindow {
  from: number
  to?: number
  edges: number[]
  labels: string[]
}

const sec = (d: Date) => Math.floor(d.getTime() / 1000)

function rangeWindow(range: StatsRange, firstListenedAt?: number | null): RangeWindow {
  const now = new Date()
  const edges: Date[] = []
  const labels: string[] = []
  const bounds = periodBounds(range)
  const unit = parsePeriod(range)?.unit
  const step = unit === 'day' ? 'hour' : unit === 'year' || range === 'this_year' || range === 'year' ? 'month' : 'day'
  if (!bounds) {
    const y = now.getFullYear()
    const firstYear = firstListenedAt ? new Date(firstListenedAt * 1000).getFullYear() : y - 10
    for (let yr = firstYear; yr <= y + 1; yr++) edges.push(new Date(yr, 0, 1))
    for (let yr = firstYear; yr <= y; yr++) labels.push(String(yr))
  } else {
    const s = bounds.start
    for (let i = 0; ; i++) {
      const edge =
        step === 'month'
          ? new Date(s.getFullYear(), i, 1)
          : step === 'hour'
            ? new Date(s.getFullYear(), s.getMonth(), s.getDate(), i)
            : new Date(s.getFullYear(), s.getMonth(), s.getDate() + i)
      edges.push(edge)
      if (edge >= bounds.end) break
      labels.push(
        step === 'month'
          ? edge.toLocaleDateString(undefined, { month: 'long' })
          : step === 'hour'
            ? `${i}:00`
            : range.endsWith('week')
              ? edge.toLocaleDateString(undefined, { weekday: 'long' })
              : `${edge.getDate()} ${edge.toLocaleDateString(undefined, { month: 'long' })}`,
      )
    }
  }
  // Drop buckets that haven't started yet
  let keep = edges.findIndex((d) => d > now)
  if (keep < 0) keep = edges.length - 1
  const cut = edges.slice(0, keep + 1)
  return {
    from: bounds ? sec(bounds.start) : 0,
    to: bounds ? sec(bounds.end) : undefined,
    edges: cut.map(sec),
    labels: labels.slice(0, cut.length - 1),
  }
}

// ── Stats sources ──

export interface StatsSource {
  kind: 'cirrus' | 'listenbrainz'
  listenCount(): Promise<number>
  recent(count: number): Promise<LbListen[]>
  playingNow(): Promise<LbListen | null>
  /** Whether stats exist for this range (ListenBrainz only has recent periods) */
  supports(range: StatsRange): boolean
  topRecordings(range: StatsRange, count: number): Promise<LbStatsPage<LbTopRecording> | null>
  topReleases(range: StatsRange, count: number): Promise<LbStatsPage<LbTopRelease> | null>
  topArtists(range: StatsRange, count: number): Promise<LbStatsPage<LbTopArtist> | null>
  activity(range: StatsRange): Promise<LbActivityBucket[] | null>
}

export function listenBrainzSource(user: string, opts?: { fresh?: boolean }): StatsSource {
  const lb = <T,>(range: StatsRange, load: (r: LbRange) => Promise<T>): Promise<T | null> => {
    const r = lbRangeFor(range)
    return r ? load(r) : Promise.resolve(null)
  }
  return {
    kind: 'listenbrainz',
    listenCount: () => getListenCount(user),
    recent: (count) => getRecentListens(user, count, opts),
    playingNow: () => getPlayingNow(user),
    supports: (range) => lbRangeFor(range) != null,
    topRecordings: (range, count) => lb(range, (r) => getTopRecordings(user, r, count)),
    topReleases: (range, count) => lb(range, (r) => getTopReleases(user, r, count)),
    topArtists: (range, count) => lb(range, (r) => getTopArtists(user, r, count)),
    activity: (range) => lb(range, (r) => getListeningActivity(user, r)),
  }
}

async function localTop<T>(
  kind: 'artists' | 'releases' | 'recordings',
  range: StatsRange,
  count: number,
): Promise<LbStatsPage<T>> {
  const { from, to } = rangeWindow(range)
  const body = await api<{ payload: Record<string, unknown> & { last_updated?: number } }>(
    `/api/listens/stats/${kind}?from=${from}${to ? `&to=${to}` : ''}&count=${count}`,
  )
  const p = body.payload
  const totalKey = `total_${kind.replace(/s$/, '')}_count`
  return {
    items: (p[kind] as T[] | undefined) ?? [],
    total: typeof p[totalKey] === 'number' ? (p[totalKey] as number) : 0,
    lastUpdated: p.last_updated ?? null,
  }
}

/**
 * Cirrus-stored stats. Each call falls back to ListenBrainz on failure when a
 * username is set, so a flaky server never blanks the page.
 */
export function cirrusSource(summary: LocalListenSummary, lbUser?: string): StatsSource {
  const remote = lbUser ? listenBrainzSource(lbUser) : null
  const withFallback = <T,>(local: () => Promise<T>, fallback?: () => Promise<T>) =>
    local().catch((err: unknown) => {
      if (fallback) return fallback()
      throw err
    })
  return {
    kind: 'cirrus',
    listenCount: () =>
      withFallback(
        () => api<LocalListenSummary>('/api/listens/summary').then((s) => s.count),
        remote?.listenCount,
      ),
    recent: (count) =>
      withFallback(
        () =>
          api<{ payload: { listens: LbListen[] } }>(`/api/listens/recent?count=${count}`).then(
            (b) => b.payload.listens,
          ),
        remote ? () => remote.recent(count) : undefined,
      ),
    // Plays in other apps only show up on ListenBrainz
    playingNow: () =>
      withFallback(
        async () => {
          const b = await api<{ payload: { listens: LbListen[] } }>('/api/listens/playing-now')
          return b.payload.listens[0] ?? (remote ? await remote.playingNow().catch(() => null) : null)
        },
        remote?.playingNow,
      ),
    supports: () => true,
    topRecordings: (range, count) =>
      withFallback(
        () => localTop<LbTopRecording>('recordings', range, count),
        remote ? () => remote.topRecordings(range, count) : undefined,
      ),
    topReleases: (range, count) =>
      withFallback(
        () => localTop<LbTopRelease>('releases', range, count),
        remote ? () => remote.topReleases(range, count) : undefined,
      ),
    topArtists: (range, count) =>
      withFallback(
        () => localTop<LbTopArtist>('artists', range, count),
        remote ? () => remote.topArtists(range, count) : undefined,
      ),
    activity: (range) =>
      withFallback(
        async () => {
          const w = rangeWindow(range, summary.firstListenedAt)
          const b = await api<{ counts: number[] }>(`/api/listens/activity?edges=${w.edges.join(',')}`)
          return b.counts.map((n, i) => ({
            from_ts: w.edges[i],
            to_ts: w.edges[i + 1],
            time_range: w.labels[i],
            listen_count: n,
          }))
        },
        remote ? () => remote.activity(range) : undefined,
      ),
  }
}

/**
 * Cirrus when it has listens stored, else ListenBrainz (or null with neither).
 */
export async function resolveStatsSource(
  lbUser: string,
  opts?: { fresh?: boolean },
): Promise<{ source: StatsSource; summary: LocalListenSummary | null } | null> {
  if (getToken()) {
    try {
      const summary = await getLocalSummary(lbUser || undefined)
      if (summary.count > 0) return { source: cirrusSource(summary, lbUser || undefined), summary }
    } catch {
      /* older server or unreachable — fall through */
    }
  }
  return lbUser ? { source: listenBrainzSource(lbUser, opts), summary: null } : null
}

// ── ListenBrainz export import ──

export interface ImportProgress {
  files: number
  filesDone: number
  inserted: number
  skipped: number
  feedback: number
}

const pick = (o: unknown, keys: string[]) => {
  if (!o || typeof o !== 'object') return undefined
  const src = o as Record<string, unknown>
  const out: Record<string, unknown> = {}
  for (const k of keys) if (src[k] != null) out[k] = src[k]
  return out
}

/** Keep only what the server stores — export lines carry a lot of extra ids */
function compactListen(raw: unknown): unknown {
  const o = raw as Record<string, unknown>
  const tm = (o?.track_metadata ?? {}) as Record<string, unknown>
  return {
    listened_at: o?.listened_at,
    recording_msid: o?.recording_msid,
    track_metadata: {
      track_name: tm.track_name,
      artist_name: tm.artist_name,
      release_name: tm.release_name,
      additional_info: pick(tm.additional_info, [
        'duration_ms',
        'duration',
        'recording_mbid',
        'release_mbid',
        'artist_mbids',
        'artist_names',
        'submission_client',
      ]),
      mbid_mapping: pick(tm.mbid_mapping, [
        'recording_mbid',
        'release_mbid',
        'caa_id',
        'caa_release_mbid',
        'artist_mbids',
        'artists',
      ]),
    },
  }
}

type ExportEntry = { name: string; read: () => Promise<string> }

const decoder = new TextDecoder()

async function exportEntries(files: File[]): Promise<ExportEntry[]> {
  const out: ExportEntry[] = []
  for (const file of files) {
    const path = file.webkitRelativePath || file.name
    if (/\.zip$/i.test(file.name)) {
      const bytes = new Uint8Array(await file.arrayBuffer())
      const names: string[] = []
      unzipSync(bytes, {
        filter: (f) => {
          names.push(f.name)
          return false
        },
      })
      for (const name of names) {
        out.push({
          name,
          // One entry at a time keeps memory to a single month's file
          read: async () => decoder.decode(unzipSync(bytes, { filter: (f) => f.name === name })[name]),
        })
      }
    } else {
      out.push({ name: path, read: () => file.text() })
    }
  }
  return out.filter((e) => e.name.endsWith('.jsonl') || isSpotifyEntry(e.name))
}

const isSpotifyEntry = (name: string) => /(^|\/)Streaming_History_Audio_[^/]*\.json$/i.test(name)

/** Spotify rows carry IP address and device details — send only what's stored */
function compactSpotifyRow(raw: unknown): unknown {
  return pick(raw, [
    'ts',
    'ms_played',
    'master_metadata_track_name',
    'master_metadata_album_artist_name',
    'master_metadata_album_album_name',
    'incognito_mode',
  ])
}

function parseLines(text: string): unknown[] {
  const out: unknown[] = []
  for (const line of text.split('\n')) {
    if (!line.trim()) continue
    try {
      out.push(JSON.parse(line))
    } catch {
      /* skip malformed line */
    }
  }
  return out
}

const BATCH = 2000

/** Import a ListenBrainz export (.zip, or its .jsonl files / extracted folder) */
export async function importListenBrainzExport(
  files: File[],
  onProgress: (p: ImportProgress) => void,
): Promise<ImportProgress> {
  const entries = await exportEntries(files)
  const spotifyFiles = entries.filter((e) => isSpotifyEntry(e.name))
  const listenFiles = entries.filter(
    (e) => e.name.endsWith('.jsonl') && !e.name.endsWith('feedback.jsonl'),
  )
  const feedbackFiles = entries.filter((e) => e.name.endsWith('feedback.jsonl'))
  if (!listenFiles.length && !feedbackFiles.length && !spotifyFiles.length) {
    throw new Error(
      'No listens found — choose a ListenBrainz export or Spotify Extended Streaming History (.zip or folder)',
    )
  }
  const p: ImportProgress = {
    files: entries.length,
    filesDone: 0,
    inserted: 0,
    skipped: 0,
    feedback: 0,
  }
  onProgress({ ...p })

  let batch: unknown[] = []
  let listenType: 'import' | 'spotify' = 'import'
  const send = async () => {
    if (!batch.length) return
    const r = await api<{ inserted: number; skipped: number }>('/api/listens/submit', {
      method: 'POST',
      body: JSON.stringify({ listen_type: listenType, payload: batch }),
    })
    p.inserted += r.inserted
    p.skipped += r.skipped
    batch = []
    onProgress({ ...p })
  }

  for (const entry of listenFiles) {
    for (const raw of parseLines(await entry.read())) {
      batch.push(compactListen(raw))
      if (batch.length >= BATCH) await send()
    }
    p.filesDone++
    onProgress({ ...p })
  }
  await send()

  // After ListenBrainz, so Spotify plays it already has are recognised as duplicates
  listenType = 'spotify'
  for (const entry of spotifyFiles) {
    let rows: unknown = []
    try {
      rows = JSON.parse(await entry.read())
    } catch {
      /* not a history file */
    }
    for (const raw of Array.isArray(rows) ? rows : []) {
      batch.push(compactSpotifyRow(raw))
      if (batch.length >= BATCH) await send()
    }
    await send()
    p.filesDone++
    onProgress({ ...p })
  }

  for (const entry of feedbackFiles) {
    const payload = parseLines(await entry.read())
    if (payload.length) {
      const r = await api<{ stored: number }>('/api/listens/feedback', {
        method: 'POST',
        body: JSON.stringify({ payload }),
      })
      p.feedback += r.stored
    }
    p.filesDone++
    onProgress({ ...p })
  }
  return p
}
