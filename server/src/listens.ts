/**
 * Local listen history — Cirrus's own copy of what ListenBrainz tracks.
 *
 * Listens arrive from Cirrus playback (app, built-in Subsonic scrobbles, DLNA
 * sessions), from an imported ListenBrainz export, and from incremental pulls
 * of the public ListenBrainz API (plays made in other clients). The same play
 * can reach us more than once (app + scrobble.view, or Navidrome → LB → pull),
 * so inserts skip a listen of the same track within a short window.
 *
 * Stats are returned in ListenBrainz API shapes so the client can swap sources.
 */
import { DatabaseSync, type StatementSync } from 'node:sqlite'
import { join } from 'node:path'
import { DATA_DIR, ensureDataDir } from './db.js'

const LB_API = 'https://api.listenbrainz.org'

export type ListenSource = 'cirrus' | 'import' | 'listenbrainz' | 'spotify'

export interface ListenInput {
  listenedAt: number
  trackName: string
  artistName: string
  releaseName?: string | null
  durationMs?: number | null
  recordingMbid?: string | null
  releaseMbid?: string | null
  artistMbid?: string | null
  caaReleaseMbid?: string | null
  caaId?: number | null
  recordingMsid?: string | null
  songId?: string | null
  client?: string | null
  /** Credited artists; empty → just `artistName` */
  artists?: { name: string; mbid?: string | null }[]
  /** How long it actually played (Spotify history) — bounds the duplicate window */
  playedMs?: number | null
}

type ListenRow = {
  listened_at: number
  track_name: string
  artist_name: string
  release_name: string | null
  duration_ms: number | null
  recording_mbid: string | null
  release_mbid: string | null
  caa_release_mbid: string | null
  caa_id: number | null
  song_id: string | null
  client: string | null
  source: ListenSource
}

let db: DatabaseSync | null = null
/** Bumped on every write so cached stats invalidate */
const versions = new Map<string, number>()

export function getListensDb(): DatabaseSync {
  if (db) return db
  ensureDataDir()
  db = new DatabaseSync(join(DATA_DIR, 'listens.db'))
  db.exec('PRAGMA journal_mode = WAL;')
  db.exec('PRAGMA foreign_keys = ON;')
  // All-time stats walk the whole history; the 8 MB default cache thrashes on it
  db.exec('PRAGMA cache_size = -65536;')
  db.exec(`
    CREATE TABLE IF NOT EXISTS listens (
      id INTEGER PRIMARY KEY,
      user_id TEXT NOT NULL,
      listened_at INTEGER NOT NULL,
      track_name TEXT NOT NULL,
      artist_name TEXT NOT NULL,
      release_name TEXT,
      track_key TEXT NOT NULL,
      artist_key TEXT NOT NULL,
      release_key TEXT,
      duration_ms INTEGER,
      recording_mbid TEXT,
      release_mbid TEXT,
      artist_mbid TEXT,
      caa_release_mbid TEXT,
      caa_id INTEGER,
      recording_msid TEXT,
      song_id TEXT,
      client TEXT,
      source TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_listens_user_time ON listens(user_id, listened_at);
    CREATE INDEX IF NOT EXISTS idx_listens_dedupe
      ON listens(user_id, artist_key, track_key, listened_at);
    -- Covering indexes so top albums / source counts never read whole rows
    CREATE INDEX IF NOT EXISTS idx_listens_release
      ON listens(user_id, artist_key, release_key, listened_at);
    CREATE INDEX IF NOT EXISTS idx_listens_source ON listens(user_id, source);

    -- Every credited artist per listen (feat. artists count too, like ListenBrainz)
    CREATE TABLE IF NOT EXISTS listen_artists (
      listen_id INTEGER NOT NULL REFERENCES listens(id) ON DELETE CASCADE,
      artist_key TEXT NOT NULL,
      artist_name TEXT NOT NULL,
      artist_mbid TEXT,
      PRIMARY KEY (listen_id, artist_key)
    );
    CREATE INDEX IF NOT EXISTS idx_listen_artists_key ON listen_artists(artist_key);

    CREATE TABLE IF NOT EXISTS listen_feedback (
      user_id TEXT NOT NULL,
      recording_key TEXT NOT NULL,
      recording_mbid TEXT,
      recording_msid TEXT,
      score INTEGER NOT NULL,
      created INTEGER NOT NULL,
      PRIMARY KEY (user_id, recording_key)
    );

    CREATE TABLE IF NOT EXISTS listen_meta (
      user_id TEXT NOT NULL,
      key TEXT NOT NULL,
      value TEXT NOT NULL,
      PRIMARY KEY (user_id, key)
    );
  `)
  return db
}

