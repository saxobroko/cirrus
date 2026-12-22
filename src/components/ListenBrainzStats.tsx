import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import type { Song } from '../api/types'
import {
  LB_RANGES,
  caaThumb,
  clearListenBrainzCache,
  listenCover,
  normalizeLbUser,
  profileUrl,
  type LbActivityBucket,
  type LbListen,
  type LbStatsPage,
  type LbTopArtist,
  type LbTopRecording,
  type LbTopRelease,
} from '../api/listenbrainz'
import {
  drillRange,
  flushListenQueue,
  parentRange,
  rangeBoundsSec,
  rangeLabel,
  resolveStatsSource,
  syncLocalListens,
  type LocalListenSummary,
  type StatsRange,
  type StatsSource,
} from '../api/listens'
import { matchAlbum, matchArtist, matchSong } from '../lib/listenbrainz-match'
import { audioEngine } from '../lib/audio-engine'
import { useAuthStore } from '../stores/auth'
import { useConfigStore } from '../stores/config'
import { useLibraryStore } from '../stores/library'
import { usePlayerStore } from '../stores/player'
import { usePrefsStore } from '../stores/prefs'
import { useToastStore } from '../stores/toast'
import { useLongPress } from '../lib/use-long-press'
import { openActionSheet } from '../stores/actionSheet'
import { EmptyState } from './EmptyState'
import { CoverArt } from './CoverArt'
import { IconChart, IconPlay, IconRefresh } from './Icons'

type LbPressTarget =
  | { kind: 'track'; artist: string; title: string }
  | { kind: 'album'; artist: string; name: string }
  | { kind: 'artist'; name: string }

/** `undefined` = still loading; `null` = ListenBrainz has nothing for this range yet. */
interface Loaded {
  count?: number | null
  playingNow?: LbListen | null
  recent?: LbListen[]
  artists?: LbStatsPage<LbTopArtist> | null
  releases?: LbStatsPage<LbTopRelease> | null
  recordings?: LbStatsPage<LbTopRecording> | null
  activity?: LbActivityBucket[] | null
}

type ProfileData = Pick<Loaded, 'count' | 'playingNow' | 'recent'>
type RangeData = Pick<Loaded, 'artists' | 'releases' | 'recordings' | 'activity'>
type Resolved = { source: StatsSource; summary: LocalListenSummary | null } | null

const EMPTY_RANGE: RangeData = {
  artists: undefined,
  releases: undefined,
  recordings: undefined,
  activity: undefined,
}
/** Cached stats are shown instantly and refetched in the background once older than this. */
const STALE_MS = 60_000

/** Survives leaving the Stats tab so coming back doesn't reload everything. */
const cache = {
  key: '',
  resolved: undefined as Resolved | undefined,
  resolvedAt: 0,
  range: 'this_month' as StatsRange,
  profile: new Map<string, { data: ProfileData; at: number }>(),
  ranges: new Map<string, { data: RangeData; at: number }>(),
  inflight: new Set<string>(),
  owned: new Map<string, Song | null>(),
}

/** Mounted views, so a fetch started before leaving Stats still fills the view after returning. */
const rangeListeners = new Set<(key: string, patch: Partial<Loaded>, error?: string) => void>()

function cacheFor(key: string) {
  if (cache.key !== key) {
    Object.assign(cache, {
      key,
      resolved: undefined,
      resolvedAt: 0,
      range: 'this_month',
      profile: new Map(),
      ranges: new Map(),
      inflight: new Set(),
      owned: new Map(),
    })
  }
  return cache
}

const songKey = (artist: string, title: string) => `${artist}\u0000${title}`.toLowerCase()

