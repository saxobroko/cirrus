import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { getRecentListens, listenCover, type LbListen } from '../api/listenbrainz'
import {
  getListenHistory,
  getLocalSummary,
  rangeBoundsSec,
  type ListenSourceId,
  type StatsRange,
} from '../api/listens'
import { getToken } from '../api/account'
import { getSong } from '../api/subsonic'
import type { Song } from '../api/types'
import { audioEngine } from '../lib/audio-engine'
import { matchSong } from '../lib/listenbrainz-match'
import { useLongPress } from '../lib/use-long-press'
import { openActionSheet } from '../stores/actionSheet'
import { useConfigStore } from '../stores/config'
import { usePlayerStore } from '../stores/player'
import { usePrefsStore } from '../stores/prefs'
import { useToastStore } from '../stores/toast'
import { EmptyState } from './EmptyState'
import { IconChart, IconRefresh, IconSearch } from './Icons'
import { LbCover } from './ListenBrainzStats'

const PAGE = 60

type RangeId = 'all' | 'today' | 'this_week' | 'this_month' | 'this_year'

const RANGES: { id: RangeId; label: string }[] = [
  { id: 'all', label: 'All time' },
  { id: 'today', label: 'Today' },
  { id: 'this_week', label: 'This week' },
  { id: 'this_month', label: 'This month' },
  { id: 'this_year', label: 'This year' },
]

const SOURCE_LABELS: Record<ListenSourceId, string> = {
  cirrus: 'Cirrus',
  listenbrainz: 'ListenBrainz',
  spotify: 'Spotify',
  import: 'Imported',
}

function rangeBounds(id: RangeId): { from?: number; to?: number } {
  if (id === 'all') return {}
  const now = new Date()
  const range: StatsRange =
    id === 'today' ? `day:${now.getFullYear()}-${now.getMonth() + 1}-${now.getDate()}` : id
  const b = rangeBoundsSec(range)
  return b ? { from: b.start, to: b.end } : {}
}

function dayLabel(ts: number): string {
  const d = new Date(ts * 1000)
  const today = new Date()
  const startOf = (x: Date) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime()
  const diff = Math.round((startOf(today) - startOf(d)) / 86_400_000)
  if (diff === 0) return 'Today'
  if (diff === 1) return 'Yesterday'
  return d.toLocaleDateString(undefined, {
    weekday: diff < 7 ? 'long' : 'short',
    day: 'numeric',
    month: 'short',
    year: d.getFullYear() === today.getFullYear() ? undefined : 'numeric',
  })
}

function timeOfDay(ts: number): string {
  return new Date(ts * 1000).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })
}

type PressTarget = { artist: string; title: string; songId?: string }

