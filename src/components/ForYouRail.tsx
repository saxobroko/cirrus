import { useEffect, useState, type CSSProperties } from 'react'
import { setRating } from '../api/subsonic'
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
import { useLibraryStore } from '../stores/library'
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

const TITLE = 'For you'

function shuffled<T>(items: T[]): T[] {
  const out = [...items]
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1))
    ;[out[i], out[j]] = [out[j], out[i]]
  }
  return out
}

/** Keeps taps inside the rating controls from playing or long-pressing the row */
const contain = {
  onClick: (e: React.SyntheticEvent) => e.stopPropagation(),
  onTouchStart: (e: React.SyntheticEvent) => e.stopPropagation(),
  onContextMenu: (e: React.SyntheticEvent) => e.stopPropagation(),
}

/** The one song whose star strip is open; rating it drops it from For you */
function useQuickRate() {
  const server = useConfigStore((s) => s.server)
  const toast = useToastStore((s) => s.show)
  const [openId, setOpenId] = useState<string | null>(null)
  const rate = (song: Song, stars: number) => {
    if (!server) return
    setOpenId(null)
    setRating(server, song.id, stars).then(
      () => toast(`Rated ${stars}★ — For you will learn from it`),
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

/** Unrated songs picked from your star ratings, each quick to rate in place */
export function ForYouRail({ size = 'comfortable', limit }: { size?: HomeSectionSize; limit: number }) {
  const server = useConfigStore((s) => s.server)
  const songs = useLibraryStore((s) => s.forYou)
  const reasons = useLibraryStore((s) => s.forYouReasons)
  const status = useLibraryStore((s) => s.forYouStatus)
  const loading = useLibraryStore((s) => s.forYouLoading)
  const loadForYou = useLibraryStore((s) => s.loadForYou)
  const navigate = useLibraryStore((s) => s.navigate)
  const playSong = usePlayerStore((s) => s.playSong)
  const playQueue = usePlayerStore((s) => s.playQueue)
  const { openId, toggle, rate } = useQuickRate()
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
            onClick={() => navigate('forYou')}
            aria-label={`Open ${TITLE}`}
          >
            <h2 className="section-title">{TITLE}</h2>
            <IconChevronLeft size={18} className="section-title-chevron" />
          </button>
          <p className="rail-reason">Unrated songs picked from your star ratings</p>
        </div>
        <div className="section-title-actions">
          {shown.length > 0 && (
            <>
              <button
                type="button"
                className="glass-round glass-round--accent"
                aria-label={`Play ${TITLE}`}
                title="Play all"
                onClick={() => playQueue(songs, 0, { source: 'manual', sourceLabel: TITLE })}
              >
                <IconPlay size={16} />
              </button>
              <button
                type="button"
                className="glass-round"
                aria-label={`Shuffle ${TITLE}`}
                title="Shuffle"
                onClick={() =>
                  playQueue(shuffled(songs), 0, { source: 'manual', sourceLabel: TITLE })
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
              aria-label="Refresh recommendations"
              title="Refresh"
              disabled={loading}
              onClick={() => void loadForYou(server, { force: true })}
            >
              <IconRefresh size={14} />
            </button>
          )}
        </div>
      </div>

      {status === 'needsRatings' ? (
        <p className="rec-empty">{NEEDS_RATINGS}</p>
      ) : loading && shown.length === 0 ? (
        <div className="loading">Finding songs you’ll like…</div>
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
                <RateToggle song={song} open={openId === song.id} onToggle={toggle} className="rec-vote" />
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

/** Full "For you" list, laid out like a playlist */
export function ForYouPage() {
  const server = useConfigStore((s) => s.server)
  const songs = useLibraryStore((s) => s.forYou)
  const reasons = useLibraryStore((s) => s.forYouReasons)
  const bpm = useLibraryStore((s) => s.forYouBpm)
  const analysis = useLibraryStore((s) => s.forYouAnalysis)
  const status = useLibraryStore((s) => s.forYouStatus)
  const loading = useLibraryStore((s) => s.forYouLoading)
  const loadForYou = useLibraryStore((s) => s.loadForYou)
  const playQueue = usePlayerStore((s) => s.playQueue)
  const appendToQueue = usePlayerStore((s) => s.appendToQueue)
  const toast = useToastStore((s) => s.show)
  const { openId, toggle, rate } = useQuickRate()

  useEffect(() => {
    if (server) void loadForYou(server)
  }, [server, loadForYou])

  const play = (list: Song[]) => {
    if (list.length) playQueue(list, 0, { source: 'manual', sourceLabel: TITLE })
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
          <div className="detail-type">Made from your ratings</div>
          <h1>{TITLE}</h1>
          <p className="detail-meta">
            {songs.length} songs
            {totalDuration ? ` · ${formatDuration(totalDuration)}` : ''}
          </p>
          <p className="detail-comment">
            Unrated songs that match what you rate 4★ and 5★ and play most — by artist, genre,
            mood and how they sound. Tap ☆ to rate one — it teaches the next refresh.
          </p>
          {analysis && analysis.total > 0 && analysis.analyzed < analysis.total && (
            <p className="detail-meta for-you-analysis">
              Listening to your library · {analysis.analyzed.toLocaleString()} of{' '}
              {analysis.total.toLocaleString()} songs{analysis.running ? '' : ' (paused)'}
            </p>
          )}
          <div className="detail-actions">
            <button
              type="button"
              className="btn btn-primary detail-act--play"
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
              onClick={() => play(shuffled(songs))}
            >
              <IconShuffle size={16} /> <span className="btn-label">Shuffle</span>
            </button>
            <button
              type="button"
              className="btn btn-secondary detail-act--queue"
              disabled={!songs.length}
              onClick={() => {
                appendToQueue(songs)
                toast('For you queued')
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
                onClick={() => void loadForYou(server, { force: true })}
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
        <div className="loading">Finding songs you’ll like…</div>
      ) : (
        <SongTable
          songs={songs}
          allowLike={false}
          numberByPosition
          emptyMessage="Nothing to recommend right now — try Refresh."
          renderSubtitle={(song) =>
            openId === song.id ? (
              <RateStrip song={song} onRate={rate} />
            ) : (
              [reasons[song.id], !reasons[song.id]?.includes('BPM') && bpm[song.id] && `${bpm[song.id]} BPM`]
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
