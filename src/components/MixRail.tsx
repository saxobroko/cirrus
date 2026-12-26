import { useEffect, useState, type CSSProperties } from 'react'
import { setRating } from '../api/subsonic'
import type { DailyMixPayload } from '../api/recommendations'
import type { Song } from '../api/types'
import type { HomeSectionSize } from '../stores/prefs'
import { CoverArt } from './CoverArt'
import { ExplicitBadge } from './ExplicitBadge'
import { PlaylistEditor } from './PlaylistEditor'
import { SongContextMenu } from './SongContextMenu'
import { SongTable } from './SongTable'
import { isExplicit } from '../lib/explicit'
import { formatDuration } from '../lib/format'
import { useLongPress } from '../lib/use-long-press'
import { useCoverWash } from '../lib/use-cover-wash'
import { openActionSheet } from '../stores/actionSheet'
import { useConfigStore } from '../stores/config'
import { useLibraryStore, type MixStatus, type ViewId } from '../stores/library'
import { usePlayerStore } from '../stores/player'
import { useToastStore } from '../stores/toast'
import {
  IconChevronLeft,
  IconPlay,
  IconQueue,
  IconRefresh,
  IconShuffle,
  IconStar,
  IconX,
} from './Icons'

export type MixKind = 'forYou' | 'discover' | 'rediscoverSongs' | 'dailyMix'

const MIX_META: Record<
  Exclude<MixKind, 'dailyMix'>,
  {
    title: string
    eyebrow: string
    blurb: string
    railReason: string
    view: ViewId
  }
> = {
  forYou: {
    title: 'For you',
    eyebrow: 'Made from your ratings',
    blurb:
      'Unrated songs that match what you rate 4★ and 5★ and play most — by artist, genre, mood and how they sound. Tap ☆ to rate one — it teaches the next refresh.',
    railReason: 'Familiar picks from your ratings',
    view: 'forYou',
  },
  discover: {
    title: 'Discover',
    eyebrow: 'New to you',
    blurb:
      'Taste-matched songs from artists you don’t already hammer with 4★ ratings — low play count, still in your lane. Tap ☆ to rate.',
    railReason: 'Unknown artists that still sound like you',
    view: 'discover',
  },
  rediscoverSongs: {
    title: 'Rediscover',
    eyebrow: 'Old favourites',
    blurb:
      'Songs you rated highly or played a lot but haven’t hit in a while. Tap ☆ to update a rating.',
    railReason: 'Favourites you haven’t played lately',
    view: 'rediscoverSongs',
  },
}

const contain = {
  onClick: (e: React.SyntheticEvent) => e.stopPropagation(),
  onTouchStart: (e: React.SyntheticEvent) => e.stopPropagation(),
  onContextMenu: (e: React.SyntheticEvent) => e.stopPropagation(),
}

function useQuickRate(mixLabel: string) {
  const server = useConfigStore((s) => s.server)
  const toast = useToastStore((s) => s.show)
  const [openId, setOpenId] = useState<string | null>(null)
  const rate = (song: Song, stars: number) => {
    if (!server) return
    setOpenId(null)
    setRating(server, song.id, stars).then(
      () => toast(`Rated ${stars}★ — ${mixLabel} will learn from it`),
      () => toast('Could not save rating'),
    )
  }
  const toggle = (song: Song) => setOpenId((id) => (id === song.id ? null : song.id))
  return { openId, toggle, rate }
}

function RateToggle({
  song,
  open,
  onToggle,
  className,
}: {
  song: Song
  open: boolean
  onToggle: (song: Song) => void
  className: string
}) {
  return (
    <button
      type="button"
      className={`${className} ${open ? 'is-on' : ''}`}
      aria-label={open ? 'Close rating' : `Rate ${song.title}`}
      aria-expanded={open}
      title="Rate"
      {...contain}
      onClick={(e) => {
        e.stopPropagation()
        onToggle(song)
      }}
    >
      {open ? <IconX size={16} /> : <IconStar size={17} />}
    </button>
  )
}

function RateStrip({ song, onRate }: { song: Song; onRate: (song: Song, stars: number) => void }) {
  const [hover, setHover] = useState(0)
  return (
    <span className="rate-strip" role="group" aria-label={`Rate ${song.title}`} {...contain}>
      {[1, 2, 3, 4, 5].map((n) => (
        <button
          key={n}
          type="button"
          className={`rate-star ${n <= hover ? 'is-lit' : ''}`}
          aria-label={`${n} star${n === 1 ? '' : 's'}`}
          onPointerEnter={(e) => e.pointerType === 'mouse' && setHover(n)}
          onPointerLeave={() => setHover(0)}
          onClick={(e) => {
            e.stopPropagation()
            onRate(song, n)
          }}
        >
          <IconStar size={20} filled={n <= hover} />
        </button>
      ))}
    </span>
  )
}

const NEEDS_RATINGS =
  'Rate a few songs 4★ or 5★ and recommendations will show up here. 3★ songs count as “good, but not for me”.'