export function normKey(s: string): string {
  return s.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim()
}

/** Title without "(Remastered)", "- Radio Edit", "[feat. X]" — for matching across services */
export function titleCore(s: string): string {
  return normKey(s)
    .replace(/\s*[([].*?[)\]]/g, '')
    .replace(/\s+-\s+.*$/, '')
    .trim()
}

/** Spotify plays shorter than this don't count, matching scrobbler rules */
const SPOTIFY_MIN_PLAYED_MS = 30_000

/** One row of Spotify's Extended Streaming History (`Streaming_History_Audio_*.json`) */
export function fromSpotifyRow(raw: unknown): ListenInput | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Record<string, unknown>
  const trackName = str(r.master_metadata_track_name)
  const artistName = str(r.master_metadata_album_artist_name)
  const played = num(r.ms_played)
  const ended = typeof r.ts === 'string' ? Date.parse(r.ts) : NaN
  if (!trackName || !artistName || played == null || !Number.isFinite(ended)) return null
  if (played < SPOTIFY_MIN_PLAYED_MS || r.incognito_mode === true) return null
  return {
    // `ts` is when playback stopped
    listenedAt: Math.floor((ended - played) / 1000),
    trackName,
    artistName,
    releaseName: str(r.master_metadata_album_album_name),
    playedMs: played,
    client: 'spotify',
  }
}

function metaGet(userId: string, key: string): string | null {
  const row = getListensDb()
    .prepare('SELECT value FROM listen_meta WHERE user_id = ? AND key = ?')
    .get(userId, key) as { value: string } | undefined
  return row?.value ?? null
}

function metaSet(userId: string, key: string, value: string) {
  getListensDb()
    .prepare(
      `INSERT INTO listen_meta(user_id, key, value) VALUES(?, ?, ?)
       ON CONFLICT(user_id, key) DO UPDATE SET value = excluded.value`,
    )
    .run(userId, key, value)
}

function bump(userId: string) {
  versions.set(userId, (versions.get(userId) ?? 0) + 1)
}

const str = (v: unknown): string | null =>
  typeof v === 'string' && v.trim() ? v.trim() : null
const num = (v: unknown): number | null =>
  typeof v === 'number' && Number.isFinite(v) ? v : null

/** One listen in ListenBrainz JSON (export line, API response or submit payload) */
export function fromLbListen(raw: unknown): ListenInput | null {
  if (!raw || typeof raw !== 'object') return null
  const o = raw as Record<string, unknown>
  const tm = (o.track_metadata ?? {}) as Record<string, unknown>
  const info = (tm.additional_info ?? {}) as Record<string, unknown>
  const map = (tm.mbid_mapping ?? {}) as Record<string, unknown>
  const listenedAt = num(o.listened_at)
  const trackName = str(tm.track_name)
  const artistName = str(tm.artist_name)
  if (listenedAt == null || !trackName || !artistName) return null
  const firstOf = (v: unknown) => (Array.isArray(v) ? str(v[0]) : null)
  const durationMs =
    num(info.duration_ms) ?? (num(info.duration) != null ? num(info.duration)! * 1000 : null)
  let artists: { name: string; mbid?: string | null }[] = []
  if (Array.isArray(map.artists)) {
    artists = (map.artists as Record<string, unknown>[])
      .map((a) => ({ name: str(a?.artist_credit_name) ?? '', mbid: str(a?.artist_mbid) }))
      .filter((a) => a.name)
  } else if (Array.isArray(info.artist_names)) {
    const mbids = Array.isArray(info.artist_mbids) ? info.artist_mbids : []
    artists = (info.artist_names as unknown[])
      .map((n, i) => ({ name: str(n) ?? '', mbid: str(mbids[i]) }))
      .filter((a) => a.name)
  }
  return {
    listenedAt: Math.floor(listenedAt),
    trackName,
    artistName,
    releaseName: str(tm.release_name),
    durationMs: durationMs != null ? Math.round(durationMs) : null,
    recordingMbid: str(map.recording_mbid) ?? str(info.recording_mbid),
    releaseMbid: str(map.release_mbid) ?? str(info.release_mbid),
    artistMbid: firstOf(map.artist_mbids) ?? firstOf(info.artist_mbids),
    caaReleaseMbid: str(map.caa_release_mbid),
    caaId: num(map.caa_id),
    recordingMsid: str(o.recording_msid) ?? str(info.recording_msid),
    songId: str(info.cirrus_song_id),
    client: str(info.submission_client),
    artists,
  }
}