/** Every stored listen, newest first, with search / range / source filters. */
export function ListenHistoryPage() {
  const server = useConfigStore((s) => s.server)
  const lbUser = usePrefsStore((s) => s.listenbrainzUser)
  const playQueue = usePlayerStore((s) => s.playQueue)
  const toast = useToastStore((s) => s.show)

  /** Cirrus keeps its own history; ListenBrainz-only accounts can just page back */
  const [mode, setMode] = useState<'cirrus' | 'listenbrainz' | 'none' | null>(null)
  const [sources, setSources] = useState<ListenSourceId[]>([])
  const [query, setQuery] = useState('')
  const [debounced, setDebounced] = useState('')
  const [range, setRange] = useState<RangeId>('all')
  const [source, setSource] = useState<ListenSourceId | null>(null)
  const [listens, setListens] = useState<LbListen[]>([])
  const [cursor, setCursor] = useState<string | null>(null)
  const [total, setTotal] = useState<number | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [reloadTick, setReloadTick] = useState(0)
  const gen = useRef(0)
  const sentinel = useRef<HTMLDivElement>(null)

  useEffect(() => {
    let cancelled = false
    void (async () => {
      if (getToken()) {
        try {
          const s = await getLocalSummary(lbUser || undefined)
          if (cancelled) return
          if (s.count > 0) {
            setSources(
              (Object.keys(SOURCE_LABELS) as ListenSourceId[]).filter((k) => (s.sources[k] ?? 0) > 0),
            )
            setMode('cirrus')
            return
          }
        } catch {
          /* older server — fall through to ListenBrainz */
        }
      }
      if (!cancelled) setMode(lbUser ? 'listenbrainz' : 'none')
    })()
    return () => {
      cancelled = true
    }
  }, [lbUser])

  useEffect(() => {
    const t = window.setTimeout(() => setDebounced(query.trim()), 250)
    return () => window.clearTimeout(t)
  }, [query])

  const fetchPage = useCallback(
    async (after: string | null) => {
      if (mode === 'cirrus') {
        return getListenHistory({
          count: PAGE,
          cursor: after,
          q: debounced,
          source,
          ...rangeBounds(range),
        })
      }
      const maxTs = after ? Number(after) : undefined
      const page = await getRecentListens(lbUser, PAGE, { maxTs, fresh: !after })
      const last = page[page.length - 1]?.listened_at
      return {
        listens: page,
        cursor: page.length === PAGE && last ? String(last) : null,
        total: null,
      }
    },
    [mode, debounced, source, range, lbUser],
  )

  // First page whenever a filter changes
  useEffect(() => {
    if (mode !== 'cirrus' && mode !== 'listenbrainz') return
    const g = ++gen.current
    setLoading(true)
    setError(null)
    setListens([])
    setCursor(null)
    setTotal(null)
    fetchPage(null)
      .then((p) => {
        if (g !== gen.current) return
        setListens(p.listens)
        setCursor(p.cursor)
        setTotal(p.total)
      })
      .catch((e: unknown) => {
        if (g === gen.current) setError(e instanceof Error ? e.message : String(e))
      })
      .finally(() => {
        if (g === gen.current) setLoading(false)
      })
  }, [mode, fetchPage, reloadTick])

  const loadMore = useCallback(() => {
    if (loading || !cursor) return
    const g = gen.current
    setLoading(true)
    fetchPage(cursor)
      .then((p) => {
        if (g !== gen.current) return
        setListens((prev) => [...prev, ...p.listens])
        setCursor(p.cursor)
      })
      .catch((e: unknown) => {
        if (g === gen.current) setError(e instanceof Error ? e.message : String(e))
      })
      .finally(() => {
        if (g === gen.current) setLoading(false)
      })
  }, [loading, cursor, fetchPage])

  useEffect(() => {
    const el = sentinel.current
    if (!el || !cursor) return
    const io = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) loadMore()
      },
      { rootMargin: '600px 0px' },
    )
    io.observe(el)
    return () => io.disconnect()
  }, [cursor, loadMore])

  const days = useMemo(() => {
    const out: { label: string; items: LbListen[] }[] = []
    for (const l of listens) {
      const label = l.listened_at ? dayLabel(l.listened_at) : 'Unknown date'
      const last = out[out.length - 1]
      if (last && last.label === label) last.items.push(l)
      else out.push({ label, items: [l] })
    }
    return out
  }, [listens])

  const resolve = useCallback(
    async (t: PressTarget): Promise<Song | null> => {
      if (!server) return null
      if (t.songId) {
        const song = await getSong(server, t.songId).catch(() => null)
        if (song) return song
      }
      return matchSong(server, t.artist, t.title)
    },
    [server],
  )

  const play = (t: PressTarget) => {
    audioEngine.unlockFromGesture()
    void resolve(t).then((song) => {
      if (song) playQueue([song], 0, { source: 'manual', sourceLabel: 'Listen history' })
      else toast(`“${t.title}” isn't in your library`)
    })
  }

  const press = useLongPress<PressTarget>((t) => {
    void resolve(t).then((song) =>
      song ? openActionSheet({ kind: 'song', song }) : toast(`“${t.title}” isn't in your library`),
    )
  })

  if (mode === 'none') {
    return (
      <section className="content-section">
        <EmptyState
          icon={<IconChart size={28} />}
          title="No listens yet"
          body="Play something, or import a ListenBrainz export in Settings, and your listen history will show up here."
        />
      </section>
    )
  }

  const filtered = Boolean(debounced || source || range !== 'all')
  const countLine =
    total == null
      ? mode === 'listenbrainz'
        ? 'From ListenBrainz'
        : ''
      : `${total.toLocaleString()} ${filtered ? 'matching ' : ''}listen${total === 1 ? '' : 's'}`

  return (
    <section className="content-section listen-history">
      <h2 className="section-title section-title--page listen-history-title">All listens</h2>

      {mode === 'cirrus' && (
        <>
          <div className="lib-filter-row">
            <form className="search-bar search-bar--inline" onSubmit={(e) => e.preventDefault()}>
              <IconSearch size={16} />
              <input
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Filter by song, artist or album…"
                aria-label="Filter listens"
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
              />
            </form>
          </div>
          <div className="lb-ranges" role="tablist" aria-label="Time range">
            {RANGES.map((r) => (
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
          {sources.length > 1 && (
            <div className="lb-ranges" role="tablist" aria-label="Source">
              <button
                type="button"
                role="tab"
                aria-selected={!source}
                className={`lb-chip ${!source ? 'on' : ''}`}
                onClick={() => setSource(null)}
              >
                All sources
              </button>
              {sources.map((s) => (
                <button
                  key={s}
                  type="button"
                  role="tab"
                  aria-selected={source === s}
                  className={`lb-chip ${source === s ? 'on' : ''}`}
                  onClick={() => setSource(source === s ? null : s)}
                >
                  {SOURCE_LABELS[s]}
                </button>
              ))}
            </div>
          )}
        </>
      )}

      <div className="listen-history-meta">
        <p className="hint listen-history-count">{countLine}</p>
        <button
          type="button"
          className="glass-round lb-refresh"
          aria-label="Refresh"
          disabled={loading || mode === null}
          onClick={() => setReloadTick((t) => t + 1)}
        >
          <IconRefresh size={18} />
        </button>
      </div>
      {error && <div className="alert alert-error">{error}</div>}

      {!loading && !error && listens.length === 0 && mode !== null && (
        <p className="hint">{filtered ? 'No listens match these filters.' : 'No listens yet.'}</p>
      )}

      {days.map((day) => (
        <div key={day.label} className="listen-history-day">
          <h3 className="listen-history-day-label">{day.label}</h3>
          <ul className="lb-list">
            {day.items.map((l, i) => {
              const t = l.track_metadata
              const info = t.additional_info
              const target: PressTarget = {
                artist: t.artist_name,
                title: t.track_name,
                songId: info?.cirrus_song_id,
              }
              const fallbackSong = info?.cirrus_song_id
                ? ({
                    id: info.cirrus_song_id,
                    coverArt: info.cirrus_song_id,
                    title: t.track_name,
                    artist: t.artist_name,
                    album: t.release_name ?? undefined,
                  } as Song)
                : null
              const caa = listenCover(l)
              return (
                <li key={`${l.listened_at}-${i}`}>
                  <button
                    type="button"
                    className="lb-row"
                    onClick={() => play(target)}
                    {...press(target)}
                  >
                    <LbCover song={caa ? null : fallbackSong} caa={caa} />
                    <span className="lb-row-text">
                      <span className="lb-row-title">{t.track_name}</span>
                      <span className="lb-row-sub">
                        {t.artist_name}
                        {t.release_name ? ` · ${t.release_name}` : ''}
                      </span>
                    </span>
                    <span className="lb-time">
                      {l.listened_at ? timeOfDay(l.listened_at) : ''}
                    </span>
                  </button>
                </li>
              )
            })}
          </ul>
        </div>
      ))}

      {(loading || mode === null) && (
        <div className="lb-skel-list" aria-busy="true" aria-label="Loading">
          {[0, 1, 2, 3, 4, 5].map((i) => (
            <div key={i} className="lb-skel-row">
              <span className="lb-skel lb-skel-cover" />
              <span className="lb-skel lb-skel-line" />
            </div>
          ))}
        </div>
      )}

      {cursor && !loading && (
        <div ref={sentinel} className="listen-history-more">
          <button type="button" className="btn btn-secondary btn-sm" onClick={loadMore}>
            Load more
          </button>
        </div>
      )}
    </section>
  )
}
