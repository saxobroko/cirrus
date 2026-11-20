import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type PointerEvent as ReactPointerEvent,
} from 'react'
import { Capacitor } from '@capacitor/core'
import { Haptics, ImpactStyle } from '@capacitor/haptics'
import type { Song } from '../api/types'
import { setRating } from '../api/subsonic'
import { formatDuration } from '../lib/format'
import {
  abandonPreviewSession,
  beginPreviewSession,
  endPreviewSession,
  isPreviewActive,
  playPreview,
  prefetchPreview,
} from '../lib/preview-player'
import {
  currentStreamContext,
  playbackQuality,
} from '../lib/stream-playback'
import { useConfigStore } from '../stores/config'
import { useLibraryStore } from '../stores/library'
import { usePlayerStore } from '../stores/player'
import { usePrefsStore } from '../stores/prefs'
import { useToastStore } from '../stores/toast'
import { CoverArt } from './CoverArt'
import { IconChevronLeft, IconStar } from './Icons'

const COMMIT_PX = 92
const EDGE_GUARD_PX = 28
const LEFT_BANDS = [3, 2, 1] as const
const RIGHT_BANDS = [4, 5] as const

function haptic(style: ImpactStyle = ImpactStyle.Light) {
  if (Capacitor.isNativePlatform()) void Haptics.impact({ style }).catch(() => {})
}

/** Map finger Y (0 top → 1 bottom of card) + direction to a star rating. */
export function ratingFromSwipe(dx: number, yNorm: number): number | null {
  if (Math.abs(dx) < 12) return null
  const y = Math.max(0, Math.min(1, yNorm))
  if (dx < 0) {
    // Top = harsh (1), bottom = mild (3)
    const i = Math.min(2, Math.floor(y * 3))
    return LEFT_BANDS[2 - i]
  }
  // Top = love (5), bottom = mild (4)
  const i = Math.min(1, Math.floor(y * 2))
  return RIGHT_BANDS[1 - i]
}

function StarRow({ n, lit }: { n: number; lit: boolean }) {
  return (
    <span className={`rate-swipe-stars ${lit ? 'is-lit' : ''}`} aria-hidden>
      {Array.from({ length: 5 }, (_, i) => (
        <IconStar key={i} size={22} filled={i < n} />
      ))}
    </span>
  )
}

function QualityChip({ song }: { song: Song }) {
  const streamQuality = usePrefsStore((s) => s.streamQuality)
  const q = playbackQuality(song, streamQuality, currentStreamContext(song.id))
  return (
    <span className="rate-swipe-chip" title={q.sourceLabel}>
      {q.label}
      {q.transcoded ? <span className="rate-swipe-tc">TC</span> : null}
    </span>
  )
}

function SwipeCard({
  song,
  style,
  dragging,
  pending,
  dx,
  onPointerDown,
  front,
}: {
  song: Song
  style?: CSSProperties
  dragging?: boolean
  pending: number | null
  dx: number
  onPointerDown?: (e: ReactPointerEvent) => void
  front: boolean
}) {
  const reject = dx < -20
  const keep = dx > 20
  return (
    <article
      className={[
        'rate-swipe-card',
        front ? 'is-front' : 'is-back',
        dragging ? 'is-dragging' : '',
        reject ? 'is-reject' : '',
        keep ? 'is-keep' : '',
      ]
        .filter(Boolean)
        .join(' ')}
      style={style}
      onPointerDown={front ? onPointerDown : undefined}
    >
      <div className="rate-swipe-art">
        <CoverArt
          id={song.coverArt || song.albumId || song.id}
          size={600}
          alt=""
          priority={front}
        />
      </div>
      {front ? (
        <div className="rate-swipe-meta">
          <h2 className="rate-swipe-title">{song.title}</h2>
          <p className="rate-swipe-artist">{song.artist}</p>
          <p className="rate-swipe-album">{song.album}</p>
          <div className="rate-swipe-facts">
            {song.duration != null ? (
              <span>{formatDuration(song.duration)}</span>
            ) : null}
            <QualityChip song={song} />
          </div>
        </div>
      ) : null}
      {front && pending != null ? (
        <div
          className={`rate-swipe-overlay ${pending <= 3 ? 'is-reject' : 'is-keep'}`}
          aria-live="polite"
        >
          <StarRow n={pending} lit />
          <span className="rate-swipe-overlay-label">
            {pending}★
          </span>
        </div>
      ) : null}
    </article>
  )
}