function timeAgo(ts: number): string {
  const s = Math.max(0, Date.now() / 1000 - ts)
  if (s < 60) return 'just now'
  if (s < 3600) return `${Math.floor(s / 60)}m ago`
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`
  if (s < 86400 * 7) return `${Math.floor(s / 86400)}d ago`
  return new Date(ts * 1000).toLocaleDateString()
}

/**
 * Prefer library CoverArt (native cache on iOS) over Cover Art Archive http
 * URLs — raw CAA/Subsonic `<img>` src often paints empty in the Capacitor shell.
 */
export function LbCover({
  song,
  caa,
  alt = '',
  size = 80,
}: {
  song?: Song | null
  caa?: string | null
  alt?: string
  size?: number
}) {
  const [caaFailed, setCaaFailed] = useState(false)
  const coverId = song?.coverArt || song?.albumId || song?.id
  if (coverId) {
    return (
      <CoverArt
        id={coverId}
        song={song}
        size={size}
        className="lb-cover"
        alt={alt}
      />
    )
  }
  if (!caa || caaFailed) return <div className="lb-cover lb-cover--empty" aria-hidden />
  return (
    <img
      className="lb-cover"
      src={caa}
      alt={alt}
      loading="lazy"
      decoding="async"
      referrerPolicy="no-referrer"
      onError={() => setCaaFailed(true)}
    />
  )
}

function ConnectCard() {
  const setUser = usePrefsStore((s) => s.setListenbrainzUser)
  const [draft, setDraft] = useState('')
  return (
    <EmptyState
      icon={<IconChart size={28} />}
      title="Your listening stats"
      body="Cirrus keeps your listen history from your first play. Import a ListenBrainz export in Settings to bring your history over, or enter your ListenBrainz username to pull stats and newer listens from there."
      primary={
        <form
          className="lb-connect"
          onSubmit={(e) => {
            e.preventDefault()
            const u = normalizeLbUser(draft)
            if (u) setUser(u)
          }}
        >
          <input
            className="prefs-select"
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            placeholder="ListenBrainz username"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            aria-label="ListenBrainz username"
          />
          <button type="submit" className="btn btn-primary btn-sm" disabled={!draft.trim()}>
            Connect
          </button>
        </form>
      }
    />
  )
}

function bucketLabel(range: string): string {
  if (/^\d{4}$/.test(range)) return `’${range.slice(2)}`
  const day = range.match(/^(\d{1,2})\b/)
  if (day) return day[1]
  return range.slice(0, 3)
}

function compactCount(n: number): string {
  if (n >= 10_000) return `${Math.round(n / 1000)}k`
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`
  return n ? String(n) : ''
}

function currentBuckets(buckets: LbActivityBucket[], range: StatsRange): LbActivityBucket[] {
  // Period ranges come back with the previous period prepended; all_time is one bucket per year.
  const bounds = rangeBoundsSec(range)
  if (bounds) {
    // Midpoints absorb UTC bucket boundaries (ListenBrainz) vs local-midnight ones (Cirrus).
    const current = buckets.filter((b) => {
      const mid = (b.from_ts + b.to_ts) / 2
      return mid >= bounds.start && mid < bounds.end
    })
    return current.length ? current : buckets
  }
  const first = buckets.findIndex((b) => b.listen_count > 0)
  return first > 0 ? buckets.slice(first) : buckets
}

function SummaryCards({ data, range }: { data: Loaded; range: StatsRange }) {
  const listens =
    data.activity === undefined
      ? undefined
      : data.activity === null
        ? null
        : currentBuckets(data.activity, range).reduce((n, b) => n + b.listen_count, 0)
  const total = (page: LbStatsPage<unknown> | null | undefined) =>
    page === undefined ? undefined : page === null ? null : page.total || page.items.length
  const cards: [string, number | null | undefined][] = [
    ['Listens', listens],
    ['Artists', total(data.artists)],
    ['Albums', total(data.releases)],
    ['Tracks', total(data.recordings)],
  ]
  return (
    <div className="lb-summary">
      {cards.map(([label, value]) => (
        <div key={label} className="lb-summary-card">
          {value === undefined ? (
            <span className="lb-summary-value lb-skel" aria-hidden />
          ) : (
            <span className="lb-summary-value">{value === null ? '—' : value.toLocaleString()}</span>
          )}
          <span className="lb-summary-label">{label}</span>
        </div>
      ))}
    </div>
  )
}