/** Soft progress while the server scores — eases up, then pulses if it's taking too long */
function useSoftProgress(active: boolean) {
  const [pct, setPct] = useState(6)
  const [stuck, setStuck] = useState(false)
  useEffect(() => {
    if (!active) {
      setPct(6)
      setStuck(false)
      return
    }
    const t0 = Date.now()
    const id = window.setInterval(() => {
      const s = (Date.now() - t0) / 1000
      if (s > 22) setStuck(true)
      // Crawl past 92% very slowly so it never looks frozen at one number
      const base = 6 + 86 * (1 - Math.exp(-s / 7))
      const crawl = s > 18 ? Math.min(4, (s - 18) * 0.15) : 0
      setPct(Math.min(97, base + crawl))
    }, 80)
    return () => window.clearInterval(id)
  }, [active])
  return { pct: active ? pct : 0, stuck }
}

function MixLoading({
  title,
  hint,
  variant = 'songs',
  onRetry,
}: {
  title: string
  hint?: string
  variant?: 'songs' | 'cards' | 'page'
  onRetry?: () => void
}) {
  const { pct, stuck } = useSoftProgress(true)
  return (
    <div
      className={`mix-loading mix-loading--${variant}${stuck ? ' is-stuck' : ''}`}
      role="status"
      aria-live="polite"
      aria-busy="true"
    >
      <div className="mix-loading-copy">
        <span className="mix-loading-title">{title}</span>
        <span className="mix-loading-hint">
          {stuck ? 'Still working — big libraries take a minute on first load' : hint}
        </span>
      </div>
      <div className={`mix-loading-track${stuck ? ' is-indeterminate' : ''}`} aria-hidden>
        <div
          className="mix-loading-fill"
          style={stuck ? undefined : { width: `${pct}%` }}
        />
      </div>
      <span className="mix-loading-pct" aria-hidden>
        {stuck ? '…' : `${Math.round(pct)}%`}
      </span>
      {stuck && onRetry && (
        <button type="button" className="mix-loading-retry" onClick={onRetry}>
          Retry
        </button>
      )}
      {variant === 'songs' && (
        <div className="mix-loading-skeletons mix-loading-skeletons--songs" aria-hidden>
          {[0, 1].map((i) => (
            <div key={i} className="mix-skel-song">
              <div className="mix-skel-art" />
              <div className="mix-skel-lines">
                <div className="mix-skel-line mix-skel-line--wide" />
                <div className="mix-skel-line" />
              </div>
            </div>
          ))}
        </div>
      )}
      {variant === 'cards' && (
        <div className="mix-loading-skeletons mix-loading-skeletons--cards" aria-hidden>
          {[0, 1, 2].map((i) => (
            <div key={i} className="mix-skel-card">
              <div className="mix-skel-mosaic" />
              <div className="mix-skel-line mix-skel-line--wide" />
              <div className="mix-skel-line" />
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

function useMixBucket(kind: Exclude<MixKind, 'dailyMix'>) {
  // Select primitives/refs individually — an object snapshot would break
  // useSyncExternalStore (React #185) by returning a new reference every time.
  const forYouSongs = useLibraryStore((s) => s.forYou)
  const forYouReasons = useLibraryStore((s) => s.forYouReasons)
  const forYouBpm = useLibraryStore((s) => s.forYouBpm)
  const forYouStatus = useLibraryStore((s) => s.forYouStatus)
  const forYouLoading = useLibraryStore((s) => s.forYouLoading)
  const loadForYou = useLibraryStore((s) => s.loadForYou)

  const discoverSongs = useLibraryStore((s) => s.discover)
  const discoverReasons = useLibraryStore((s) => s.discoverReasons)
  const discoverBpm = useLibraryStore((s) => s.discoverBpm)
  const discoverStatus = useLibraryStore((s) => s.discoverStatus)
  const discoverLoading = useLibraryStore((s) => s.discoverLoading)
  const loadDiscover = useLibraryStore((s) => s.loadDiscover)

  const rediscoverSongs = useLibraryStore((s) => s.rediscoverSongs)
  const rediscoverReasons = useLibraryStore((s) => s.rediscoverSongsReasons)
  const rediscoverBpm = useLibraryStore((s) => s.rediscoverSongsBpm)
  const rediscoverStatus = useLibraryStore((s) => s.rediscoverSongsStatus)
  const rediscoverLoading = useLibraryStore((s) => s.rediscoverSongsLoading)
  const loadRediscover = useLibraryStore((s) => s.loadRediscoverSongs)

  if (kind === 'forYou') {
    return {
      songs: forYouSongs,
      reasons: forYouReasons,
      bpm: forYouBpm,
      status: forYouStatus,
      loading: forYouLoading,
      load: loadForYou,
    }
  }
  if (kind === 'discover') {
    return {
      songs: discoverSongs,
      reasons: discoverReasons,
      bpm: discoverBpm,
      status: discoverStatus,
      loading: discoverLoading,
      load: loadDiscover,
    }
  }
  return {
    songs: rediscoverSongs,
    reasons: rediscoverReasons,
    bpm: rediscoverBpm,
    status: rediscoverStatus,
    loading: rediscoverLoading,
    load: loadRediscover,
  }
}

/** Horizontal rail for For you / Discover / Rediscover */
export function MixRail({
  kind,
  size = 'comfortable',
  limit,
}: {
  kind: Exclude<MixKind, 'dailyMix'>
  size?: HomeSectionSize
  limit: number
}) {
  const meta = MIX_META[kind]
  const server = useConfigStore((s) => s.server)
  const { songs, reasons, status, loading, load } = useMixBucket(kind)
  const navigate = useLibraryStore((s) => s.navigate)
  const playSong = usePlayerStore((s) => s.playSong)
  const playQueue = usePlayerStore((s) => s.playQueue)
  const { openId, toggle, rate } = useQuickRate(meta.title)
  const [menu, setMenu] = useState<{ song: Song; x: number; y: number } | null>(null)
  const [addSong, setAddSong] = useState<Song | null>(null)
  const longPress = useLongPress<Song>((song) => openActionSheet({ kind: 'song', song }))

  if (status === 'unavailable') return null
  if (status === 'idle' && !loading) return null
  const shown = songs.slice(0, limit)

  return (
    <section className={`rail-section rail-section--${size} rec-rail`}>
      <div className="section-title-row">
        <div>
          <button
            type="button"
            className="section-title-link"
            onClick={() => navigate(meta.view)}
            aria-label={`Open ${meta.title}`}
          >
            <h2 className="section-title">{meta.title}</h2>
            <IconChevronLeft size={18} className="section-title-chevron" />
          </button>
          <p className="rail-reason">{meta.railReason}</p>
        </div>
        <div className="section-title-actions">
          {kind === 'discover' && status === 'ok' && shown.length > 0 && (
            <button
              type="button"
              className="glass-round glass-round--accent"
              aria-label="Swipe rate Discover"
              title="Swipe rate"
              onClick={() => navigate('rateSwipe')}
            >
              <IconStar size={16} />
            </button>
          )}
          {shown.length > 0 && (
            <>
              <button
                type="button"
                className={`glass-round ${kind === 'discover' ? '' : 'glass-round--accent'}`}
                aria-label={`Play ${meta.title}`}
                title="Play all"
                onClick={() => playQueue(songs, 0, { source: 'manual', sourceLabel: meta.title })}
              >
                <IconPlay size={16} />
              </button>
              <button
                type="button"
                className="glass-round"
                aria-label={`Shuffle ${meta.title}`}
                title="Shuffle"
                onClick={() =>
                  playQueue(songs, 0, {
                    source: 'manual',
                    sourceLabel: meta.title,
                    shuffle: true,
                  })
                }
              >
                <IconShuffle size={16} />
              </button>
            </>
          )}
          {server && (
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              aria-label={`Refresh ${meta.title}`}
              title="Refresh"
              disabled={loading}
              onClick={() => void load(server, { force: true })}
            >
              <IconRefresh size={14} />
            </button>
          )}
        </div>
      </div>

      {status === 'needsRatings' ? (
        <p className="rec-empty">{NEEDS_RATINGS}</p>
      ) : loading && shown.length === 0 ? (
        <MixLoading
          title={
            kind === 'discover'
              ? 'Finding new songs'
              : kind === 'rediscoverSongs'
                ? 'Looking back through favourites'
                : 'Picking songs for you'
          }
          hint="Matching your ratings and how tracks sound…"
          variant="songs"
          onRetry={server ? () => void load(server, { force: true }) : undefined}
        />
      ) : (
        <div className="h-rail h-rail--songs" role="list">
          {shown.map((song) => (
            <div key={song.id} className="rail-song-wrap rec-card" role="listitem">
              <button
                type="button"
                className="rail-song rec-card-main"
                onClick={() => playSong(song, songs)}
                onContextMenu={(e) => {
                  e.preventDefault()
                  setMenu({ song, x: e.clientX, y: e.clientY })
                }}
                {...longPress(song)}
              >
                <CoverArt
                  id={song.coverArt || song.albumId || song.id}
                  size={100}
                  className="rail-song-art"
                  alt=""
                />
                <div className="rail-song-text">
                  <div className="rail-song-title">
                    <span className="title-text">{song.title}</span>
                    {isExplicit(song) && <ExplicitBadge className="explicit-badge--sm" />}
                  </div>
                  <div className="rail-song-artist">{song.artist}</div>
                </div>
              </button>
              <div className="rec-card-foot">
                {openId === song.id ? (
                  <RateStrip song={song} onRate={rate} />
                ) : (
                  <span className="rec-card-reason">{reasons[song.id]}</span>
                )}
                <RateToggle
                  song={song}
                  open={openId === song.id}
                  onToggle={toggle}
                  className="rec-vote"
                />
              </div>
            </div>
          ))}
        </div>
      )}

      {menu && (
        <SongContextMenu
          song={menu.song}
          songsContext={songs}
          x={menu.x}
          y={menu.y}
          onClose={() => setMenu(null)}
          onAddToPlaylist={(s) => {
            setAddSong(s)
            setMenu(null)
          }}
        />
      )}
      {addSong && (
        <PlaylistEditor
          mode="add-to"
          initialSongs={[addSong]}
          onClose={() => setAddSong(null)}
          onSaved={() => setAddSong(null)}
        />
      )}
    </section>
  )
}

/** Full mix list, laid out like a playlist */
export function MixPage({ kind }: { kind: Exclude<MixKind, 'dailyMix'> }) {
  const meta = MIX_META[kind]
  const server = useConfigStore((s) => s.server)
  const { songs, reasons, bpm, status, loading, load } = useMixBucket(kind)
  const analysis = useLibraryStore((s) => s.forYouAnalysis)
  const playQueue = usePlayerStore((s) => s.playQueue)
  const appendToQueue = usePlayerStore((s) => s.appendToQueue)
  const navigate = useLibraryStore((s) => s.navigate)
  const toast = useToastStore((s) => s.show)
  const { openId, toggle, rate } = useQuickRate(meta.title)

  useEffect(() => {
    if (server) void load(server)
  }, [server, load])

  const play = (list: Song[], opts?: { shuffle?: boolean }) => {
    if (list.length) {
      playQueue(list, 0, {
        source: 'manual',
        sourceLabel: meta.title,
        shuffle: opts?.shuffle,
      })
    }
  }
  const covers = songs.slice(0, 4)
  const wash = useCoverWash(covers[0] ? covers[0].coverArt || covers[0].albumId : null)
  const totalDuration = songs.reduce((sum, s) => sum + (s.duration ?? 0), 0)

  return (
    <section
      className={`content-section detail for-you-page ${wash ? 'detail--washed' : ''}`}
      style={wash ? ({ '--detail-wash': wash } as CSSProperties) : undefined}
    >
      <div className="detail-hero">
        {covers.length === 4 ? (
          <div className="detail-cover for-you-mosaic" aria-hidden>
            {covers.map((s) => (
              <CoverArt key={s.id} id={s.coverArt || s.albumId || s.id} size={200} alt="" />
            ))}
          </div>
        ) : (
          <div className="detail-cover for-you-mosaic for-you-mosaic--empty" aria-hidden>
            <IconStar size={56} />
          </div>
        )}
        <div className="detail-info">
          <div className="detail-type">{meta.eyebrow}</div>
          <h1>{meta.title}</h1>
          <p className="detail-meta">
            {songs.length} songs
            {totalDuration ? ` · ${formatDuration(totalDuration)}` : ''}
          </p>
          <p className="detail-comment">{meta.blurb}</p>
          {kind === 'forYou' &&
            analysis &&
            analysis.total > 0 &&
            analysis.analyzed < analysis.total && (
              <p className="detail-meta for-you-analysis">
                Listening to your library · {analysis.analyzed.toLocaleString()} of{' '}
                {analysis.total.toLocaleString()} songs{analysis.running ? '' : ' (paused)'}
              </p>
            )}
          <div className="detail-actions">
            {kind === 'discover' && (
              <button
                type="button"
                className="btn btn-primary detail-act--play rate-swipe-cta"
                disabled={status === 'unavailable' || status === 'needsRatings'}
                onClick={() => navigate('rateSwipe')}
              >
                <IconStar size={16} /> <span className="btn-label">Swipe rate</span>
              </button>
            )}
            <button
              type="button"
              className={`btn ${kind === 'discover' ? 'btn-secondary' : 'btn-primary'} detail-act--play`}
              aria-label="Play"
              disabled={!songs.length}
              onClick={() => play(songs)}
            >
              <IconPlay size={16} /> <span className="btn-label">Play</span>
            </button>
            <button
              type="button"
              className="btn btn-secondary detail-act--shuffle"
              disabled={!songs.length}
              onClick={() => play(songs, { shuffle: true })}
            >
              <IconShuffle size={16} /> <span className="btn-label">Shuffle</span>
            </button>
            <button
              type="button"
              className="btn btn-secondary detail-act--queue"
              disabled={!songs.length}
              onClick={() => {
                appendToQueue(songs)
                toast(`${meta.title} queued`)
              }}
            >
              <IconQueue size={16} /> <span className="btn-label">Queue</span>
            </button>
            {server && (
              <button
                type="button"
                className={`btn btn-secondary detail-act--edit ${loading ? 'is-busy' : ''}`}
                aria-label="Refresh"
                disabled={loading}
                onClick={() => void load(server, { force: true })}
              >
                <IconRefresh size={16} />{' '}
                <span className="btn-label">{loading ? 'Refreshing…' : 'Refresh'}</span>
              </button>
            )}
          </div>
        </div>
      </div>

      {status === 'unavailable' ? (
        <div className="empty">Recommendations need a Navidrome server connected through Cirrus.</div>
      ) : status === 'needsRatings' ? (
        <div className="empty">{NEEDS_RATINGS}</div>
      ) : loading && !songs.length ? (
        <MixLoading
          title={`Building ${meta.title}`}
          hint="Scoring your library — usually a few seconds"
          variant="page"
          onRetry={server ? () => void load(server, { force: true }) : undefined}
        />
      ) : (
        <SongTable
          songs={songs}
          allowLike={false}
          numberByPosition
          emptyMessage="Nothing here right now — try Refresh."
          renderSubtitle={(song) =>
            openId === song.id ? (
              <RateStrip song={song} onRate={rate} />
            ) : (
              [
                reasons[song.id],
                !reasons[song.id]?.includes('BPM') && bpm[song.id] && `${bpm[song.id]} BPM`,
              ]
                .filter(Boolean)
                .join(' · ')
            )
          }
          renderRowActions={(song) => (
            <RateToggle
              song={song}
              open={openId === song.id}
              onToggle={toggle}
              className="icon-btn rec-row-vote"
            />
          )}
        />
      )}
    </section>
  )
}

/** Home rail of Daily Mix cards */
export function DailyMixesRail({ size = 'comfortable' }: { size?: HomeSectionSize }) {
  const server = useConfigStore((s) => s.server)
  const mixes = useLibraryStore((s) => s.dailyMixes)
  const status = useLibraryStore((s) => s.dailyMixesStatus)
  const loading = useLibraryStore((s) => s.dailyMixesLoading)
  const load = useLibraryStore((s) => s.loadDailyMixes)
  const navigate = useLibraryStore((s) => s.navigate)

  if (status === 'unavailable') return null
  if (status === 'idle' && !loading) return null
  if (status === 'needsRatings') {
    return (
      <section className={`rail-section rail-section--${size}`}>
        <div className="section-title-row">
          <h2 className="section-title">Daily mixes</h2>
        </div>
        <p className="rec-empty">{NEEDS_RATINGS}</p>
      </section>
    )
  }

  return (
    <section className={`rail-section rail-section--${size} daily-mixes-rail`}>
      <div className="section-title-row">
        <div>
          <h2 className="section-title">Daily mixes</h2>
          <p className="rail-reason">Taste clusters · refreshes each day</p>
        </div>
        {server && (
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            aria-label="Refresh daily mixes"
            disabled={loading}
            onClick={() => void load(server, { force: true })}
          >
            <IconRefresh size={14} />
          </button>
        )}
      </div>
      {loading && !mixes.length ? (
        <MixLoading
          title="Building today’s mixes"
          hint="Grouping songs into taste lanes…"
          variant="cards"
          onRetry={server ? () => void load(server, { force: true }) : undefined}
        />
      ) : (
        <div className="h-rail h-rail--albums" role="list">
          {mixes.map((m) => (
            <DailyMixCard key={m.id} mix={m} onOpen={() => navigate('dailyMix', m.id)} />
          ))}
        </div>
      )}
    </section>
  )
}

/** Prefer unique album art, then fill/tile up to 16 for a 4×4 mosaic. */
function dailyMixMosaicCovers(songs: DailyMixPayload['songs'], n = 16) {
  const out: DailyMixPayload['songs'] = []
  const seen = new Set<string>()
  for (const s of songs) {
    const key = s.coverArt || s.albumId || s.id
    if (seen.has(key)) continue
    seen.add(key)
    out.push(s)
    if (out.length >= n) return out
  }
  for (const s of songs) {
    if (out.some((x) => x.id === s.id)) continue
    out.push(s)
    if (out.length >= n) return out
  }
  // Tile what we have so the square stays full
  if (out.length && out.length < n) {
    const base = out.slice()
    while (out.length < n) out.push(base[out.length % base.length]!)
  }
  return out
}

const DAILY_MIX_HUES = [348, 198, 162, 38, 276, 18, 222, 96]

function dailyMixNumber(mix: DailyMixPayload) {
  const fromTitle = mix.title.match(/(\d+)\s*$/)
  if (fromTitle) return Math.max(1, Number(fromTitle[1]))
  const fromId = mix.id.match(/(\d+)/)
  if (fromId) return Math.max(1, Number(fromId[1]))
  return 1
}

function DailyMixCover({
  mix,
  size = 'rail',
}: {
  mix: DailyMixPayload
  size?: 'rail' | 'detail'
}) {
  const covers = dailyMixMosaicCovers(mix.songs, 16)
  const num = dailyMixNumber(mix)
  const hue = DAILY_MIX_HUES[(num - 1) % DAILY_MIX_HUES.length]!
  const thumb = size === 'detail' ? 120 : 64
  return (
    <div
      className={`daily-mix-cover daily-mix-cover--${size}`}
      style={{ '--dm-hue': String(hue) } as CSSProperties}
      aria-hidden
    >
      <div className="daily-mix-mosaic">
        {covers.length ? (
          covers.map((s, i) => (
            <CoverArt
              key={`${s.id}-${i}`}
              id={s.coverArt || s.albumId || s.id}
              size={thumb}
              alt=""
            />
          ))
        ) : (
          <div className="daily-mix-mosaic-empty">
            <IconStar size={size === 'detail' ? 48 : 28} />
          </div>
        )}
      </div>
      <div className="daily-mix-cover-veil" />
      <div className="daily-mix-cover-stripe" />
      <div className="daily-mix-cover-badge">
        <span className="daily-mix-cover-label">Daily Mix</span>
        <span className="daily-mix-cover-num">{num}</span>
      </div>
    </div>
  )
}

function DailyMixCard({ mix, onOpen }: { mix: DailyMixPayload; onOpen: () => void }) {
  return (
    <button type="button" className="daily-mix-card rail-card" role="listitem" onClick={onOpen}>
      <div className="rail-card-art">
        <DailyMixCover mix={mix} size="rail" />
      </div>
      <div className="daily-mix-card-text">
        <div className="daily-mix-card-title rail-card-name">{mix.title}</div>
        <div className="daily-mix-card-sub rail-card-meta">{mix.subtitle}</div>
      </div>
    </button>
  )
}

/** Full Daily Mix page */
export function DailyMixPage() {
  const mixId = useLibraryStore((s) => s.viewParam)
  const server = useConfigStore((s) => s.server)
  const mixes = useLibraryStore((s) => s.dailyMixes)
  const status = useLibraryStore((s) => s.dailyMixesStatus) as MixStatus
  const loading = useLibraryStore((s) => s.dailyMixesLoading)
  const load = useLibraryStore((s) => s.loadDailyMixes)
  const playQueue = usePlayerStore((s) => s.playQueue)
  const appendToQueue = usePlayerStore((s) => s.appendToQueue)
  const toast = useToastStore((s) => s.show)
  const mix = mixes.find((m) => m.id === mixId) ?? null
  const { openId, toggle, rate } = useQuickRate(mix?.title ?? 'Daily Mix')
  const songs = mix?.songs ?? []
  const lead = songs[0]
  const wash = useCoverWash(lead ? lead.coverArt || lead.albumId : null)

  useEffect(() => {
    if (server) void load(server)
  }, [server, load])

  if (!mix) {
    return (
      <section className="content-section detail">
        {loading ? (
          <MixLoading
            title="Loading this mix"
            hint="Pulling today’s taste lane…"
            variant="page"
            onRetry={server ? () => void load(server, { force: true }) : undefined}
          />
        ) : (
          <div className="empty">This daily mix isn’t available right now.</div>
        )}
      </section>
    )
  }
  const totalDuration = songs.reduce((sum, s) => sum + (s.duration ?? 0), 0)
  const play = (list: Song[], opts?: { shuffle?: boolean }) => {
    if (list.length) {
      playQueue(list, 0, {
        source: 'manual',
        sourceLabel: mix.title,
        shuffle: opts?.shuffle,
      })
    }
  }

  return (
    <section
      className={`content-section detail for-you-page ${wash ? 'detail--washed' : ''}`}
      style={wash ? ({ '--detail-wash': wash } as CSSProperties) : undefined}
    >
      <div className="detail-hero">
        <div className="detail-cover daily-mix-cover-wrap">
          <DailyMixCover mix={mix} size="detail" />
        </div>
        <div className="detail-info">
          <div className="detail-type">Daily mix</div>
          <h1>{mix.title}</h1>
          <p className="detail-meta">
            {mix.subtitle}
            {songs.length ? ` · ${songs.length} songs` : ''}
            {totalDuration ? ` · ${formatDuration(totalDuration)}` : ''}
          </p>
          <p className="detail-comment">
            A lane of your taste — sticky for today. Tap ☆ to rate a song.
          </p>
          <div className="detail-actions">
            <button
              type="button"
              className="btn btn-primary detail-act--play"
              disabled={!songs.length}
              onClick={() => play(songs)}
            >
              <IconPlay size={16} /> <span className="btn-label">Play</span>
            </button>
            <button
              type="button"
              className="btn btn-secondary detail-act--shuffle"
              disabled={!songs.length}
              onClick={() => play(songs, { shuffle: true })}
            >
              <IconShuffle size={16} /> <span className="btn-label">Shuffle</span>
            </button>
            <button
              type="button"
              className="btn btn-secondary detail-act--queue"
              disabled={!songs.length}
              onClick={() => {
                appendToQueue(songs)
                toast(`${mix.title} queued`)
              }}
            >
              <IconQueue size={16} /> <span className="btn-label">Queue</span>
            </button>
            {server && (
              <button
                type="button"
                className={`btn btn-secondary detail-act--edit ${loading ? 'is-busy' : ''}`}
                disabled={loading}
                onClick={() => void load(server, { force: true })}
              >
                <IconRefresh size={16} />{' '}
                <span className="btn-label">{loading ? 'Refreshing…' : 'Refresh'}</span>
              </button>
            )}
          </div>
        </div>
      </div>

      {status === 'needsRatings' ? (
        <div className="empty">{NEEDS_RATINGS}</div>
      ) : (
        <SongTable
          songs={songs}
          allowLike={false}
          numberByPosition
          emptyMessage="Nothing in this mix right now."
          renderSubtitle={(song) =>
            openId === song.id ? (
              <RateStrip song={song} onRate={rate} />
            ) : (
              [
                mix.reasons[song.id],
                !mix.reasons[song.id]?.includes('BPM') &&
                  mix.bpm[song.id] &&
                  `${mix.bpm[song.id]} BPM`,
              ]
                .filter(Boolean)
                .join(' · ')
            )
          }
          renderRowActions={(song) => (
            <RateToggle
              song={song}
              open={openId === song.id}
              onToggle={toggle}
              className="icon-btn rec-row-vote"
            />
          )}
        />
      )}
    </section>
  )
}

const MOOD_HUES: Record<string, number> = {
  happy: 48,
  sad: 222,
  workout: 8,
  picnic: 96,
  coastalDrive: 198,
  lateNightDrive: 268,
  campfire: 28,
  focus: 186,
  party: 318,
  chill: 168,
}

function moodHue(id: string) {
  return MOOD_HUES[id] ?? 200
}

/** Home rail of curated mood mix cards */
export function MoodMixesRail({ size = 'comfortable' }: { size?: HomeSectionSize }) {
  const server = useConfigStore((s) => s.server)
  const mixes = useLibraryStore((s) => s.moodMixes)
  const status = useLibraryStore((s) => s.moodMixesStatus)
  const loading = useLibraryStore((s) => s.moodMixesLoading)
  const load = useLibraryStore((s) => s.loadMoodMixes)
  const navigate = useLibraryStore((s) => s.navigate)

  if (status === 'unavailable') return null
  if (status === 'idle' && !loading) return null
  if (status === 'needsRatings') {
    return (
      <section className={`rail-section rail-section--${size}`}>
        <div className="section-title-row">
          <h2 className="section-title">Mood mixes</h2>
        </div>
        <p className="rec-empty">{NEEDS_RATINGS}</p>
      </section>
    )
  }

  return (
    <section className={`rail-section rail-section--${size} mood-mixes-rail`}>
      <div className="section-title-row">
        <div>
          <h2 className="section-title">Mood mixes</h2>
          <p className="rail-reason">Taste + 4★/5★ (≤60%) · refreshes each day</p>
        </div>
        <div className="section-title-actions">
          {mixes.length > 0 && (
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={() => navigate('moods')}
            >
              See all
            </button>
          )}
          {server && (
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              aria-label="Refresh mood mixes"
              disabled={loading}
              onClick={() => void load(server, { force: true })}
            >
              <IconRefresh size={14} />
            </button>
          )}
        </div>
      </div>
      {loading && !mixes.length ? (
        <MixLoading
          title="Building mood mixes"
          hint="Matching vibes to your taste…"
          variant="cards"
          onRetry={server ? () => void load(server, { force: true }) : undefined}
        />
      ) : (
        <div className="h-rail h-rail--albums" role="list">
          {mixes.map((m) => (
            <MoodMixCard key={m.id} mix={m} onOpen={() => navigate('moodMix', m.id)} />
          ))}
        </div>
      )}
    </section>
  )
}

function MoodMixCover({
  mix,
  size = 'rail',
}: {
  mix: DailyMixPayload
  size?: 'rail' | 'detail'
}) {
  const covers = dailyMixMosaicCovers(mix.songs, 16)
  const hue = moodHue(mix.id)
  const thumb = size === 'detail' ? 120 : 64
  return (
    <div
      className={`daily-mix-cover mood-mix-cover daily-mix-cover--${size}`}
      style={{ '--dm-hue': String(hue) } as CSSProperties}
      aria-hidden
    >
      <div className="daily-mix-mosaic">
        {covers.length ? (
          covers.map((s, i) => (
            <CoverArt
              key={`${s.id}-${i}`}
              id={s.coverArt || s.albumId || s.id}
              size={thumb}
              alt=""
            />
          ))
        ) : (
          <div className="daily-mix-mosaic-empty">
            <IconStar size={size === 'detail' ? 48 : 28} />
          </div>
        )}
      </div>
      <div className="daily-mix-cover-veil" />
      <div className="daily-mix-cover-stripe" />
      <div className="daily-mix-cover-badge mood-mix-cover-badge">
        <span className="daily-mix-cover-label">Mood</span>
        <span className="mood-mix-cover-title">{mix.title}</span>
      </div>
    </div>
  )
}

function MoodMixCard({ mix, onOpen }: { mix: DailyMixPayload; onOpen: () => void }) {
  return (
    <button type="button" className="daily-mix-card rail-card" role="listitem" onClick={onOpen}>
      <div className="rail-card-art">
        <MoodMixCover mix={mix} size="rail" />
      </div>
      <div className="daily-mix-card-text">
        <div className="daily-mix-card-title rail-card-name">{mix.title}</div>
        <div className="daily-mix-card-sub rail-card-meta">{mix.subtitle}</div>
      </div>
    </button>
  )
}

/** Full Moods browse grid */
export function MoodsPage() {
  const server = useConfigStore((s) => s.server)
  const mixes = useLibraryStore((s) => s.moodMixes)
  const status = useLibraryStore((s) => s.moodMixesStatus) as MixStatus
  const loading = useLibraryStore((s) => s.moodMixesLoading)
  const load = useLibraryStore((s) => s.loadMoodMixes)
  const navigate = useLibraryStore((s) => s.navigate)

  useEffect(() => {
    if (server) void load(server)
  }, [server, load])

  return (
    <section className="content-section moods-page">
      <div className="section-title-row">
        <div>
          <h2 className="section-title">Mood mixes</h2>
          <p className="rail-reason">Curated vibes from your taste · sticky for today</p>
        </div>
        {server && (
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            aria-label="Refresh mood mixes"
            disabled={loading}
            onClick={() => void load(server, { force: true })}
          >
            <IconRefresh size={14} />
          </button>
        )}
      </div>
      {status === 'needsRatings' ? (
        <div className="empty">{NEEDS_RATINGS}</div>
      ) : loading && !mixes.length ? (
        <MixLoading
          title="Building mood mixes"
          hint="Matching vibes to your taste…"
          variant="page"
          onRetry={server ? () => void load(server, { force: true }) : undefined}
        />
      ) : !mixes.length ? (
        <div className="empty">
          No mood mixes ready yet — rate a few songs or wait for sound analysis.
        </div>
      ) : (
        <div className="moods-grid" role="list">
          {mixes.map((m) => (
            <MoodMixCard key={m.id} mix={m} onOpen={() => navigate('moodMix', m.id)} />
          ))}
        </div>
      )}
    </section>
  )
}

/** Full Mood Mix detail page */
export function MoodMixPage() {
  const mixId = useLibraryStore((s) => s.viewParam)
  const server = useConfigStore((s) => s.server)
  const mixes = useLibraryStore((s) => s.moodMixes)
  const status = useLibraryStore((s) => s.moodMixesStatus) as MixStatus
  const loading = useLibraryStore((s) => s.moodMixesLoading)
  const load = useLibraryStore((s) => s.loadMoodMixes)
  const playQueue = usePlayerStore((s) => s.playQueue)
  const appendToQueue = usePlayerStore((s) => s.appendToQueue)
  const toast = useToastStore((s) => s.show)
  const navigate = useLibraryStore((s) => s.navigate)
  const mix = mixes.find((m) => m.id === mixId) ?? null
  const { openId, toggle, rate } = useQuickRate(mix?.title ?? 'Mood mix')
  const songs = mix?.songs ?? []
  const lead = songs[0]
  const wash = useCoverWash(lead ? lead.coverArt || lead.albumId : null)

  useEffect(() => {
    if (server) void load(server)
  }, [server, load])

  if (!mix) {
    return (
      <section className="content-section detail">
        {loading ? (
          <MixLoading
            title="Loading this mood"
            hint="Pulling today’s vibe…"
            variant="page"
            onRetry={server ? () => void load(server, { force: true }) : undefined}
          />
        ) : (
          <div className="empty">
            This mood isn’t available right now.{' '}
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => navigate('moods')}>
              Browse moods
            </button>
          </div>
        )}
      </section>
    )
  }
  const totalDuration = songs.reduce((sum, s) => sum + (s.duration ?? 0), 0)
  const play = (list: Song[], opts?: { shuffle?: boolean }) => {
    if (list.length) {
      playQueue(list, 0, {
        source: 'manual',
        sourceLabel: mix.title,
        shuffle: opts?.shuffle,
      })
    }
  }

  return (
    <section
      className={`content-section detail for-you-page ${wash ? 'detail--washed' : ''}`}
      style={wash ? ({ '--detail-wash': wash } as CSSProperties) : undefined}
    >
      <div className="detail-hero">
        <div className="detail-cover daily-mix-cover-wrap">
          <MoodMixCover mix={mix} size="detail" />
        </div>
        <div className="detail-info">
          <div className="detail-type">Mood mix</div>
          <h1>{mix.title}</h1>
          <p className="detail-meta">
            {mix.subtitle}
            {songs.length ? ` · ${songs.length} songs` : ''}
            {totalDuration ? ` · ${formatDuration(totalDuration)}` : ''}
          </p>
          <p className="detail-comment">
            Songs that fit this mood and your taste. 4★/5★ favourites at most 60%; 3★ vibe
            picks are uncapped. Sticky for today — tap ☆ to rate.
          </p>
          <div className="detail-actions">
            <button
              type="button"
              className="btn btn-primary detail-act--play"
              disabled={!songs.length}
              onClick={() => play(songs)}
            >
              <IconPlay size={16} /> <span className="btn-label">Play</span>
            </button>
            <button
              type="button"
              className="btn btn-secondary detail-act--shuffle"
              disabled={!songs.length}
              onClick={() => play(songs, { shuffle: true })}
            >
              <IconShuffle size={16} /> <span className="btn-label">Shuffle</span>
            </button>
            <button
              type="button"
              className="btn btn-secondary detail-act--queue"
              disabled={!songs.length}
              onClick={() => {
                appendToQueue(songs)
                toast(`${mix.title} queued`)
              }}
            >
              <IconQueue size={16} /> <span className="btn-label">Queue</span>
            </button>
            {server && (
              <button
                type="button"
                className={`btn btn-secondary detail-act--edit ${loading ? 'is-busy' : ''}`}
                disabled={loading}
                onClick={() => void load(server, { force: true })}
              >
                <IconRefresh size={16} />{' '}
                <span className="btn-label">{loading ? 'Refreshing…' : 'Refresh'}</span>
              </button>
            )}
          </div>
        </div>
      </div>

      {status === 'needsRatings' ? (
        <div className="empty">{NEEDS_RATINGS}</div>
      ) : (
        <SongTable
          songs={songs}
          allowLike={false}
          numberByPosition
          emptyMessage="Nothing in this mood right now."
          renderSubtitle={(song) =>
            openId === song.id ? (
              <RateStrip song={song} onRate={rate} />
            ) : (
              [
                mix.reasons[song.id],
                !mix.reasons[song.id]?.includes('BPM') &&
                  mix.bpm[song.id] &&
                  `${mix.bpm[song.id]} BPM`,
              ]
                .filter(Boolean)
                .join(' · ')
            )
          }
          renderRowActions={(song) => (
            <RateToggle
              song={song}
              open={openId === song.id}
              onToggle={toggle}
              className="icon-btn rec-row-vote"
            />
          )}
        />
      )}
    </section>
  )
}