export function RateSwipePage() {
  const server = useConfigStore((s) => s.server)
  const navigate = useLibraryStore((s) => s.navigate)
  const discover = useLibraryStore((s) => s.discover)
  const discoverStatus = useLibraryStore((s) => s.discoverStatus)
  const discoverLoading = useLibraryStore((s) => s.discoverLoading)
  const loadDiscover = useLibraryStore((s) => s.loadDiscover)
  const toast = useToastStore((s) => s.show)
  const isPlaying = usePlayerStore((s) => s.isPlaying)

  const [deck, setDeck] = useState<Song[]>([])
  const [dx, setDx] = useState(0)
  const [dy, setDy] = useState(0)
  const [dragging, setDragging] = useState(false)
  const [pending, setPending] = useState<number | null>(null)
  const [busy, setBusy] = useState(false)

  const cardRef = useRef<HTMLDivElement>(null)
  const origin = useRef<{ x: number; y: number; pointerId: number } | null>(null)
  const lastBand = useRef<number | null>(null)
  const frontId = useRef<string | null>(null)
  /** Locally rated this session — keep them out even before Discover syncs */
  const dismissed = useRef(new Set<string>())

  useEffect(() => {
    if (server) void loadDiscover(server)
  }, [server, loadDiscover])

  useEffect(() => {
    setDeck(
      discover.filter(
        (s) => !dismissed.current.has(s.id) && !(s.userRating && s.userRating > 0),
      ),
    )
  }, [discover])

  // Restore main player whenever we leave the page
  useEffect(() => {
    return () => {
      void endPreviewSession()
    }
  }, [])

  // If the user resumes the mini player mid-swipe, drop preview (PlayerBar owns audio)
  useEffect(() => {
    if (isPlaying && isPreviewActive()) abandonPreviewSession()
  }, [isPlaying])

  const front = deck[0] ?? null
  const back = deck[1] ?? null

  useEffect(() => {
    if (!front) {
      void endPreviewSession()
      return
    }
    // commitRating may already have started this card's preview in the tap gesture
    if (frontId.current !== front.id || !isPreviewActive()) {
      frontId.current = front.id
      beginPreviewSession()
      void playPreview(front)
    }
    prefetchPreview(deck[1])
    prefetchPreview(deck[2])
  }, [front?.id]) // eslint-disable-line react-hooks/exhaustive-deps

  const commitRating = useCallback(
    (song: Song, stars: number) => {
      if (!server || busy) return
      // Advance the deck immediately — don't wait on setRating (CF/Navidrome lag).
      const next = deck.find((s) => s.id !== song.id) ?? null
      const afterNext = deck.find((s) => s.id !== song.id && s.id !== next?.id)
      setBusy(true)
      haptic(ImpactStyle.Medium)
      setDx(0)
      setDy(0)
      setPending(null)
      setDragging(false)
      lastBand.current = null
      dismissed.current.add(song.id)
      setDeck((d) => d.filter((s) => s.id !== song.id))
      toast(`${stars}★ · ${song.title}`)
      // Kick next chorus in this gesture turn so iOS audio unlock stays warm
      if (next) {
        frontId.current = next.id
        beginPreviewSession()
        void playPreview(next)
        prefetchPreview(afterNext)
      }
      void setRating(server, song.id, stars).then(
        () => {},
        () => {
          toast('Could not save rating')
          dismissed.current.delete(song.id)
          setDeck((d) => (d.some((s) => s.id === song.id) ? d : [song, ...d]))
        },
      )
      // Short lock so a double-tap doesn't rate two cards as one gesture
      window.setTimeout(() => setBusy(false), 180)
    },
    [server, busy, toast, deck],
  )

  const onPointerDown = (e: ReactPointerEvent) => {
    if (!front || busy) return
    if (e.button != null && e.button !== 0) return
    // Don't fight edge swipe-back
    if (e.clientX < EDGE_GUARD_PX) return
    origin.current = { x: e.clientX, y: e.clientY, pointerId: e.pointerId }
    ;(e.currentTarget as HTMLElement).setPointerCapture(e.pointerId)
    setDragging(true)
    // Ensure audio unlock on first gesture
    if (frontId.current === front.id) void playPreview(front)
  }

  const onPointerMove = (e: ReactPointerEvent) => {
    const o = origin.current
    if (!o || e.pointerId !== o.pointerId || !cardRef.current) return
    const ndx = e.clientX - o.x
    const ndy = e.clientY - o.y
    setDx(ndx)
    setDy(ndy * 0.15)
    const rect = cardRef.current.getBoundingClientRect()
    const yNorm = rect.height > 0 ? (e.clientY - rect.top) / rect.height : 0.5
    const next = ratingFromSwipe(ndx, yNorm)
    setPending(next)
    if (next != null && next !== lastBand.current) {
      lastBand.current = next
      haptic(ImpactStyle.Light)
    }
  }

  const endDrag = (e: ReactPointerEvent) => {
    const o = origin.current
    if (!o || e.pointerId !== o.pointerId) return
    origin.current = null
    const stars = pending
    const committed = Math.abs(dx) >= COMMIT_PX && stars != null && front
    setDragging(false)
    if (committed && front && stars != null) {
      void commitRating(front, stars)
      return
    }
    setDx(0)
    setDy(0)
    setPending(null)
    lastBand.current = null
  }

  const tapRate = (stars: number) => {
    if (!front || busy) return
    void commitRating(front, stars)
  }

  const cardStyle = useMemo((): CSSProperties => {
    const rot = dx * 0.04
    return {
      transform: `translate3d(${dx}px, ${dy}px, 0) rotate(${rot}deg)`,
      transition: dragging ? 'none' : 'transform 0.28s ease, opacity 0.2s ease',
    }
  }, [dx, dy, dragging])

  const goBack = () => navigate('discover')

  if (discoverStatus === 'unavailable') {
    return (
      <section className="content-section rate-swipe-page">
        <header className="rate-swipe-header">
          <button type="button" className="icon-btn touch-44" aria-label="Back" onClick={goBack}>
            <IconChevronLeft size={22} />
          </button>
          <h1>Rate</h1>
        </header>
        <div className="empty">Recommendations need a Navidrome server connected through Cirrus.</div>
      </section>
    )
  }

  if (discoverStatus === 'needsRatings') {
    return (
      <section className="content-section rate-swipe-page">
        <header className="rate-swipe-header">
          <button type="button" className="icon-btn touch-44" aria-label="Back" onClick={goBack}>
            <IconChevronLeft size={22} />
          </button>
          <h1>Rate</h1>
        </header>
        <div className="empty">
          Rate a few songs 4★ or 5★ first — then Discover can feed this deck.
        </div>
      </section>
    )
  }

  if (discoverLoading && !deck.length) {
    return (
      <section className="content-section rate-swipe-page">
        <header className="rate-swipe-header">
          <button type="button" className="icon-btn touch-44" aria-label="Back" onClick={goBack}>
            <IconChevronLeft size={22} />
          </button>
          <h1>Rate</h1>
        </header>
        <div className="empty">Building Discover…</div>
      </section>
    )
  }

  if (!front) {
    return (
      <section className="content-section rate-swipe-page">
        <header className="rate-swipe-header">
          <button type="button" className="icon-btn touch-44" aria-label="Back" onClick={goBack}>
            <IconChevronLeft size={22} />
          </button>
          <h1>Rate</h1>
        </header>
        <div className="empty">
          You&apos;re caught up. Refresh Discover for more picks.
          {server ? (
            <div style={{ marginTop: '1rem' }}>
              <button
                type="button"
                className="btn btn-secondary"
                onClick={() => void loadDiscover(server, { force: true })}
              >
                Refresh Discover
              </button>
            </div>
          ) : null}
        </div>
      </section>
    )
  }

  return (
    <section className="content-section rate-swipe-page">
      <header className="rate-swipe-header">
        <button type="button" className="icon-btn touch-44" aria-label="Back" onClick={goBack}>
          <IconChevronLeft size={22} />
        </button>
        <div className="rate-swipe-heading">
          <h1>Rate</h1>
          <p>Swipe left 1–3★ · right 4–5★ · height picks intensity</p>
        </div>
      </header>

      <div
        className="rate-swipe-stage"
        ref={cardRef}
        onPointerMove={onPointerMove}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
      >
        {back ? (
          <SwipeCard
            song={back}
            front={false}
            pending={null}
            dx={0}
            style={{ transform: 'scale(0.96) translateY(10px)' }}
          />
        ) : null}
        <SwipeCard
          song={front}
          front
          dragging={dragging}
          pending={pending}
          dx={dx}
          style={cardStyle}
          onPointerDown={onPointerDown}
        />
      </div>

      <div className="rate-swipe-fallback" role="group" aria-label="Rate with stars">
        {[1, 2, 3, 4, 5].map((n) => (
          <button
            key={n}
            type="button"
            className={`rate-swipe-fallback-btn touch-44 ${n <= 3 ? 'is-cool' : 'is-warm'}`}
            aria-label={`${n} star${n === 1 ? '' : 's'}`}
            disabled={busy}
            onClick={() => tapRate(n)}
          >
            <IconStar size={20} filled={pending != null ? n <= pending : false} />
            <span>{n}</span>
          </button>
        ))}
      </div>
    </section>
  )
}