let stmts: {
  dupe: StatementSync
  dupeVsCirrus: StatementSync
  enrich: StatementSync
  insert: StatementSync
  window: StatementSync
  exact: StatementSync
  priorCredits: StatementSync
  insertCredit: StatementSync
} | null = null

function statements() {
  if (stmts) return stmts
  const d = getListensDb()
  stmts = {
    dupe: d.prepare(
      `SELECT 1 FROM listens
       WHERE user_id = ? AND artist_key = ? AND track_key = ?
         AND listened_at BETWEEN ? AND ? LIMIT 1`,
    ),
    dupeVsCirrus: d.prepare(
      `SELECT 1 FROM listens
       WHERE user_id = ? AND artist_key = ? AND track_key = ?
         AND (listened_at = ? OR (source = 'cirrus' AND listened_at BETWEEN ? AND ?)) LIMIT 1`,
    ),
    enrich: d.prepare(
      `SELECT recording_mbid, release_mbid, artist_mbid, caa_release_mbid, caa_id
       FROM listens
       WHERE user_id = ? AND artist_key = ? AND track_key = ? AND caa_release_mbid IS NOT NULL
       ORDER BY listened_at DESC LIMIT 1`,
    ),
    insert: d.prepare(
      `INSERT INTO listens(
        user_id, listened_at, track_name, artist_name, release_name,
        track_key, artist_key, release_key, duration_ms,
        recording_mbid, release_mbid, artist_mbid, caa_release_mbid, caa_id,
        recording_msid, song_id, client, source
      ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    ),
    window: d.prepare(
      `SELECT track_name, source FROM listens
       WHERE user_id = ? AND listened_at BETWEEN ? AND ?`,
    ),
    exact: d.prepare(
      `SELECT 1 FROM listens
       WHERE user_id = ? AND track_key = ? AND listened_at = ? AND source = ? LIMIT 1`,
    ),
    priorCredits: d.prepare(
      `SELECT artist_name, artist_mbid FROM listen_artists WHERE listen_id = (
         SELECT id FROM listens
         WHERE user_id = ? AND artist_key = ? AND track_key = ? AND source != 'cirrus'
         ORDER BY listened_at DESC LIMIT 1
       )`,
    ),
    insertCredit: d.prepare(
      `INSERT OR IGNORE INTO listen_artists(listen_id, artist_key, artist_name, artist_mbid)
       VALUES(?,?,?,?)`,
    ),
  }
  return stmts
}

/** Same track this close together is one play reported twice */
function dupeWindow(durationMs: number | null | undefined): number {
  return durationMs ? Math.max(10, Math.min(90, Math.floor(durationMs / 2000))) : 60
}

export function insertListens(
  userId: string,
  listens: ListenInput[],
  source: ListenSource,
): { inserted: number; skipped: number } {
  if (!listens.length) return { inserted: 0, skipped: 0 }
  const d = getListensDb()
  const s = statements()
  let inserted = 0
  d.exec('BEGIN')
  try {
    for (const l of listens) {
      const artistKey = normKey(l.artistName)
      const trackKey = normKey(l.trackName)
      const w = dupeWindow(l.durationMs)
      const core = titleCore(l.trackName)
      // Same title nearby from another source (artist may differ: Spotify only gives album artist)
      const nearbyTitle = (from: number, to: number, spotify: boolean) =>
        (s.window.all(userId, from, to) as { track_name: string; source: ListenSource }[]).some(
          (r) => (r.source === 'spotify') === spotify && titleCore(r.track_name) === core,
        )
      let dupe: unknown
      if (source === 'cirrus') {
        dupe = s.dupe.get(userId, artistKey, trackKey, l.listenedAt - w, l.listenedAt + w)
      } else if (source === 'spotify') {
        // Spotify keeps its own repeats; only exact re-imports and other sources' copies of a play
        const end = l.listenedAt + Math.ceil((l.playedMs ?? 0) / 1000)
        dupe =
          s.exact.get(userId, trackKey, l.listenedAt, 'spotify') ||
          nearbyTitle(l.listenedAt - 300, end + 60, false)
      } else {
        // ListenBrainz already dedupes its own listens; fuzzy-match Cirrus and Spotify copies
        dupe =
          s.dupeVsCirrus.get(userId, artistKey, trackKey, l.listenedAt, l.listenedAt - w, l.listenedAt + w) ||
          nearbyTitle(l.listenedAt - 120, l.listenedAt + 120, true)
      }
      if (dupe) continue
      let meta = {
        recording_mbid: l.recordingMbid ?? null,
        release_mbid: l.releaseMbid ?? null,
        artist_mbid: l.artistMbid ?? null,
        caa_release_mbid: l.caaReleaseMbid ?? null,
        caa_id: l.caaId ?? null,
      }
      // Cirrus plays carry no MusicBrainz ids — borrow them (and cover art) from earlier listens
      if (!meta.caa_release_mbid) {
        const prior = s.enrich.get(userId, artistKey, trackKey) as typeof meta | undefined
        if (prior) {
          meta = {
            recording_mbid: meta.recording_mbid ?? prior.recording_mbid,
            release_mbid: meta.release_mbid ?? prior.release_mbid,
            artist_mbid: meta.artist_mbid ?? prior.artist_mbid,
            caa_release_mbid: prior.caa_release_mbid,
            caa_id: prior.caa_id,
          }
        }
      }
      let credits = l.artists?.length ? l.artists : null
      if (!credits) {
        const prior = s.priorCredits.all(userId, artistKey, trackKey) as {
          artist_name: string
          artist_mbid: string | null
        }[]
        credits = prior.length
          ? prior.map((a) => ({ name: a.artist_name, mbid: a.artist_mbid }))
          : [{ name: l.artistName, mbid: meta.artist_mbid }]
      }
      const { lastInsertRowid } = s.insert.run(
        userId,
        l.listenedAt,
        l.trackName,
        l.artistName,
        l.releaseName ?? null,
        trackKey,
        artistKey,
        l.releaseName ? normKey(l.releaseName) : null,
        l.durationMs ?? null,
        meta.recording_mbid,
        meta.release_mbid,
        meta.artist_mbid,
        meta.caa_release_mbid,
        meta.caa_id,
        l.recordingMsid ?? null,
        l.songId ?? null,
        l.client ?? null,
        source,
      )
      for (const a of credits) {
        s.insertCredit.run(lastInsertRowid, normKey(a.name), a.name, a.mbid ?? null)
      }
      inserted++
    }
    d.exec('COMMIT')
  } catch (err) {
    d.exec('ROLLBACK')
    throw err
  }
  if (inserted) bump(userId)
  if (source === 'import') {
    // ListenBrainz high-water mark: incremental pulls stop here (runSync manages its own)
    const newest = Math.max(...listens.map((l) => l.listenedAt))
    const hw = Number(metaGet(userId, 'lb_high_water') || 0)
    if (newest > hw) metaSet(userId, 'lb_high_water', String(newest))
  }
  return { inserted, skipped: listens.length - inserted }
}

export function insertFeedback(
  userId: string,
  items: { score: number; created: number; recordingMbid?: string | null; recordingMsid?: string | null }[],
): number {
  const d = getListensDb()
  const stmt = d.prepare(
    `INSERT INTO listen_feedback(user_id, recording_key, recording_mbid, recording_msid, score, created)
     VALUES(?,?,?,?,?,?)
     ON CONFLICT(user_id, recording_key) DO UPDATE SET
       score = excluded.score, created = excluded.created
     WHERE excluded.created >= listen_feedback.created`,
  )
  let n = 0
  d.exec('BEGIN')
  try {
    for (const f of items) {
      const key = f.recordingMbid || f.recordingMsid
      if (!key) continue
      stmt.run(userId, key, f.recordingMbid ?? null, f.recordingMsid ?? null, f.score, f.created)
      n++
    }
    d.exec('COMMIT')
  } catch (err) {
    d.exec('ROLLBACK')
    throw err
  }
  return n
}

// ── Playing now (in memory; it's only meaningful while the track lasts) ──

const playingNow = new Map<string, { listen: ListenInput; until: number }>()

export function setPlayingNow(userId: string, listen: ListenInput | null) {
  if (!listen) {
    playingNow.delete(userId)
    return
  }
  const secs = listen.durationMs ? listen.durationMs / 1000 : 600
  playingNow.set(userId, { listen, until: Date.now() + (secs + 30) * 1000 })
}

export function getPlayingNow(userId: string): ListenInput | null {
  const hit = playingNow.get(userId)
  if (!hit) return null
  if (hit.until < Date.now()) {
    playingNow.delete(userId)
    return null
  }
  return hit.listen
}

// ── Reads (ListenBrainz API shapes) ──

function toLbListen(r: ListenRow) {
  return {
    listened_at: r.listened_at,
    track_metadata: {
      artist_name: r.artist_name,
      track_name: r.track_name,
      release_name: r.release_name,
      additional_info: {
        duration_ms: r.duration_ms ?? undefined,
        release_mbid: r.release_mbid ?? undefined,
        recording_mbid: r.recording_mbid ?? undefined,
        submission_client: r.client ?? undefined,
        cirrus_song_id: r.song_id ?? undefined,
        cirrus_source: r.source,
      },
      mbid_mapping: r.caa_release_mbid
        ? {
            recording_mbid: r.recording_mbid ?? undefined,
            release_mbid: r.release_mbid ?? undefined,
            caa_release_mbid: r.caa_release_mbid,
            caa_id: r.caa_id ?? undefined,
          }
        : null,
    },
  }
}

export function playingNowAsLb(userId: string) {
  const l = getPlayingNow(userId)
  if (!l) return null
  return {
    playing_now: true,
    track_metadata: {
      artist_name: l.artistName,
      track_name: l.trackName,
      release_name: l.releaseName ?? null,
      additional_info: { duration_ms: l.durationMs ?? undefined, cirrus_song_id: l.songId ?? undefined },
    },
  }
}

export function recentListens(userId: string, count: number, maxTs?: number) {
  const rows = getListensDb()
    .prepare(
      `SELECT * FROM listens WHERE user_id = ? AND listened_at < ?
       ORDER BY listened_at DESC LIMIT ?`,
    )
    .all(userId, maxTs ?? Number.MAX_SAFE_INTEGER, count) as ListenRow[]
  return rows.map(toLbListen)
}

export type HistoryQuery = {
  count: number
  /** `listened_at:id` of the last row already shown */
  cursor?: string
  from?: number
  to?: number
  q?: string
  source?: ListenSource
}

/** Newest-first listen pages with optional range / source / text filters */
export function listenHistory(userId: string, opts: HistoryQuery) {
  const where = ['user_id = ?']
  const args: (string | number)[] = [userId]
  if (opts.from != null) {
    where.push('listened_at >= ?')
    args.push(opts.from)
  }
  if (opts.to != null) {
    where.push('listened_at < ?')
    args.push(opts.to)
  }
  if (opts.source) {
    where.push('source = ?')
    args.push(opts.source)
  }
  for (const word of normKey(opts.q ?? '').split(' ').filter(Boolean).slice(0, 8)) {
    where.push(
      `(instr(track_key, ?) > 0 OR instr(artist_key, ?) > 0 OR instr(COALESCE(release_key, ''), ?) > 0)`,
    )
    args.push(word, word, word)
  }
  const d = getListensDb()
  const filtered = where.join(' AND ')
  const page = [...where]
  const pageArgs = [...args]
  const [ts, id] = (opts.cursor ?? '').split(':').map(Number)
  if (Number.isFinite(ts) && Number.isFinite(id)) {
    page.push('(listened_at < ? OR (listened_at = ? AND id < ?))')
    pageArgs.push(ts!, ts!, id!)
  }
  const rows = d
    .prepare(
      `SELECT * FROM listens WHERE ${page.join(' AND ')}
       ORDER BY listened_at DESC, id DESC LIMIT ?`,
    )
    .all(...pageArgs, opts.count) as (ListenRow & { id: number })[]
  const last = rows[rows.length - 1]
  return {
    listens: rows.map(toLbListen),
    cursor: rows.length === opts.count && last ? `${last.listened_at}:${last.id}` : null,
    // Only the first page pays for the count
    total: opts.cursor
      ? null
      : (d.prepare(`SELECT COUNT(*) AS n FROM listens WHERE ${filtered}`).get(...args) as { n: number }).n,
  }
}

export function listenSummary(userId: string) {
  const d = getListensDb()
  const agg = d
    .prepare(
      `SELECT COUNT(*) AS count, MIN(listened_at) AS first, MAX(listened_at) AS last
       FROM listens WHERE user_id = ?`,
    )
    .get(userId) as { count: number; first: number | null; last: number | null }
  const bySource = d
    .prepare(`SELECT source, COUNT(*) AS n FROM listens WHERE user_id = ? GROUP BY source`)
    .all(userId) as { source: ListenSource; n: number }[]
  const loved = d
    .prepare(`SELECT COUNT(*) AS n FROM listen_feedback WHERE user_id = ? AND score = 1`)
    .get(userId) as { n: number }
  return {
    count: agg.count,
    firstListenedAt: agg.first,
    lastListenedAt: agg.last,
    sources: Object.fromEntries(bySource.map((r) => [r.source, r.n])) as Partial<
      Record<ListenSource, number>
    >,
    loved: loved.n,
    lastSyncAt: Number(metaGet(userId, 'lb_last_sync_at') || 0) || null,
    lastSyncError: metaGet(userId, 'lb_last_sync_error') || null,
    syncing: syncs.has(userId),
  }
}

type StatsKind = 'artists' | 'releases' | 'recordings'

const statsCache = new Map<string, { version: number; data: unknown; ms: number }>()
const statsRefreshing = new Set<string>()
/** Slower than this, a result outdated by new listens is served while it recomputes */
const STALE_OK_MS = 100

/** Top artists/releases/recordings for listens in [from, to) */
export function topStats(userId: string, kind: StatsKind, from: number, to: number, count: number) {
  const version = versions.get(userId) ?? 0
  const cacheKey = `${userId}|${kind}|${from}|${to}|${count}`
  const hit = statsCache.get(cacheKey)
  if (hit && hit.version === version) return hit.data
  // A scrobble shouldn't make the next Stats visit pay for an all-time recompute
  if (hit && hit.ms > STALE_OK_MS) {
    if (!statsRefreshing.has(cacheKey)) {
      statsRefreshing.add(cacheKey)
      setTimeout(() => {
        try {
          computeTopStats(cacheKey, userId, kind, from, to, count)
        } catch (err) {
          console.warn('[listens] stats refresh failed', err)
        } finally {
          statsRefreshing.delete(cacheKey)
        }
      }, 0)
    }
    return hit.data
  }
  return computeTopStats(cacheKey, userId, kind, from, to, count)
}

function computeTopStats(
  cacheKey: string,
  userId: string,
  kind: StatsKind,
  from: number,
  to: number,
  count: number,
) {
  const started = performance.now()
  const version = versions.get(userId) ?? 0
  const d = getListensDb()
  const where = 'user_id = ? AND listened_at >= ? AND listened_at < ?'
  const args = [userId, from, to] as const
  // `caa_id|mbid` keeps a cover id paired with its own release
  const cover = `MAX(CASE WHEN caa_id IS NOT NULL THEN caa_id || '|' || caa_release_mbid END) AS cover`
  const splitCover = (c: string | null) => {
    if (!c) return { caa_id: null, caa_release_mbid: null }
    const [id, mbid] = c.split('|')
    return { caa_id: Number(id), caa_release_mbid: mbid }
  }
  let data: unknown
  if (kind === 'recordings' || kind === 'releases') {
    // Rank groups from the covering index first, then read display columns for the winners only
    const groupKey = kind === 'recordings' ? 'track_key' : 'release_key'
    const extraWhere = kind === 'releases' ? ' AND release_key IS NOT NULL' : ''
    const top = d
      .prepare(
        `SELECT artist_key, ${groupKey} AS group_key, COUNT(*) AS listen_count
         FROM listens WHERE ${where}${extraWhere}
         GROUP BY artist_key, ${groupKey}
         ORDER BY listen_count DESC, MAX(listened_at) DESC LIMIT ?`,
      )
      .all(...args, count) as { artist_key: string; group_key: string; listen_count: number }[]
    const columns =
      kind === 'recordings'
        ? `MAX(track_name) AS track_name, MAX(artist_name) AS artist_name,
           MAX(release_name) AS release_name, MAX(recording_mbid) AS recording_mbid,
           MAX(release_mbid) AS release_mbid`
        : `MAX(release_name) AS release_name, MAX(artist_name) AS artist_name,
           MAX(release_mbid) AS release_mbid`
    const detail = d.prepare(
      `SELECT ${columns}, ${cover} FROM listens
       WHERE ${where} AND artist_key = ? AND ${groupKey} = ?`,
    )
    const rows = top.map((g) => {
      const { cover: c, ...r } = detail.get(...args, g.artist_key, g.group_key) as Record<
        string,
        unknown
      > & { cover: string | null }
      return { ...r, ...splitCover(c), listen_count: g.listen_count }
    })
    const total = d
      .prepare(
        `SELECT COUNT(*) AS n FROM (SELECT 1 FROM listens WHERE ${where}${extraWhere} GROUP BY artist_key, ${groupKey})`,
      )
      .get(...args) as { n: number }
    data =
      kind === 'recordings'
        ? { recordings: rows, total_recording_count: total.n }
        : { releases: rows, total_release_count: total.n }
  } else {
    const credited = `listen_artists la JOIN listens l ON l.id = la.listen_id
      WHERE l.user_id = ? AND l.listened_at >= ? AND l.listened_at < ?`
    const rows = d
      .prepare(
        `SELECT MAX(la.artist_name) AS artist_name, MAX(la.artist_mbid) AS artist_mbid,
                COUNT(*) AS listen_count
         FROM ${credited}
         GROUP BY la.artist_key
         ORDER BY listen_count DESC LIMIT ?`,
      )
      .all(...args, count)
    const total = d
      .prepare(`SELECT COUNT(DISTINCT la.artist_key) AS n FROM ${credited}`)
      .get(...args) as { n: number }
    data = { artists: rows, total_artist_count: total.n }
  }
  const out = { payload: { ...(data as object), last_updated: Math.floor(Date.now() / 1000) } }
  statsCache.delete(cacheKey)
  statsCache.set(cacheKey, { version, data: out, ms: performance.now() - started })
  if (statsCache.size > 200) statsCache.delete(statsCache.keys().next().value!)
  return out
}

const trackPlaysCache = new Map<string, { version: number; data: Map<string, TrackPlays> }>()

export type TrackPlays = { plays: number; last: number }

/** Whole-history plays keyed `artistKey|titleCore`, so remasters and edits count together */
export function playsByTrack(userId: string): Map<string, TrackPlays> {
  const version = versions.get(userId) ?? 0
  const hit = trackPlaysCache.get(userId)
  if (hit && hit.version === version) return hit.data
  const rows = getListensDb()
    .prepare(
      `SELECT artist_key, MAX(track_name) AS track_name, COUNT(*) AS n, MAX(listened_at) AS last
       FROM listens WHERE user_id = ? GROUP BY artist_key, track_key`,
    )
    .all(userId) as { artist_key: string; track_name: string; n: number; last: number }[]
  const data = new Map<string, TrackPlays>()
  for (const r of rows) {
    const key = `${r.artist_key}|${titleCore(r.track_name)}`
    const prev = data.get(key)
    data.set(key, prev ? { plays: prev.plays + r.n, last: Math.max(prev.last, r.last) } : { plays: r.n, last: r.last })
  }
  trackPlaysCache.set(userId, { version, data })
  return data
}

/** Listen counts per [edges[i], edges[i+1]) — the client picks edges in its own timezone */
export function activityCounts(userId: string, edges: number[]): number[] {
  const stmt = getListensDb().prepare(
    `SELECT COUNT(*) AS n FROM listens WHERE user_id = ? AND listened_at >= ? AND listened_at < ?`,
  )
  const out: number[] = []
  for (let i = 0; i + 1 < edges.length; i++) {
    out.push((stmt.get(userId, edges[i], edges[i + 1]) as { n: number }).n)
  }
  return out
}

// ── Pull newer listens from ListenBrainz (plays from other clients) ──

const syncs = new Map<string, Promise<{ added: number }>>()
const SYNC_STALE_MS = 10 * 60_000
/** Without an import or prior sync, only backfill this many pages (1000 listens each) */
const FIRST_SYNC_PAGES = 5
const MAX_SYNC_PAGES = 200

export function syncIsStale(userId: string): boolean {
  const last = Number(metaGet(userId, 'lb_last_sync_at') || 0)
  return Date.now() - last > SYNC_STALE_MS
}

export function syncFromListenBrainz(userId: string, lbUser: string): Promise<{ added: number }> {
  const running = syncs.get(userId)
  if (running) return running
  const job = runSync(userId, lbUser).finally(() => syncs.delete(userId))
  syncs.set(userId, job)
  return job
}

async function runSync(userId: string, lbUser: string): Promise<{ added: number }> {
  const hw = Number(metaGet(userId, 'lb_high_water') || 0)
  let maxTs = Math.floor(Date.now() / 1000) + 60
  let added = 0
  let newest = 0
  let reachedHw = false
  const pageCap = hw ? MAX_SYNC_PAGES : FIRST_SYNC_PAGES
  try {
    for (let page = 0; page < pageCap; page++) {
      const url = `${LB_API}/1/user/${encodeURIComponent(lbUser)}/listens?count=1000&max_ts=${maxTs}`
      const res = await fetch(url, {
        headers: { Accept: 'application/json', 'User-Agent': 'Cirrus' },
        signal: AbortSignal.timeout(20_000),
      })
      if (res.status === 404) throw new Error(`ListenBrainz user “${lbUser}” not found`)
      if (!res.ok) throw new Error(`ListenBrainz returned ${res.status}`)
      const body = (await res.json()) as { payload?: { listens?: unknown[] } }
      const raw = body.payload?.listens ?? []
      const batch = raw
        .map(fromLbListen)
        .filter((l): l is ListenInput => l !== null)
      if (!batch.length) {
        reachedHw = true
        break
      }
      const fresh = batch.filter((l) => l.listenedAt > hw)
      newest = Math.max(newest, ...batch.map((l) => l.listenedAt))
      added += insertListens(userId, fresh, 'listenbrainz').inserted
      const oldest = Math.min(...batch.map((l) => l.listenedAt))
      if (oldest <= hw || raw.length < 1000) {
        reachedHw = true
        break
      }
      maxTs = oldest
      const remaining = Number(res.headers.get('X-RateLimit-Remaining') ?? 10)
      const resetIn = Number(res.headers.get('X-RateLimit-Reset-In') ?? 1)
      if (remaining <= 1) await new Promise((r) => setTimeout(r, (resetIn + 1) * 1000))
    }
    // A capped first sync still counts as the baseline; a capped catch-up leaves a gap to retry
    if ((reachedHw || !hw) && newest > hw) metaSet(userId, 'lb_high_water', String(newest))
    metaSet(userId, 'lb_last_sync_at', String(Date.now()))
    metaSet(userId, 'lb_last_sync_error', '')
    return { added }
  } catch (err) {
    metaSet(userId, 'lb_last_sync_at', String(Date.now()))
    metaSet(userId, 'lb_last_sync_error', err instanceof Error ? err.message : String(err))
    throw err
  }
}
