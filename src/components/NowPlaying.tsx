import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
} from 'react'
import type { Song } from '../api/types'
import { useConfigStore } from '../stores/config'
import { useEnrichmentStore } from '../stores/enrichment'
import { resolveSearchIdentity } from '../lib/metadata'
import {
  fetchLyricsBackground,
  getCachedLyrics,
  LYRICS_UNAVAILABLE_MSG,
  type LyricLine,
} from '../lib/lyrics'
import { CoverArt } from './CoverArt'
import { formatTime } from '../lib/format'
import {
  IconX,
  IconPlay,
  IconPause,
  IconMic,
  IconExpand,
  IconSkipBack,
  IconSkipForward,
  IconChevronLeft,
} from './Icons'
import { usePlayerStore } from '../stores/player'
import { usePrefsStore } from '../stores/prefs'

interface NowPlayingProps {
  song: Song
  isPlaying: boolean
  currentTime: number
  duration: number
  onClose: () => void
  onTogglePlay: () => void
  onSeek: (t: number) => void
}

export function NowPlaying({
  song,
  isPlaying,
  currentTime,
  duration,
  onClose,
  onTogglePlay,
  onSeek,
}: NowPlayingProps) {
  const server = useConfigStore((s) => s.server)
  const next = usePlayerStore((s) => s.next)
  const prev = usePlayerStore((s) => s.prev)
  const ensureLyrics = useEnrichmentStore((s) => s.ensureLyrics)
  const enrichmentEnabled = useEnrichmentStore((s) => s.enabled)
  const cached = useEnrichmentStore((s) => s.cache[song.id])
  const lyricsFollowPref = usePrefsStore((s) => s.lyricsFollow)

  const [lines, setLines] = useState<LyricLine[]>([])
  const [synced, setSynced] = useState(false)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [source, setSource] = useState<string | null>(null)
  const [matchHint, setMatchHint] = useState<string | null>(null)
  const [showLyrics, setShowLyrics] = useState(true)
  const [coverExpanded, setCoverExpanded] = useState(false)
  const [closing, setClosing] = useState(false)
  /**
   * When false, never auto-scroll — user is free to read.
   * On iOS, auto-scroll was yanking past the correct line; free mode is sticky
   * until they tap "Follow".
   */
  const [followLyrics, setFollowLyrics] = useState(lyricsFollowPref === 'auto')
  const activeRef = useRef<HTMLDivElement>(null)
  const lyricsScrollRef = useRef<HTMLDivElement>(null)
  const lastAutoScrollIndexRef = useRef(-1)
  const programScrollRef = useRef(false)
  const touchActiveRef = useRef(false)

  const identity = useMemo(() => resolveSearchIdentity(song), [song])

  const handleClose = useCallback(() => {
    if (closing) return
    setClosing(true)
    window.setTimeout(() => onClose(), 280)
  }, [closing, onClose])

  useEffect(() => {
    const prevOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    return () => {
      document.body.style.overflow = prevOverflow
    }
  }, [])

  // Reset follow when track changes
  useEffect(() => {
    setFollowLyrics(lyricsFollowPref === 'auto')
    lastAutoScrollIndexRef.current = -1
  }, [song.id, lyricsFollowPref])

  // Stable ref: the song OBJECT changes identity on queue mutations
  // (append/refill) — keying the fetch on it aborted and re-issued lyrics
  // requests for the SAME track over and over.
  const songRef = useRef(song)
  songRef.current = song

  useEffect(() => {
    let cancelled = false
    const ac = new AbortController()
    const songId = song.id

    const apply = (result: {
      lines: LyricLine[]
      synced: boolean
      source: string | null
      matchHint: string | null
      unavailable: boolean
    }) => {
      if (cancelled) return
      if (result.lines.length) {
        setLines(result.lines)
        setSynced(result.synced)
        setSource(result.source)
        setMatchHint(result.matchHint)
        setError(null)
      } else if (result.unavailable) {
        setLines([])
        setSynced(false)
        setSource(null)
        setMatchHint(null)
        setError(LYRICS_UNAVAILABLE_MSG)
      }
      setLoading(false)
    }

    const hit = getCachedLyrics(songId)
    if (hit) {
      apply(hit)
      return () => {
        cancelled = true
        ac.abort()
      }
    }

    setLoading(true)
    setError(null)
    setLines([])
    setSynced(false)
    setSource(null)
    setMatchHint(null)
    lastAutoScrollIndexRef.current = -1

    const start = () => {
      const s = songRef.current
      if (cancelled || !s || s.id !== songId) return
      void fetchLyricsBackground({
        server,
        song: s,
        fetchExternal: enrichmentEnabled
          ? (sg) => ensureLyrics(sg)
          : undefined,
        // 3 sources: server structured, server plain, external (LRCLIB).
        // Cirrus local library returns empty server lyrics — must reach external.
        maxAttempts: 3,
        timeoutMs: 10_000,
        signal: ac.signal,
      }).then(apply)
    }

    // Song starts first; lyrics kick in after a short head-start for audio.
    // (Was ~5s — felt like lyrics never loaded.)
    const player = usePlayerStore.getState()
    const delayMs =
      !player.isPlaying || player.currentTime >= 1.5
        ? 200
        : Math.max(400, (1.5 - player.currentTime) * 1000)
    const timer = window.setTimeout(start, delayMs)

    return () => {
      cancelled = true
      ac.abort()
      window.clearTimeout(timer)
    }
  }, [server, song.id, enrichmentEnabled, ensureLyrics])

  // Slight lag so we never highlight ahead of the ear on mobile clocks
  const activeIndex = useMemo(() => {
    if (!synced) return -1
    const t = Math.max(0, currentTime - 0.08)
    let idx = -1
    for (let i = 0; i < lines.length; i++) {
      const start = lines[i].start
      if (start != null && start <= t) idx = i
    }
    return idx
  }, [lines, currentTime, synced])

  const releaseFollow = useCallback(() => {
    if (programScrollRef.current) return
    // Sticky free-scroll until the user taps Follow again
    setFollowLyrics(false)
  }, [])

  // Auto-follow only when followLyrics is on — and only if line is off-screen
  useEffect(() => {
    if (!followLyrics) return
    if (activeIndex < 0 || !activeRef.current || !lyricsScrollRef.current) return
    if (activeIndex === lastAutoScrollIndexRef.current) return

    const parent = lyricsScrollRef.current
    const el = activeRef.current

    // Prefer getBoundingClientRect — offsetTop is wrong with nested flex on iOS
    const parentRect = parent.getBoundingClientRect()
    const elRect = el.getBoundingClientRect()
    const elMid =
      parent.scrollTop + (elRect.top - parentRect.top) + elRect.height / 2
    const viewMid = parent.scrollTop + parent.clientHeight / 2
    const viewTop = parent.scrollTop + parent.clientHeight * 0.28
    const viewBottom = parent.scrollTop + parent.clientHeight * 0.72

    // Already comfortably in view — don't fight the user / compositor
    if (elMid >= viewTop && elMid <= viewBottom) {
      lastAutoScrollIndexRef.current = activeIndex
      return
    }

    // Don't thrash if we're already very close
    if (Math.abs(elMid - viewMid) < 24) {
      lastAutoScrollIndexRef.current = activeIndex
      return
    }

    lastAutoScrollIndexRef.current = activeIndex
    const top = Math.max(0, elMid - parent.clientHeight / 2)

    programScrollRef.current = true
    // Always instant on iOS/WebKit — smooth scroll overshoots and "jumps ahead"
    parent.scrollTo({ top, behavior: 'auto' })
    // Hold the flag briefly so residual scroll events aren't treated as user input
    window.setTimeout(() => {
      programScrollRef.current = false
    }, 80)
  }, [activeIndex, followLyrics])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (coverExpanded) setCoverExpanded(false)
        else handleClose()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [handleClose, coverExpanded])

  const progress = duration > 0 ? (currentTime / duration) * 100 : 0
  const displayTitle = identity.title || song.title
  const displayArtist = identity.artist || song.artist || 'Unknown artist'
  const coverSource = cached?.cover?.source

  return (
    <div
      className={`now-playing ${closing ? 'now-playing--closing' : 'now-playing--open'}`}
      role="dialog"
      aria-modal="true"
      aria-label="Now playing"
    >
      <div className="np-backdrop" aria-hidden>
        <CoverArt
          song={song}
          id={song.coverArt || song.albumId}
          size={160}
          className="np-backdrop-img"
          alt=""
        />
        <div className="np-backdrop-veil" />
      </div>
      <div className="now-playing-panel">
        <header className="now-playing-header">
          <button
            type="button"
            className="now-playing-close"
            onClick={handleClose}
            title="Close"
            aria-label="Close now playing"
          >
            <IconChevronLeft size={22} />
            <span>Back</span>
          </button>
          <div className="now-playing-heading">Now playing</div>
          <div className="now-playing-header-actions">
            <button
              type="button"
              className={`icon-btn ${showLyrics ? 'active' : ''}`}
              onClick={() => setShowLyrics((v) => !v)}
              title="Lyrics"
              aria-label="Toggle lyrics"
            >
              <IconMic size={18} />
            </button>
            <button
              type="button"
              className="icon-btn desktop-np-expand"
              onClick={() => setCoverExpanded(true)}
              title="Enlarge cover"
            >
              <IconExpand size={18} />
            </button>
          </div>
        </header>

        <div
          className={`now-playing-body ${showLyrics ? 'with-lyrics' : ''} ${
            showLyrics ? 'lyrics-mode' : ''
          }`}
        >
          <div className="now-playing-art-col">
            <button
              type="button"
              className="now-playing-cover-btn"
              onClick={() => setCoverExpanded(true)}
              title="Enlarge cover"
            >
              <CoverArt
                song={song}
                id={song.coverArt || song.albumId}
                size={600}
                priority
                className="now-playing-cover"
                alt={song.album || displayTitle}
              />
            </button>
            <h2 className="now-playing-title">{displayTitle}</h2>
            <p className="now-playing-artist">{displayArtist}</p>
            {(identity.album || song.album) && (
              <p className="now-playing-album">{identity.album || song.album}</p>
            )}
            {coverSource && (
              <p className="enrichment-badge">
                Cover from {coverSource === 'itunes' ? 'Apple Music' : 'Deezer'}
              </p>
            )}

            <div className="now-playing-progress">
              <input
                type="range"
                min={0}
                max={duration || 0}
                step={0.1}
                value={currentTime}
                onChange={(e) => onSeek(Number(e.target.value))}
                style={{ '--progress': `${progress}%` } as CSSProperties}
              />
              <div className="now-playing-times">
                <span>{formatTime(currentTime)}</span>
                <span>{formatTime(duration)}</span>
              </div>
            </div>

            <div className="now-playing-controls">
              <button type="button" className="icon-btn" onClick={prev} aria-label="Previous">
                <IconSkipBack size={24} />
              </button>
              <button
                type="button"
                className="icon-btn play-btn now-playing-play"
                onClick={onTogglePlay}
                aria-label={isPlaying ? 'Pause' : 'Play'}
              >
                {isPlaying ? <IconPause size={28} /> : <IconPlay size={28} />}
              </button>
              <button type="button" className="icon-btn" onClick={next} aria-label="Next">
                <IconSkipForward size={24} />
              </button>
            </div>
          </div>

          {showLyrics && (
            <div className="now-playing-lyrics">
              <div className="lyrics-head">
                <h3>
                  <IconMic size={16} /> Lyrics
                  {source && <span className="lyrics-source">{source}</span>}
                </h3>
                {synced && lines.length > 0 && (
                  <button
                    type="button"
                    className={`lyrics-follow-chip ${followLyrics ? 'on' : ''}`}
                    onClick={() => {
                      setFollowLyrics((v) => !v)
                      lastAutoScrollIndexRef.current = -1
                    }}
                    title={
                      followLyrics
                        ? 'Following playback — tap to free scroll'
                        : 'Tap to follow the current line'
                    }
                  >
                    {followLyrics ? 'Following' : 'Follow'}
                  </button>
                )}
              </div>
              {matchHint && <p className="lyrics-match-hint">{matchHint}</p>}
              {loading && (
                <div className="loading lyrics-loading">
                  <span className="lyrics-loading-dot" />
                  Looking up lyrics…
                </div>
              )}
              {error && !loading && <div className="empty lyrics-empty">{error}</div>}
              {!loading && !error && lines.length === 0 && (
                <div className="empty lyrics-empty">No lyrics available</div>
              )}
              <div
                ref={lyricsScrollRef}
                className={`lyrics-scroll ${synced ? 'synced' : ''} ${
                  followLyrics ? 'is-following' : 'is-free'
                }`}
                onTouchStart={() => {
                  touchActiveRef.current = true
                  releaseFollow()
                }}
                onTouchEnd={() => {
                  touchActiveRef.current = false
                }}
                onWheel={() => releaseFollow()}
                onPointerDown={(e) => {
                  if (e.pointerType === 'touch' || e.pointerType === 'pen') {
                    releaseFollow()
                  }
                }}
                onScroll={() => {
                  // Ignore programmatic scrolls
                  if (programScrollRef.current) return
                  // User-driven scroll (trackpad / finger residual) → free mode
                  if (touchActiveRef.current) releaseFollow()
                }}
              >
                {lines.map((line, i) => (
                  <div
                    key={i}
                    ref={i === activeIndex ? activeRef : undefined}
                    className={`lyrics-line ${i === activeIndex ? 'active' : ''} ${
                      synced && i < activeIndex ? 'passed' : ''
                    }`}
                    onClick={() => {
                      if (line.start != null) {
                        // Seeking via lyric re-enables follow for a natural jump
                        setFollowLyrics(true)
                        lastAutoScrollIndexRef.current = -1
                        onSeek(line.start)
                      }
                    }}
                    role={line.start != null ? 'button' : undefined}
                  >
                    {line.text}
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      </div>

      {coverExpanded && (
        <div
          className="cover-lightbox"
          role="dialog"
          aria-label="Cover art"
          onClick={() => setCoverExpanded(false)}
        >
          <button
            type="button"
            className="icon-btn cover-lightbox-close"
            onClick={() => setCoverExpanded(false)}
            aria-label="Close"
          >
            <IconX size={22} />
          </button>
          <CoverArt
            song={song}
            id={song.coverArt || song.albumId}
            size={1000}
            priority
            className="cover-lightbox-img"
            alt={song.album || displayTitle}
            preferExternal={Boolean(cached?.cover)}
          />
          <div className="cover-lightbox-meta">
            <div>{displayTitle}</div>
            <div className="muted">{displayArtist}</div>
          </div>
        </div>
      )}
    </div>
  )
}