function ActivityBars({
  buckets,
  range,
  onPick,
  canPick,
}: {
  buckets: LbActivityBucket[]
  range: StatsRange
  onPick: (range: StatsRange) => void
  canPick: (range: StatsRange) => boolean
}) {
  const shown = currentBuckets(buckets, range)
  const max = Math.max(1, ...shown.map((b) => b.listen_count))
  const dense = shown.length > 14
  const labelEvery = dense ? Math.ceil(shown.length / 7) : 1
  const targetOf = (b: LbActivityBucket) => {
    if (!b.listen_count) return null
    const target = drillRange(range, b)
    return target && canPick(target) ? target : null
  }
  const pickable = shown.some((b) => targetOf(b))
  return (
    <div
      className={`lb-activity${dense ? ' dense' : ''}`}
      role={pickable ? 'group' : 'img'}
      aria-label={pickable ? 'Listening activity — tap a bar to zoom in' : 'Listening activity'}
    >
      {shown.map((b, i) => {
        const target = targetOf(b)
        const content = (
          <>
            <span className="lb-activity-count">{compactCount(b.listen_count)}</span>
            <div
              className="lb-activity-bar"
              style={{ '--h': b.listen_count / max } as CSSProperties}
            />
            <span className="lb-activity-label">
              {i % labelEvery === 0 ? bucketLabel(b.time_range) : ''}
            </span>
          </>
        )
        return target ? (
          <button
            key={b.from_ts}
            type="button"
            className="lb-activity-col lb-activity-pick"
            aria-label={`${b.time_range}: ${b.listen_count.toLocaleString()} listens`}
            onClick={() => onPick(target)}
          >
            {content}
          </button>
        ) : (
          <div key={b.from_ts} className="lb-activity-col" title={`${b.time_range}: ${b.listen_count}`}>
            {content}
          </div>
        )
      })}
    </div>
  )
}

