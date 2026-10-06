import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react'
import type { Song } from '../api/types'
import {
  LB_RANGES,
  caaThumb,
  clearListenBrainzCache,
  getListenCount,
  getListeningActivity,
  getPlayingNow,
  getRecentListens,
  getTopArtists,
  getTopRecordings,
  getTopReleases,
  listenCover,
  normalizeLbUser,
  profileUrl,
  type LbActivityBucket,
  type LbListen,
  type LbRange,
  type LbStatsPage,
  type LbTopArtist,
  type LbTopRecording,
  type LbTopRelease,
} from '../api/listenbrainz'
import { matchAlbum, matchArtist, matchSong } from '../lib/listenbrainz-match'
import { audioEngine } from '../lib/audio-engine'
import { useConfigStore } from '../stores/config'
import { useLibraryStore } from '../stores/library'
import { usePlayerStore } from '../stores/player'
import { usePrefsStore } from '../stores/prefs'
import { useToastStore } from '../stores/toast'
import { EmptyState } from './EmptyState'
import { IconChart, IconPlay, IconRefresh } from './Icons'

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

const songKey = (artist: string, title: string) => `${artist}\u0000${title}`.toLowerCase()

function timeAgo(ts: number): string {
  const s = Math.max(0, Date.now() / 1000 - ts)
  if (s < 60) return 'just now'
  if (s < 3600) return `${Math.floor(s / 60)}m ago`
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`
  if (s < 86400 * 7) return `${Math.floor(s / 86400)}d ago`
  return new Date(ts * 1000).toLocaleDateString()
}

function LbCover({ src, alt = '' }: { src: string | null; alt?: string }) {
  const [failed, setFailed] = useState(false)
  if (!src || failed) return <div className="lb-cover lb-cover--empty" aria-hidden />
  return (
    <img
      className="lb-cover"
      src={src}
      alt={alt}
      loading="lazy"
      decoding="async"
      onError={() => setFailed(true)}
    />
  )
}

function ConnectCard() {
  const setUser = usePrefsStore((s) => s.setListenbrainzUser)
  const [draft, setDraft] = useState('')
  return (
    <EmptyState
      icon={<IconChart size={28} />}
      title="Connect ListenBrainz"
      body="Enter your ListenBrainz username to see top tracks, albums, artists and recent listens. Stats are public — no token needed. Navidrome users: enable ListenBrainz scrobbling in Navidrome so plays land there."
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

/** Start (unix s) of the current calendar period, or null for ranges without one. */
function periodStartUtc(range: LbRange): number | null {
  const d = new Date()
  const y = d.getUTCFullYear()
  const m = d.getUTCMonth()
  if (range === 'this_year') return Date.UTC(y, 0, 1) / 1000
  if (range === 'this_month') return Date.UTC(y, m, 1) / 1000
  if (range === 'this_week') {
    const sinceMonday = (d.getUTCDay() + 6) % 7
    return Date.UTC(y, m, d.getUTCDate() - sinceMonday) / 1000
  }
  return null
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

function currentBuckets(buckets: LbActivityBucket[], range: LbRange): LbActivityBucket[] {
  // Period ranges come back with the previous period prepended; all_time is one bucket per year.
  const start = periodStartUtc(range)
  if (start != null) {
    // 12h slack absorbs LB's bucket boundaries vs local timezone.
    const current = buckets.filter((b) => b.from_ts >= start - 43_200)
    return current.length ? current : buckets
  }
  const first = buckets.findIndex((b) => b.listen_count > 0)
  return first > 0 ? buckets.slice(first) : buckets
}

function SummaryCards({ data, range }: { data: Loaded; range: LbRange }) {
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

function ActivityBars({ buckets, range }: { buckets: LbActivityBucket[]; range: LbRange }) {
  const shown = currentBuckets(buckets, range)
  const max = Math.max(1, ...shown.map((b) => b.listen_count))
  const dense = shown.length > 14
  const labelEvery = dense ? Math.ceil(shown.length / 7) : 1
  return (
    <div className="lb-activity" role="img" aria-label="Listening activity">
      {shown.map((b, i) => (
        <div key={b.from_ts} className="lb-activity-col" title={`${b.time_range}: ${b.listen_count}`}>
          {!dense && <span className="lb-activity-count">{compactCount(b.listen_count)}</span>}
          <div
            className="lb-activity-bar"
            style={{ height: `${Math.max(3, (b.listen_count / max) * 100)}%` }}
          />
          <span className="lb-activity-label">
            {i % labelEvery === 0 ? bucketLabel(b.time_range) : ''}
          </span>
        </div>
      ))}
    </div>
  )
}

export function ListenBrainzStats() {
  const user = usePrefsStore((s) => s.listenbrainzUser)
  const server = useConfigStore((s) => s.server)
  const navigate = useLibraryStore((s) => s.navigate)
  const loadAlbum = useLibraryStore((s) => s.loadAlbum)
  const loadArtist = useLibraryStore((s) => s.loadArtist)
  const playQueue = usePlayerStore((s) => s.playQueue)
  const toast = useToastStore((s) => s.show)

  const [range, setRange] = useState<LbRange>('this_month')
  const [data, setData] = useState<Loaded>({})
  const [pending, setPending] = useState(0)
  const [error, setError] = useState<string | null>(null)
  const [reloadTick, setReloadTick] = useState(0)
  const [owned, setOwned] = useState<Map<string, Song | null>>(new Map())

  // Profile-level data doesn't depend on range.
  useEffect(() => {
    if (!user) return
    let cancelled = false
    setData((d) => ({ ...d, count: undefined, playingNow: undefined, recent: undefined }))
    const fresh = reloadTick > 0
    const put = <K extends keyof Loaded>(key: K, value: Loaded[K]) => {
      if (!cancelled) setData((d) => ({ ...d, [key]: value }))
    }
    void getListenCount(user).then((v) => put('count', v), () => put('count', null))
    void getPlayingNow(user).then((v) => put('playingNow', v), () => put('playingNow', null))
    void getRecentListens(user, 20, { fresh }).then(
      (v) => put('recent', v),
      (err: unknown) => {
        put('recent', [])
        if (!cancelled) setError(err instanceof Error ? err.message : String(err))
      },
    )
    return () => {
      cancelled = true
    }
  }, [user, reloadTick])

  useEffect(() => {
    if (!user) return
    let cancelled = false
    setError(null)
    setData((d) => ({
      ...d,
      artists: undefined,
      releases: undefined,
      recordings: undefined,
      activity: undefined,
    }))
    const jobs: [keyof Loaded, Promise<unknown>][] = [
      ['recordings', getTopRecordings(user, range, 25)],
      ['releases', getTopReleases(user, range, 12)],
      ['artists', getTopArtists(user, range, 10)],
      ['activity', getListeningActivity(user, range)],
    ]
    setPending(jobs.length)
    for (const [key, job] of jobs) {
      void job
        .then(
          (v) => {
            if (!cancelled) setData((d) => ({ ...d, [key]: v }))
          },
          (err: unknown) => {
            if (cancelled) return
            setData((d) => ({ ...d, [key]: null }))
            setError(err instanceof Error ? err.message : String(err))
          },
        )
        .finally(() => {
          if (!cancelled) setPending((n) => n - 1)
        })
    }
    return () => {
      cancelled = true
    }
  }, [user, range, reloadTick])

  const loading = pending > 0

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

  const openArtist = async (a: LbTopArtist) => {
    if (!server) return
    const artist = await matchArtist(server, a.artist_name)
    if (artist) void loadArtist(server, artist.id)
    else toast(`${a.artist_name} isn't in your library`)
  }

  if (!user) {
    return (
      <section className="content-section">
        <ConnectCard />
      </section>
    )
  }

  const notReady = (label: string) => (
    <p className="hint lb-pending">
      ListenBrainz hasn't calculated {label} for this range yet — try another range or check back later.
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
          {user.slice(0, 1).toUpperCase()}
        </div>
        <div className="lb-hero-text">
          <a className="lb-hero-name" href={profileUrl(user)} target="_blank" rel="noopener noreferrer">
            {user}
          </a>
          <span className="muted">
            {data.count != null ? `${data.count.toLocaleString()} listens on ListenBrainz` : 'ListenBrainz'}
          </span>
        </div>
        <button
          type="button"
          className="glass-round lb-refresh"
          aria-label="Refresh stats"
          disabled={loading}
          onClick={() => {
            clearListenBrainzCache()
            setReloadTick((t) => t + 1)
          }}
        >
          <IconRefresh size={18} />
        </button>
      </div>

      {now && (
        <button
          type="button"
          className="lb-now"
          onClick={() => playOwned(now.artist_name, now.track_name)}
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
      </div>

      {error && <div className="alert alert-error">{error}</div>}
      <SummaryCards data={data} range={range} />
      <>
          {data.activity && data.activity.length > 0 && (
            <>
              <h3 className="subhead">Listening activity</h3>
              <ActivityBars buckets={data.activity} range={range} />
            </>
          )}

          <div className="section-title-row">
            <h3 className="subhead">Top tracks</h3>
            {ownedTop.length > 0 && (
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={() =>
                  playQueue(ownedTop, 0, { source: 'manual', sourceLabel: 'ListenBrainz top tracks' })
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
                    >
                      <span className="lb-rank">{i + 1}</span>
                      <LbCover src={caaThumb(r)} />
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
                >
                  <LbCover src={caaThumb(r, 500)} alt={r.release_name} />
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
                  <button type="button" className="lb-row lb-artist" onClick={() => void openArtist(a)}>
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

          <h3 className="subhead">Recent listens</h3>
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
                    >
                      <LbCover src={listenCover(l)} />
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

          <p className="hint lb-foot">
            Dimmed rows aren't in your library.{' '}
            <button type="button" className="linkish" onClick={() => navigate('settings')}>
              Change username
            </button>
          </p>
      </>
    </section>
  )
}