export function ListenBrainzStats() {
  const user = usePrefsStore((s) => s.listenbrainzUser)
  const accountName = useAuthStore((s) => s.user?.username)
  const server = useConfigStore((s) => s.server)
  const navigate = useLibraryStore((s) => s.navigate)
  const loadAlbum = useLibraryStore((s) => s.loadAlbum)
  const loadArtist = useLibraryStore((s) => s.loadArtist)
  const playQueue = usePlayerStore((s) => s.playQueue)
  const toast = useToastStore((s) => s.show)

  const cacheKey = `${user}|${accountName ?? ''}|${server?.url ?? ''}`
  const [range, setRangeState] = useState<StatsRange>(() => cacheFor(cacheKey).range)
  const setRange = useCallback((r: StatsRange) => {
    cache.range = r
    setRangeState(r)
  }, [])
  const pickedLabel = rangeLabel(range)
  const pickedChip = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    pickedChip.current?.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'smooth' })
  }, [pickedLabel])
  /** `undefined` = resolving; `null` = no Cirrus history and no username */
  const [resolved, setResolved] = useState<Resolved | undefined>(() => cacheFor(cacheKey).resolved)
  const source = resolved?.source
  const [data, setData] = useState<Loaded>(() => {
    const kind = cache.resolved?.source.kind
    return kind
      ? { ...cache.profile.get(kind)?.data, ...cache.ranges.get(`${kind}|${cache.range}`)?.data }
      : {}
  })
  const [pending, setPending] = useState(0)
  const [error, setError] = useState<string | null>(null)
  const [reloadTick, setReloadTick] = useState(0)
  const [syncing, setSyncing] = useState(false)
  const [owned, setOwned] = useState<Map<string, Song | null>>(() => cache.owned)
  useEffect(() => {
    cache.owned = owned
  }, [owned])

  /** The cache entry on screen; late responses for other ranges only land in the cache. */
  const shownRange = useRef('')
  useEffect(() => {
    const listener = (key: string, patch: Partial<Loaded>, err?: string) => {
      if (shownRange.current !== key) return
      setData((d) => ({ ...d, ...patch }))
      if (err) setError(err)
    }
    rangeListeners.add(listener)
    return () => {
      rangeListeners.delete(listener)
    }
  }, [])

  useEffect(() => {
    const c = cacheFor(cacheKey)
    const fresh = reloadTick > 0
    if (!fresh && c.resolved !== undefined && Date.now() - c.resolvedAt < STALE_MS) return
    let cancelled = false
    void (async () => {
      // Plays queued offline belong in the numbers below
      await flushListenQueue()
      const r = await resolveStatsSource(user, { fresh })
      if (cancelled || c !== cache || c.key !== cacheKey) return
      c.resolved = r
      c.resolvedAt = Date.now()
      setResolved(r)
    })()
    return () => {
      cancelled = true
    }
  }, [user, cacheKey, reloadTick])

  // Profile-level data doesn't depend on range; refreshed quietly on every visit.
  useEffect(() => {
    if (!source) return
    const kind = source.kind
    const hit = cache.profile.get(kind)
    setData((d) => ({ ...d, ...(hit?.data ?? { count: undefined, playingNow: undefined, recent: undefined }) }))
    let cancelled = false
    const next: ProfileData = { ...hit?.data }
    const put = <K extends keyof ProfileData>(key: K, value: ProfileData[K]) => {
      next[key] = value
      if (!cancelled) setData((d) => ({ ...d, [key]: value }))
    }
    let failed = false
    void Promise.allSettled([
      source.listenCount().then((v) => put('count', v), () => put('count', hit?.data.count ?? null)),
      source.playingNow().then((v) => put('playingNow', v), () => put('playingNow', null)),
      source.recent(20).then(
        (v) => put('recent', v),
        (err: unknown) => {
          failed = true
          put('recent', hit?.data.recent ?? [])
          if (!cancelled) setError(err instanceof Error ? err.message : String(err))
        },
      ),
    ]).then(() => {
      if (!failed) cache.profile.set(kind, { data: next, at: Date.now() })
    })
    return () => {
      cancelled = true
    }
  }, [source])

  useEffect(() => {
    if (!source) return
    const key = `${source.kind}|${range}`
    shownRange.current = key
    setError(null)
    const hit = cache.ranges.get(key)
    setData((d) => ({ ...d, ...(hit?.data ?? EMPTY_RANGE) }))
    if ((hit && Date.now() - hit.at < STALE_MS) || cache.inflight.has(key)) return

    cache.inflight.add(key)
    const next: RangeData = { ...hit?.data }
    let failed = false
    const jobs: [keyof RangeData, Promise<unknown>][] = [
      ['recordings', source.topRecordings(range, 25)],
      ['releases', source.topReleases(range, 12)],
      ['artists', source.topArtists(range, 10)],
      ['activity', source.activity(range)],
    ]
    let active = true
    let remaining = jobs.length
    setPending((n) => n + jobs.length)
    const settle = (k: keyof RangeData, v: unknown, err?: string) => {
      Object.assign(next, { [k]: v })
      for (const listener of rangeListeners) listener(key, { [k]: v }, err)
    }
    const c = cache
    void Promise.allSettled(
      jobs.map(([k, job]) =>
        job
          .then(
            (v) => settle(k, v),
            (err: unknown) => {
              failed = true
              settle(k, hit?.data[k] ?? null, err instanceof Error ? err.message : String(err))
            },
          )
          .finally(() => {
            remaining--
            if (active) setPending((n) => n - 1)
          }),
      ),
    ).then(() => {
      c.inflight.delete(key)
      if (!failed) c.ranges.set(key, { data: next, at: Date.now() })
    })
    return () => {
      // Requests keep running into the cache; just stop counting them as this view's spinner
      const left = remaining
      if (active && left) setPending((n) => n - left)
      active = false
    }
  }, [source, range])

  const loading = pending > 0 || syncing

  // Resolve top tracks + recent listens to local songs so taps can play synchronously.
  useEffect(() => {
    if (!server) return
    let cancelled = false
    const wanted = [
      ...(data.recordings?.items ?? []).map((r) => [r.artist_name, r.track_name] as const),
      ...(data.recent ?? []).map(
        (l) => [l.track_metadata.artist_name, l.track_metadata.track_name] as const,
      ),
    ].filter(([a, t]) => !owned.has(songKey(a, t)))
    if (!wanted.length) return
    const queue = [...wanted]
    const worker = async () => {
      while (queue.length && !cancelled) {
        const [artist, title] = queue.shift()!
        const song = await matchSong(server, artist, title)
        if (cancelled) return
        setOwned((prev) => new Map(prev).set(songKey(artist, title), song))
      }
    }
    void Promise.all([worker(), worker(), worker(), worker()])
    return () => {
      cancelled = true
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [server, data.recordings, data.recent])

  const ownedTop = useMemo(
    () =>
      (data.recordings?.items ?? [])
        .map((r) => owned.get(songKey(r.artist_name, r.track_name)))
        .filter((s): s is Song => Boolean(s)),
    [data, owned],
  )

  const playOwned = useCallback(
    (artist: string, title: string) => {
      const song = owned.get(songKey(artist, title))
      if (song) {
        playQueue([song], 0, { source: 'manual', sourceLabel: 'ListenBrainz' })
        return
      }
      if (!server) return
      audioEngine.unlockFromGesture()
      void matchSong(server, artist, title).then((s) => {
        if (s) playQueue([s], 0, { source: 'manual', sourceLabel: 'ListenBrainz' })
        else toast(`“${title}” isn't in your library`)
      })
    },
    [owned, server, playQueue, toast],
  )

  const openAlbum = async (r: LbTopRelease) => {
    if (!server) return
    const album = await matchAlbum(server, r.artist_name, r.release_name)
    if (album) void loadAlbum(server, album.id)
    else toast(`“${r.release_name}” isn't in your library`)
  }

  const press = useLongPress<LbPressTarget>((t) => {
    if (!server) return
    if (t.kind === 'track') {
      const cached = owned.get(songKey(t.artist, t.title))
      if (cached) return openActionSheet({ kind: 'song', song: cached })
      void matchSong(server, t.artist, t.title).then((song) =>
        song
          ? openActionSheet({ kind: 'song', song })
          : toast(`“${t.title}” isn't in your library`),
      )
    } else if (t.kind === 'album') {
      void matchAlbum(server, t.artist, t.name).then((album) =>
        album
          ? openActionSheet({ kind: 'album', album })
          : toast(`“${t.name}” isn't in your library`),
      )
    } else {
      void matchArtist(server, t.name).then((artist) =>
        artist
          ? openActionSheet({ kind: 'artist', artist })
          : toast(`${t.name} isn't in your library`),
      )
    }
  })

  const openArtist = async (a: LbTopArtist) => {
    if (!server) return
    const artist = await matchArtist(server, a.artist_name)
    if (artist) void loadArtist(server, artist.id)
    else toast(`${a.artist_name} isn't in your library`)
  }

  if (resolved === null) {
    return (
      <section className="content-section">
        <ConnectCard />
      </section>
    )
  }

  const local = source?.kind === 'cirrus'
  const displayName = user || accountName || 'You'

  const refresh = async () => {
    clearListenBrainzCache()
    // Keep what's on screen while it reloads
    for (const entry of [...cache.ranges.values(), ...cache.profile.values()]) entry.at = 0
    cache.resolvedAt = 0
    if (local && user) {
      setSyncing(true)
      try {
        const { added } = await syncLocalListens(user)
        if (added) toast(`Pulled ${added.toLocaleString()} new listens from ListenBrainz`)
      } catch (err) {
        toast(err instanceof Error ? err.message : String(err))
      } finally {
        setSyncing(false)
      }
    }
    setReloadTick((t) => t + 1)
  }

  const notReady = (label: string) => (
    <p className="hint lb-pending">
      {local
        ? `No ${label} in this range yet.`
        : `ListenBrainz hasn't calculated ${label} for this range yet — try another range or check back later.`}
    </p>
  )

  const skeleton = (
    <div className="lb-skel-list" aria-busy="true" aria-label="Loading">
      {[0, 1, 2, 3].map((i) => (
        <div key={i} className="lb-skel-row">
          <span className="lb-skel lb-skel-cover" />
          <span className="lb-skel lb-skel-line" />
        </div>
      ))}
    </div>
  )

  const maxArtist = Math.max(1, ...(data.artists?.items ?? []).map((a) => a.listen_count))
  const now = data.playingNow?.track_metadata
  const section = <T,>(value: T | null | undefined, label: string, render: (v: T) => ReactNode) =>
    value === undefined ? skeleton : value === null ? notReady(label) : render(value)

  return (
    <section className="content-section lb-stats">
      <div className="lb-hero">
        <div className="lb-hero-avatar" aria-hidden>
          {displayName.slice(0, 1).toUpperCase()}
        </div>
        <div className="lb-hero-text">
          {user ? (
            <a className="lb-hero-name" href={profileUrl(user)} target="_blank" rel="noopener noreferrer">
              {user}
            </a>
          ) : (
            <span className="lb-hero-name">{displayName}</span>
          )}
          <span className="muted">
            {data.count != null
              ? `${data.count.toLocaleString()} listens ${local ? 'on Cirrus' : 'on ListenBrainz'}`
              : local
                ? 'Cirrus'
                : 'ListenBrainz'}
          </span>
        </div>
        <button
          type="button"
          className="glass-round lb-refresh"
          aria-label={local && user ? 'Sync from ListenBrainz and refresh' : 'Refresh stats'}
          disabled={loading || !source}
          onClick={() => void refresh()}
        >
          <IconRefresh size={18} />
        </button>
      </div>

      {now && (
        <button
          type="button"
          className="lb-now"
          onClick={() => playOwned(now.artist_name, now.track_name)}
          {...press({ kind: 'track', artist: now.artist_name, title: now.track_name })}
        >
          <span className="lb-now-dot" aria-hidden />
          <span className="lb-now-label">Playing now</span>
          <span className="lb-now-track">
            {now.track_name} · {now.artist_name}
          </span>
        </button>
      )}

      <div className="lb-ranges" role="tablist" aria-label="Time range">
        {LB_RANGES.map((r) => (
          <button
            key={r.id}
            type="button"
            role="tab"
            aria-selected={range === r.id}
            className={`lb-chip ${range === r.id ? 'on' : ''}`}
            onClick={() => setRange(r.id)}
          >
            {r.label}
          </button>
        ))}
        {pickedLabel != null && (
          <button
            ref={pickedChip}
            type="button"
            role="tab"
            aria-selected
            className="lb-chip on"
            onClick={() => setRange(parentRange(range))}
            aria-label={`${pickedLabel} — zoom out`}
          >
            {pickedLabel}
          </button>
        )}
      </div>

      {error && <div className="alert alert-error">{error}</div>}
      <SummaryCards data={data} range={range} />
      <>
          {data.activity && data.activity.length > 0 && (
            <>
              <h3 className="subhead">Listening activity</h3>
              <ActivityBars
                buckets={data.activity}
                range={range}
                onPick={setRange}
                canPick={(r) => source?.supports(r) ?? false}
              />
            </>
          )}

          <div className="section-title-row">
            <h3 className="subhead">Top tracks</h3>
            {ownedTop.length > 0 && (
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={() =>
                  playQueue(ownedTop, 0, { source: 'manual', sourceLabel: 'Top tracks' })
                }
              >
                <IconPlay size={14} /> Play {ownedTop.length}
              </button>
            )}
          </div>
          {section(data.recordings, 'top tracks', (recordings) => (
            <ol className="lb-list">
              {recordings.items.map((r, i) => {
                const match = owned.get(songKey(r.artist_name, r.track_name))
                return (
                  <li key={`${r.recording_mbid || r.track_name}-${i}`}>
                    <button
                      type="button"
                      className={`lb-row ${match === null ? 'lb-row--missing' : ''}`}
                      onClick={() => playOwned(r.artist_name, r.track_name)}
                      {...press({ kind: 'track', artist: r.artist_name, title: r.track_name })}
                    >
                      <span className="lb-rank">{i + 1}</span>
                      <LbCover song={match} caa={caaThumb(r)} />
                      <span className="lb-row-text">
                        <span className="lb-row-title">{r.track_name}</span>
                        <span className="lb-row-sub">{r.artist_name}</span>
                      </span>
                      <span className="lb-count">{r.listen_count}</span>
                    </button>
                  </li>
                )
              })}
            </ol>
          ))}

          <h3 className="subhead">Top albums</h3>
          {section(data.releases, 'top albums', (releases) => (
            <div className="lb-albums">
              {releases.items.map((r, i) => (
                <button
                  key={`${r.release_mbid || r.release_name}-${i}`}
                  type="button"
                  className="lb-album"
                  onClick={() => void openAlbum(r)}
                  {...press({ kind: 'album', artist: r.artist_name, name: r.release_name })}
                >
                  <LbCover caa={caaThumb(r, 500)} alt={r.release_name} size={200} />
                  <span className="lb-row-title">{r.release_name}</span>
                  <span className="lb-row-sub">
                    {r.artist_name} · {r.listen_count}
                  </span>
                </button>
              ))}
            </div>
          ))}

          <h3 className="subhead">Top artists</h3>
          {section(data.artists, 'top artists', (artists) => (
            <ol className="lb-list">
              {artists.items.map((a, i) => (
                <li key={`${a.artist_mbid || a.artist_name}-${i}`}>
                  <button
                    type="button"
                    className="lb-row lb-artist"
                    onClick={() => void openArtist(a)}
                    {...press({ kind: 'artist', name: a.artist_name })}
                  >
                    <span className="lb-rank">{i + 1}</span>
                    <span className="lb-row-text">
                      <span className="lb-row-title">{a.artist_name}</span>
                      <span className="lb-meter" aria-hidden>
                        <span style={{ width: `${(a.listen_count / maxArtist) * 100}%` }} />
                      </span>
                    </span>
                    <span className="lb-count">{a.listen_count}</span>
                  </button>
                </li>
              ))}
            </ol>
          ))}

          <div className="section-title-row">
            <h3 className="subhead">Recent listens</h3>
            {(data.recent?.length ?? 0) > 0 && (
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={() => navigate('listens')}
              >
                See all
              </button>
            )}
          </div>
          {data.recent === undefined ? (
            skeleton
          ) : data.recent.length === 0 ? (
            <p className="hint">No listens yet.</p>
          ) : (
            <ul className="lb-list">
              {data.recent.map((l, i) => {
                const t = l.track_metadata
                const match = owned.get(songKey(t.artist_name, t.track_name))
                return (
                  <li key={`${l.listened_at}-${i}`}>
                    <button
                      type="button"
                      className={`lb-row ${match === null ? 'lb-row--missing' : ''}`}
                      onClick={() => playOwned(t.artist_name, t.track_name)}
                      {...press({ kind: 'track', artist: t.artist_name, title: t.track_name })}
                    >
                      <LbCover song={match} caa={listenCover(l)} />
                      <span className="lb-row-text">
                        <span className="lb-row-title">{t.track_name}</span>
                        <span className="lb-row-sub">{t.artist_name}</span>
                      </span>
                      <span className="lb-time">{l.listened_at ? timeAgo(l.listened_at) : ''}</span>
                    </button>
                  </li>
                )
              })}
            </ul>
          )}
          {(data.recent?.length ?? 0) > 0 && (
            <button
              type="button"
              className="btn btn-secondary listen-see-all"
              onClick={() => navigate('listens')}
            >
              See all listens
            </button>
          )}

          <p className="hint lb-foot">
            Dimmed rows aren't in your library.{' '}
            <button type="button" className="linkish" onClick={() => navigate('settings')}>
              {local ? 'Listen history settings' : 'Change username'}
            </button>
          </p>
      </>
    </section>
  )
}
