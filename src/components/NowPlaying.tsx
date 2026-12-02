import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
} from 'react'
import { createPortal } from 'react-dom'
import type { Album, Song } from '../api/types'
import {
  coverArtUrl,
  getAlbum,
  getSimilarSongs2,
  getRandomSongs,
  setRating,
} from '../api/subsonic'
import { extractCoverPalette } from '../lib/cover-theme'
import { cachedCoverSrc, ensureCoverCached } from '../lib/cover-cache'
import { isNativeShell } from '../lib/api-base'
import { useConfigStore } from '../stores/config'
import { useEnrichmentStore } from '../stores/enrichment'
import { useHistoryStore } from '../stores/history'
import { useLikedStore } from '../stores/liked'
import { usePlayerStore } from '../stores/player'
import { usePrefsStore, type StreamQuality } from '../stores/prefs'
import {
  iosForcesTranscode,
  plannedPlaybackQuality,
  playbackQuality,
  useHeardPlayback,
} from '../lib/stream-playback'
import { musicOnLan, useLanRouteStore } from '../lib/lan-route'
import { useSleepStore, type SleepMinutes } from '../stores/sleep'
import { useToastStore } from '../stores/toast'
import { useTrackNotesStore } from '../stores/trackNotes'
import { resolveSearchIdentity } from '../lib/metadata'
import { isExplicit } from '../lib/explicit'
import { extractChapters, type LyricChapter } from '../lib/lyric-chapters'
import { getClockTime, usePlaybackTime } from '../lib/playback-clock'
import {
  fetchLyricsBackground,
  getCachedLyrics,
  LYRICS_UNAVAILABLE_MSG,
  updateCachedLyricsLines,
  type LyricLine,
} from '../lib/lyrics'
import { attachWordTimings } from '../lib/lyric-words'
import { scrollActiveLyricIntoView } from '../lib/lyrics-scroll'
import {
  applyTranslations,
  preferredLyricsLang,
  translateLyricTexts,
} from '../api/translate-lyrics'
import {
  playNext,
  addToQueue,
  toggleLike,
  goToAlbum,
  openArtistPage,
  startRadio,
} from '../lib/media-actions'
import { ArtistCredits } from './ArtistCredits'
import { CoverArt } from './CoverArt'
import { ExplicitBadge } from './ExplicitBadge'
import { PlaylistEditor } from './PlaylistEditor'
import { BottomSheet } from './BottomSheet'
import { OutputPicker } from './OutputPicker'
import { useOutputStore } from '../lib/renderer-output'
import { AudioVisualizer } from './AudioVisualizer'
import { SyncedLyricText } from './SyncedLyricText'
import { useIsMobile } from '../lib/use-media-query'
import { useLongPress } from '../lib/use-long-press'
import { openActionSheet } from '../stores/actionSheet'
import { formatTime, formatDuration } from '../lib/format'
import {
  IconX,
  IconPlay,
  IconPause,
  IconLyrics,
  IconTranslate,
  IconSkipBack,
  IconSkipForward,
  IconChevronLeft,
  IconHeart,
  IconShuffle,
  IconRepeat,
  IconQueue,
  IconPlus,
  IconPlusCircle,
  IconRadio,
  IconDisc,
  IconUsers,
  IconMore,
  IconList,
  IconMoon,
  IconMusic,
  IconVisualizer,
  IconVolume,
  IconVolumeMute,
  IconSpeaker,
  IconExpand,
} from './Icons'
import { QueueSyncToggle } from './QueueSyncToggle'
interface NowPlayingProps {
  song: Song
  isPlaying: boolean
  duration: number
  onClose: () => void
  onTogglePlay: () => void
  onSeek: (t: number) => void
  /** Pause the parent UI clock while dragging the seek bar */
  onSeekStart?: () => void
  onSeekEnd?: () => void
  /** Stage overlay is up (from expand or landscape) */
  stageOpen?: boolean
  onOpenStage?: () => void
}

/**
 * Everything below that subscribes to the playback clock is a leaf on
 * purpose. Position used to arrive as a `currentTime` prop on NowPlaying
 * itself, so a tick re-rendered this entire panel — every lyric line, the
 * up-next list, the album track list and all four More sections — several
 * times a second. That cost is what made the lyric highlight visibly trail
 * the audio, because the clock and the render competed for the same frames.
 */

/** Index of the lyric line that should be lit right now, or -1. */
function useActiveLyricIndex(lines: LyricLine[], synced: boolean, offset = 0): number {
  const time = usePlaybackTime()
  return useMemo(() => {
    if (!synced) return -1
    // Small lead-in + manual lyric offset
    const t = Math.max(0, time - 0.08 + offset)
    let idx = -1
    for (let i = 0; i < lines.length; i++) {
      const start = lines[i].start
      if (start == null) continue
      // Lines are time-ordered — stop at the first one still in the future
      if (start > t) break
      idx = i
    }
    return idx
  }, [lines, synced, time, offset])
}

/** One-line karaoke peek under the cover (Symfonium-style).
 * Always mounts a fixed-height slot so ratings don't jump when lyrics
 * appear, clear, or gain a translation. */
const LyricPeek = memo(function LyricPeek({
  lines,
  synced,
  offset = 0,
  showTranslation = true,
}: {
  lines: LyricLine[]
  synced: boolean
  offset?: number
  showTranslation?: boolean
}) {
  const activeIndex = useActiveLyricIndex(lines, synced, offset)
  const line = synced && activeIndex >= 0 ? lines[activeIndex] : null
  const text = line?.text?.trim() || ''
  const translation =
    showTranslation && text && line?.translation?.trim()
      ? line.translation.trim()
      : ''

  return (
    <p
      className={`np-lyric-peek ${text ? '' : 'is-empty'}`}
      aria-hidden={!text}
    >
      <span className="np-lyric-peek-note" aria-hidden>
        ♪
      </span>
      <span className="np-lyric-peek-stack">
        <span className="np-lyric-peek-main">
          {line && text ? (
            <SyncedLyricText
              line={line}
              active
              offset={offset}
              mode="peek"
            />
          ) : (
            '\u00a0'
          )}
        </span>
        <span className="np-lyric-peek-tr">{translation || '\u00a0'}</span>
      </span>
      <span className="np-lyric-peek-note" aria-hidden>
        ♪
      </span>
    </p>
  )
})


type NpTab = 'lyrics' | 'upnext' | 'album' | 'more'
type MobileSheet = null | 'upnext' | 'more'
type MoreSection = 'actions' | 'mood' | 'details' | 'playback' | 'sleep' | 'notes'

const SLEEP_OPTS: SleepMinutes[] = [0, 5, 15, 30, 45, 60, 90]

function qualityLabel(q: StreamQuality): string {
  if (q === 'raw') return 'Original / lossless preferred'
  if (q === 'high') return 'High · up to 320 kbps'
  return 'Medium · up to 160 kbps'
}

function formatBytes(n?: number): string {
  if (n == null || n <= 0) return '—'
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)} KB`
  return `${(n / (1024 * 1024)).toFixed(1)} MB`
}

function audioSpecLine(song: Song): string {
  const parts: string[] = []
  const res: string[] = []
  if (song.bitDepth) res.push(`${song.bitDepth}-bit`)
  if (song.samplingRate) res.push(`${Math.round(song.samplingRate / 100) / 10} kHz`)
  if (res.length) parts.push(res.join(' / '))
  if (song.channelCount) {
    parts.push(
      song.channelCount === 1
        ? 'Mono'
        : song.channelCount === 2
          ? 'Stereo'
          : `${song.channelCount}ch`,
    )
  }
  return parts.join(' · ')
}

const PAGER_GAP = 24

function pagerReducedMotion(): boolean {
  if (usePrefsStore.getState().reduceMotion) return true
  return window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false
}

type PagerDrag = {
  id: number
  x0: number
  y0: number
  dx: number
  axis: 'x' | null
  lastX: number
  lastT: number
  v: number
  width: number
}

type CoverPagerOpts = {
  hasPrev: boolean
  hasNext: boolean
  onPrev: () => void
  onNext: () => void
  landKey: string
  readLandKey: () => string
  onLockX: () => boolean
}

function useCoverPager(opts: CoverPagerOpts) {
  const optsRef = useRef(opts)
  useLayoutEffect(() => {
    optsRef.current = opts
  })
  const frameRef = useRef<HTMLDivElement>(null)
  const trackRef = useRef<HTMLDivElement>(null)
  const drag = useRef<PagerDrag | null>(null)
  const pendingLand = useRef(false)
  const timer = useRef<number | null>(null)
  const suppressClick = useRef(false)

  const clearTimer = useCallback(() => {
    if (timer.current != null) {
      window.clearTimeout(timer.current)
      timer.current = null
    }
  }, [])

  const land = useCallback(() => {
    clearTimer()
    pendingLand.current = false
    const track = trackRef.current
    if (track) {
      track.style.transition = 'none'
      track.style.transform = ''
    }
    frameRef.current?.classList.remove('is-paging')
  }, [clearTimer])

  useLayoutEffect(() => {
    if (pendingLand.current) land()
  }, [opts.landKey, land])

  useEffect(() => clearTimer, [clearTimer])

  const animateTo = (x: number, ms: number, ease: string, done: () => void) => {
    const track = trackRef.current
    if (!track) {
      done()
      return
    }
    let finished = false
    const run = () => {
      if (finished) return
      finished = true
      track.removeEventListener('transitionend', onEnd)
      clearTimer()
      done()
    }
    const onEnd = (e: TransitionEvent) => {
      if (e.target === track && e.propertyName === 'transform') run()
    }
    track.addEventListener('transitionend', onEnd)
    track.style.transition = `transform ${ms}ms ${ease}`
    track.style.transform = `translate3d(${x}px, 0, 0)`
    clearTimer()
    timer.current = window.setTimeout(run, ms + 60)
  }

  const commit = (dir: 'prev' | 'next') => {
    const o = optsRef.current
    const before = o.readLandKey()
    pendingLand.current = true
    if (dir === 'next') o.onNext()
    else o.onPrev()
    if (o.readLandKey() === before) {
      land()
      return
    }
    clearTimer()
    timer.current = window.setTimeout(land, 500)
  }

  const onPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    suppressClick.current = false
    if (timer.current != null || e.pointerType === 'mouse' || !e.isPrimary) return
    const frame = frameRef.current
    if (!frame) return
    drag.current = {
      id: e.pointerId,
      x0: e.clientX,
      y0: e.clientY,
      dx: 0,
      axis: null,
      lastX: e.clientX,
      lastT: e.timeStamp,
      v: 0,
      width: frame.offsetWidth,
    }
  }

  const onPointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    const d = drag.current
    if (!d || e.pointerId !== d.id) return
    const dx = e.clientX - d.x0
    const dy = e.clientY - d.y0
    if (!d.axis) {
      if (Math.abs(dx) < 8 && Math.abs(dy) < 8) return
      if (Math.abs(dx) <= Math.abs(dy) || !optsRef.current.onLockX()) {
        drag.current = null
        return
      }
      d.axis = 'x'
      const frame = frameRef.current
      try {
        frame?.setPointerCapture(e.pointerId)
      } catch {
        /* pointer already gone */
      }
      frame?.classList.add('is-paging')
    }
    const dt = e.timeStamp - d.lastT
    if (dt > 0) d.v = 0.7 * ((e.clientX - d.lastX) / dt) + 0.3 * d.v
    d.lastX = e.clientX
    d.lastT = e.timeStamp
    const { hasPrev, hasNext } = optsRef.current
    d.dx = (dx < 0 ? hasNext : hasPrev) ? dx : dx * 0.25
    const track = trackRef.current
    if (track) {
      track.style.transition = 'none'
      track.style.transform = `translate3d(${d.dx}px, 0, 0)`
    }
  }

  const onPointerEnd = (e: ReactPointerEvent<HTMLDivElement>) => {
    const d = drag.current
    if (!d || e.pointerId !== d.id) return
    drag.current = null
    if (d.axis !== 'x') return
    suppressClick.current = true
    window.setTimeout(() => {
      suppressClick.current = false
    }, 400)
    const { hasPrev, hasNext } = optsRef.current
    const v = e.timeStamp - d.lastT > 80 ? 0 : d.v
    const dir = d.dx < 0 ? 'next' : 'prev'
    const dist = Math.abs(d.dx)
    const flick = Math.abs(v) > 0.45 && Math.sign(v) === Math.sign(d.dx) && dist > 16
    const go =
      e.type !== 'pointercancel' &&
      (dir === 'next' ? hasNext : hasPrev) &&
      (dist > d.width * 0.25 || flick)
    const reduced = pagerReducedMotion()
    if (!go) {
      if (reduced) land()
      else animateTo(0, 320, 'cubic-bezier(0.32, 0.72, 0, 1)', land)
      return
    }
    if (reduced) {
      commit(dir)
      return
    }
    const target = (dir === 'next' ? -1 : 1) * (d.width + PAGER_GAP)
    const remaining = Math.abs(target - d.dx)
    const ms = Math.round(
      Math.min(320, Math.max(160, remaining / Math.max(Math.abs(v), 1.1))),
    )
    animateTo(target, ms, 'cubic-bezier(0.22, 0.61, 0.36, 1)', () => commit(dir))
  }

  const onClickCapture = (e: ReactMouseEvent) => {
    if (!suppressClick.current) return
    suppressClick.current = false
    e.preventDefault()
    e.stopPropagation()
  }

  return {
    frameRef,
    trackRef,
    handlers: {
      onPointerDown,
      onPointerMove,
      onPointerUp: onPointerEnd,
      onPointerCancel: onPointerEnd,
      onClickCapture,
    },
  }
}

function ordinal(n: number): string {
  const v = n % 100
  if (v >= 11 && v <= 13) return `${n}th`
  switch (n % 10) {
    case 1:
      return `${n}st`
    case 2:
      return `${n}nd`
    case 3:
      return `${n}rd`
    default:
      return `${n}th`
  }
}

function formatDate(iso?: string | number): string {
  if (iso == null || iso === '') return '—'
  try {
    const d = typeof iso === 'number' ? new Date(iso) : new Date(iso)
    if (Number.isNaN(d.getTime())) return '—'
    return d.toLocaleDateString(undefined, {
      year: 'numeric',
      month: 'short',
      day: 'numeric',
    })
  } catch {
    return '—'
  }
}

/** Scrolling lyric list with follow-the-song auto-scroll. */
const LyricsScroller = memo(function LyricsScroller({
  lines,
  synced,
  offset = 0,
  follow,
  showTranslation = true,
  onReleaseFollow,
  onSeekLine,
  onCopyLine,
}: {
  lines: LyricLine[]
  synced: boolean
  offset?: number
  follow: boolean
  showTranslation?: boolean
  onReleaseFollow: () => void
  onSeekLine: (line: LyricLine) => void
  onCopyLine: (line: LyricLine) => void
}) {
  const activeIndex = useActiveLyricIndex(lines, synced, offset)
  const activeRef = useRef<HTMLDivElement>(null)
  const scrollRef = useRef<HTMLDivElement>(null)
  const lastAutoScrollIndexRef = useRef(-1)
  const programScrollRef = useRef(false)
  const touchActiveRef = useRef(false)

  useEffect(() => {
    lastAutoScrollIndexRef.current = -1
  }, [lines])

  const release = useCallback(() => {
    if (programScrollRef.current) return
    onReleaseFollow()
  }, [onReleaseFollow])

  useEffect(() => {
    if (!follow) return
    if (activeIndex < 0 || !activeRef.current || !scrollRef.current) return
    if (activeIndex === lastAutoScrollIndexRef.current) return

    const parent = scrollRef.current
    const el = activeRef.current
    const parentRect = parent.getBoundingClientRect()
    const elRect = el.getBoundingClientRect()
    const elMid =
      parent.scrollTop + (elRect.top - parentRect.top) + elRect.height / 2
    const viewMid = parent.scrollTop + parent.clientHeight / 2
    const viewTop = parent.scrollTop + parent.clientHeight * 0.28
    const viewBottom = parent.scrollTop + parent.clientHeight * 0.72

    lastAutoScrollIndexRef.current = activeIndex
    if (elMid >= viewTop && elMid <= viewBottom) return
    if (Math.abs(elMid - viewMid) < 24) return

    const top = Math.max(0, elMid - parent.clientHeight / 2)
    programScrollRef.current = true
    parent.scrollTo({ top, behavior: 'auto' })
    window.setTimeout(() => {
      programScrollRef.current = false
    }, 80)
  }, [activeIndex, follow])

  return (
    <div
      ref={scrollRef}
      className={`lyrics-scroll ${synced ? 'synced' : ''} ${
        follow ? 'is-following' : 'is-free'
      }`}
      onTouchStart={() => {
        touchActiveRef.current = true
        release()
      }}
      onTouchEnd={() => {
        touchActiveRef.current = false
      }}
      onWheel={release}
      onScroll={() => {
        if (programScrollRef.current) return
        if (touchActiveRef.current) release()
      }}
    >
      {lines.map((line, i) => {
        const translation =
          showTranslation && line.translation?.trim()
            ? line.translation.trim()
            : null
        const isActive = i === activeIndex
        const isPassed = synced && i < activeIndex
        return (
          <div
            key={i}
            ref={isActive ? activeRef : undefined}
            className={`lyrics-line ${isActive ? 'active' : ''} ${
              isPassed ? 'passed' : ''
            } ${translation ? 'has-tr' : ''}`}
          >
            <button
              type="button"
              className="lyrics-line-main"
              onClick={() => onSeekLine(line)}
            >
              <span className="lyrics-line-text">
                {synced ? (
                  <SyncedLyricText
                    line={line}
                    active={isActive}
                    passed={isPassed}
                    offset={offset}
                    mode="list"
                  />
                ) : (
                  line.text
                )}
              </span>
              {translation ? (
                <span className="lyrics-line-tr">{translation}</span>
              ) : null}
            </button>
            <button
              type="button"
              className="lyrics-line-copy"
              title="Copy line"
              aria-label="Copy lyric line"
              onClick={() => onCopyLine(line)}
            >
              <IconPlus size={12} />
            </button>
          </div>
        )
      })}
    </div>
  )
})

/** Distraction-free lyric list used by the focus overlay. */
const FocusLyricsList = memo(function FocusLyricsList({
  lines,
  synced,
  offset = 0,
  follow,
  showTranslation = true,
  onReleaseFollow,
  onSeekLine,
}: {
  lines: LyricLine[]
  synced: boolean
  offset?: number
  follow: boolean
  showTranslation?: boolean
  onReleaseFollow: () => void
  onSeekLine: (line: LyricLine) => void
}) {
  const activeIndex = useActiveLyricIndex(lines, synced, offset)
  const activeRef = useRef<HTMLButtonElement>(null)
  const scrollRef = useRef<HTMLDivElement>(null)
  const lastIndexRef = useRef(-1)
  const programScrollRef = useRef(false)

  useEffect(() => {
    lastIndexRef.current = -1
  }, [lines])

  useEffect(() => {
    if (!follow || !synced) return
    if (activeIndex < 0 || activeIndex === lastIndexRef.current) return
    if (!activeRef.current || !scrollRef.current) return
    lastIndexRef.current = activeIndex
    const parent = scrollRef.current
    const el = activeRef.current
    programScrollRef.current = true
    scrollActiveLyricIntoView(parent, el)
    window.setTimeout(() => {
      programScrollRef.current = false
    }, 80)
  }, [activeIndex, follow, synced])

  return (
    <div
      ref={scrollRef}
      className={`np-lyrics-rail ${synced ? 'is-synced' : 'is-plain'} ${
        follow ? 'is-following' : 'is-free'
      }`}
      onTouchStart={() => {
        if (!programScrollRef.current) onReleaseFollow()
      }}
      onWheel={() => {
        if (!programScrollRef.current) onReleaseFollow()
      }}
    >
      <div className="np-lyrics-rail-pad" aria-hidden />
      {lines.map((line, i) => {
        const state =
          !synced || activeIndex < 0
            ? 'idle'
            : i === activeIndex
              ? 'active'
              : i < activeIndex
                ? 'passed'
                : 'upcoming'
        const dist = activeIndex >= 0 ? Math.abs(i - activeIndex) : 0
        const translation =
          showTranslation && line.translation?.trim()
            ? line.translation.trim()
            : null
        return (
          <button
            key={i}
            type="button"
            ref={i === activeIndex ? activeRef : undefined}
            className={`np-lyric ${state} ${translation ? 'has-tr' : ''}`}
            data-dist={Math.min(dist, 4)}
            onClick={() => onSeekLine(line)}
            disabled={!synced || line.start == null}
          >
            <span className="np-lyric-text">
              {synced ? (
                <SyncedLyricText
                  line={line}
                  active={state === 'active'}
                  passed={state === 'passed'}
                  offset={offset}
                  mode="focus"
                />
              ) : (
                line.text
              )}
            </span>
            {translation ? (
              <span className="np-lyric-tr">{translation}</span>
            ) : null}
          </button>
        )
      })}
      <div className="np-lyrics-rail-pad np-lyrics-rail-pad--end" aria-hidden />
    </div>
  )
})

/** Seek bar, chapter marks, A/B range and the ± skip buttons. */
const NpProgress = memo(function NpProgress({
  duration,
  fallbackDuration,
  chapters,
  abA,
  abB,
  abOn,
  onSeek,
  onSeekStart,
  onSeekEnd,
  remaining = false,
  hideSeekBtns = false,
}: {
  duration: number
  fallbackDuration: number
  chapters: LyricChapter[]
  abA: number | null
  abB: number | null
  abOn: boolean
  onSeek: (t: number) => void
  onSeekStart?: () => void
  onSeekEnd?: () => void
  /** Show -m:ss remaining on the right instead of total duration */
  remaining?: boolean
  hideSeekBtns?: boolean
}) {
  const time = usePlaybackTime()
  const [seekPreview, setSeekPreview] = useState<number | null>(null)

  const shownTime = seekPreview ?? time
  const seekMax =
    duration > 0 ? duration : Math.max(shownTime + 30, fallbackDuration, 1)
  const progress = seekMax > 0 ? (shownTime / seekMax) * 100 : 0
  const left = Math.max(0, seekMax - shownTime)

  // A/B loop — only jump when we actually cross B, and never while the user
  // has hold of the slider.
  useEffect(() => {
    if (!abOn || abA == null || abB == null || abB <= abA) return
    if (seekPreview != null) return
    if (time >= abB - 0.05 && time < abB + 0.5) onSeek(abA)
  }, [time, abOn, abA, abB, onSeek, seekPreview])

  const seekBy = (delta: number) => {
    const base = seekPreview ?? time
    const max = duration > 0 ? duration : base + Math.abs(delta)
    onSeekStart?.()
    onSeek(Math.max(0, Math.min(base + delta, max)))
    setSeekPreview(null)
    onSeekEnd?.()
  }

  const onSliderInput = (raw: number) => {
    onSeekStart?.()
    setSeekPreview(raw)
    onSeek(raw)
  }

  const onSliderCommit = () => {
    setSeekPreview(null)
    onSeekEnd?.()
  }

  return (
    <div className="now-playing-progress">
      {chapters.length > 0 && duration > 0 && (
        <div className="np-chapters" aria-hidden>
          {chapters.map((ch) => (
            <button
              key={`${ch.label}-${ch.start}`}
              type="button"
              className="np-chapter-mark"
              style={{ left: `${(ch.start / duration) * 100}%` }}
              title={`${ch.label} · ${formatTime(ch.start)}`}
              onClick={() => onSeek(ch.start)}
            >
              <span className="np-chapter-label">{ch.label}</span>
            </button>
          ))}
        </div>
      )}
      {abOn && abA != null && abB != null && seekMax > 0 && (
        <div
          className="np-ab-range"
          style={{
            left: `${(abA / seekMax) * 100}%`,
            width: `${((abB - abA) / seekMax) * 100}%`,
          }}
        />
      )}
      <input
        type="range"
        min={0}
        max={seekMax}
        step={0.1}
        value={Math.min(shownTime, seekMax)}
        onPointerDown={() => onSeekStart?.()}
        onPointerUp={onSliderCommit}
        onPointerCancel={onSliderCommit}
        onChange={(e) => onSliderInput(Number(e.target.value))}
        onInput={(e) =>
          onSliderInput(Number((e.target as HTMLInputElement).value))
        }
        style={{ '--progress': `${progress}%` } as CSSProperties}
        aria-label="Seek"
      />
      <div className="now-playing-times">
        <span>{formatTime(shownTime)}</span>
        <span>{remaining ? `-${formatTime(left)}` : formatTime(seekMax)}</span>
      </div>
      {!hideSeekBtns && (
        <div className="np-seek-btns desktop-only">
          {([-10, -30, 30, 10] as const).map((d) => (
            <button
              key={d}
              type="button"
              className="btn btn-ghost btn-sm touch-44"
              onClick={() => seekBy(d)}
              title={d < 0 ? `Back ${-d}s` : `Forward ${d}s`}
            >
              {d < 0 ? `−${-d}s` : `+${d}s`}
            </button>
          ))}
        </div>
      )}
    </div>
  )
})

export function NowPlaying({
  song,
  isPlaying,
  duration,
  onClose,
  onTogglePlay,
  onSeek,
  onSeekStart,
  onSeekEnd,
  stageOpen = false,
  onOpenStage,
}: NowPlayingProps) {
  const server = useConfigStore((s) => s.server)
  const next = usePlayerStore((s) => s.next)
  const prev = usePlayerStore((s) => s.prev)
  const queue = usePlayerStore((s) => s.queue)
  const queueIndex = usePlayerStore((s) => s.queueIndex)
  const playQueue = usePlayerStore((s) => s.playQueue)
  const removeFromQueue = usePlayerStore((s) => s.removeFromQueue)
  const moveInQueue = usePlayerStore((s) => s.moveInQueue)
  const shuffle = usePlayerStore((s) => s.shuffle)
  const repeat = usePlayerStore((s) => s.repeat)
  const toggleShuffle = usePlayerStore((s) => s.toggleShuffle)
  const cycleRepeat = usePlayerStore((s) => s.cycleRepeat)
  const volume = usePlayerStore((s) => s.volume)
  const muted = usePlayerStore((s) => s.muted)
  const setVolume = usePlayerStore((s) => s.setVolume)
  const toggleMute = usePlayerStore((s) => s.toggleMute)
  const setQueueOpen = usePlayerStore((s) => s.setQueueOpen)
  const queueSource = usePlayerStore((s) => s.queueSource)
  const queueSourceLabel = usePlayerStore((s) => s.queueSourceLabel)
  const autoplay = usePlayerStore((s) => s.autoplay)

  const ensureLyrics = useEnrichmentStore((s) => s.ensureLyrics)
  const enrichmentEnabled = useEnrichmentStore((s) => s.enabled)
  const cached = useEnrichmentStore((s) => s.cache[song.id])
  const lyricsFollowPref = usePrefsStore((s) => s.lyricsFollow)
  const lyricsShowTranslation = usePrefsStore((s) => s.lyricsShowTranslation) ?? true
  const setLyricsShowTranslation = usePrefsStore((s) => s.setLyricsShowTranslation)
  const streamQuality = usePrefsStore((s) => s.streamQuality)
  const setStreamQuality = usePrefsStore((s) => s.setStreamQuality)
  const losslessOnLan = usePrefsStore((s) => s.losslessOnLan)
  const setLosslessOnLan = usePrefsStore((s) => s.setLosslessOnLan)
  // Re-render when the LAN route flips so the badge follows
  useLanRouteStore((s) => s.host + s.musicLanUrl)
  const musicLan = musicOnLan(useConfigStore.getState().server)
  const softCrossfade = usePrefsStore((s) => s.softCrossfade)
  const setSoftCrossfade = usePrefsStore((s) => s.setSoftCrossfade)
  const lyricOffset = usePrefsStore((s) => s.lyricOffset)
  const setLyricOffset = usePrefsStore((s) => s.setLyricOffset)
  const visualizerMode = usePrefsStore((s) => s.visualizerMode)
  const setVisualizerMode = usePrefsStore((s) => s.setVisualizerMode)

  const likedIds = useLikedStore((s) => s.ids)
  const isLiked = useLikedStore((s) => s.isLiked)
  const toast = useToastStore((s) => s.show)
  const historyEntries = useHistoryStore((s) => s.entries)
  const note = useTrackNotesStore((s) => s.notes[song.id] ?? '')
  const setNote = useTrackNotesStore((s) => s.set)
  const sleepMinutes = useSleepStore((s) => s.minutes)
  const setSleep = useSleepStore((s) => s.setSleep)
  const clearSleep = useSleepStore((s) => s.clear)
  const setPlaying = usePlayerStore((s) => s.setPlaying)
  const patchSongInQueue = usePlayerStore((s) => s.patchSongInQueue)

  const [ratingBusy, setRatingBusy] = useState(false)
  const userRating = typeof song.userRating === 'number' ? song.userRating : 0

  const rateSong = useCallback(
    async (value: number) => {
      if (!server || ratingBusy) return
      // Tap the current rating again to clear
      const next = value === userRating ? 0 : value
      setRatingBusy(true)
      patchSongInQueue(song.id, { userRating: next })
      try {
        await setRating(server, song.id, next)
        toast(next === 0 ? 'Rating cleared' : `Rated ${next}★`)
      } catch {
        patchSongInQueue(song.id, { userRating })
        toast('Could not save rating')
      } finally {
        setRatingBusy(false)
      }
    },
    [server, ratingBusy, userRating, patchSongInQueue, song.id, toast],
  )

  const toggleQualityTip = useCallback(() => {
    setQualityTip((open) => {
      const next = !open
      if (qualityTipTimer.current != null) {
        window.clearTimeout(qualityTipTimer.current)
        qualityTipTimer.current = null
      }
      if (next) {
        qualityTipTimer.current = window.setTimeout(() => {
          setQualityTip(false)
          qualityTipTimer.current = null
        }, 2800)
      }
      return next
    })
  }, [])

  useEffect(() => {
    setQualityTip(false)
    if (qualityTipTimer.current != null) {
      window.clearTimeout(qualityTipTimer.current)
      qualityTipTimer.current = null
    }
  }, [song.id])

  useEffect(() => {
    return () => {
      if (qualityTipTimer.current != null) {
        window.clearTimeout(qualityTipTimer.current)
      }
    }
  }, [])

  const [lines, setLines] = useState<LyricLine[]>([])
  const [synced, setSynced] = useState(false)
  const [loading, setLoading] = useState(false)
  const [translating, setTranslating] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [source, setSource] = useState<string | null>(null)
  const [matchHint, setMatchHint] = useState<string | null>(null)
  const [tab, setTab] = useState<NpTab>('lyrics')
  const [coverExpanded, setCoverExpanded] = useState(false)
  /** Native-safe cover URL for the blurred stage backdrop (not CoverArt). */
  const [backdropSrc, setBackdropSrc] = useState<string | null>(null)
  /** Grayscale covers skip chromatic tinting of the blur. */
  const [backdropNeutral, setBackdropNeutral] = useState(false)
  const [closing, setClosing] = useState(false)
  const [followLyrics, setFollowLyrics] = useState(lyricsFollowPref === 'auto')
  const [lyricsFocus, setLyricsFocus] = useState(false)
  const [albumDetail, setAlbumDetail] = useState<Album | null>(null)
  const [albumLoading, setAlbumLoading] = useState(false)
  const [addPlaylist, setAddPlaylist] = useState(false)
  const [noteDraft, setNoteDraft] = useState(note)
  const [abA, setAbA] = useState<number | null>(null)
  const [abB, setAbB] = useState<number | null>(null)
  const [abOn, setAbOn] = useState(false)
  const [playbackRate, setPlaybackRate] = useState(1)
  const [disco, setDisco] = useState(false)
  const [qualityTip, setQualityTip] = useState(false)
  const qualityTipTimer = useRef<number | null>(null)
  const [mobileSheet, setMobileSheet] = useState<MobileSheet>(null)
  const [sheetFull, setSheetFull] = useState(false)
  const [outputOpen, setOutputOpen] = useState(false)
  const castTarget = useOutputStore((s) => s.renderer)
  const [moreOpen, setMoreOpen] = useState<Record<MoreSection, boolean>>({
    actions: true,
    mood: false,
    details: false,
    playback: false,
    sleep: false,
    notes: false,
  })
  const isMobile = useIsMobile()
  const dragFrom = useRef<number | null>(null)
  const lastTapRef = useRef(0)
  const touchStartX = useRef<number | null>(null)
  const songPress = useLongPress<Song>((s) => openActionSheet({ kind: 'song', song: s }))
  const swipeId = useRef<string | null>(null)

  const toggleMore = (id: MoreSection) =>
    setMoreOpen((s) => ({ ...s, [id]: !s[id] }))

  const identity = useMemo(() => resolveSearchIdentity(song), [song])
  // Libraries scanned by an older server carry no explicitStatus tag, so the
  // local heuristic can only catch what is spelled out in the title or path.
  // When enrichment has already matched this track to a catalogue entry, use
  // that entry's rating as well.
  const explicit = isExplicit(song) || cached?.cover?.explicit === true
  const liked =
    Boolean(likedIds[song.id]) || isLiked(song.id) || Boolean(song.starred)

  const chapters = useMemo(
    () => (synced ? extractChapters(lines) : []),
    [lines, synced],
  )

  const upNext = useMemo(
    () =>
      queue
        .slice(queueIndex + 1)
        .map((s, i) => ({ song: s, index: queueIndex + 1 + i }))
        .slice(0, 24),
    [queue, queueIndex],
  )

  const listeningStats = useMemo(() => {
    const plays = historyEntries.filter((e) => e.song.id === song.id)
    const first = plays.length
      ? Math.min(...plays.map((e) => e.playedAt))
      : undefined
    // Count plays for this artist in history
    const artistPlays = historyEntries.filter(
      (e) =>
        e.song.artistId === song.artistId ||
        (song.artist && e.song.artist === song.artist),
    ).length
    // Month buckets for this song
    const months = new Map<string, number>()
    for (const p of plays) {
      const d = new Date(p.playedAt)
      const key = `${d.getFullYear()}-${d.getMonth()}`
      months.set(key, (months.get(key) ?? 0) + 1)
    }
    let topMonth: string | null = null
    let topCount = 0
    for (const [k, c] of months) {
      if (c > topCount) {
        topCount = c
        const [y, m] = k.split('-').map(Number)
        topMonth = new Date(y, m, 1).toLocaleString(undefined, {
          month: 'long',
          year: 'numeric',
        })
      }
    }
    // Rank among artist tracks by history frequency
    const byTrack = new Map<string, number>()
    for (const e of historyEntries) {
      if (
        e.song.artistId !== song.artistId &&
        e.song.artist !== song.artist
      ) {
        continue
      }
      byTrack.set(e.song.id, (byTrack.get(e.song.id) ?? 0) + 1)
    }
    const ranked = [...byTrack.entries()].sort((a, b) => b[1] - a[1])
    const rank = ranked.findIndex(([id]) => id === song.id) + 1

    return {
      localPlays: plays.length,
      firstPlayed: first,
      topMonth,
      artistRank: rank > 0 ? rank : null,
      artistPlayTotal: artistPlays,
      serverPlayCount: song.playCount,
    }
  }, [historyEntries, song])

  const handleClose = useCallback(() => {
    if (closing) return
    setClosing(true)
    window.setTimeout(() => onClose(), 380)
  }, [closing, onClose])

  const rootRef = useRef<HTMLDivElement>(null)
  const panelRef = useRef<HTMLDivElement>(null)
  const dismissDrag = useRef<{
    startY: number
    startX: number
    y: number
    active: boolean
    pulling: boolean
    mode: 'np' | 'lyrics'
    lastY: number
    lastT: number
    velocity: number
  } | null>(null)
  const [pulling, setPulling] = useState(false)
  const [sheetSettled, setSheetSettled] = useState(false)
  const lyricsFocusRef = useRef(lyricsFocus)
  const closingRef = useRef(closing)
  const coverExpandedRef = useRef(coverExpanded)
  const stageOpenRef = useRef(stageOpen)
  lyricsFocusRef.current = lyricsFocus
  closingRef.current = closing
  coverExpandedRef.current = coverExpanded
  stageOpenRef.current = stageOpen

  const pagerSlides = useMemo(() => {
    const current = { key: song.id, song, role: 'current' as const }
    if (queue[queueIndex]?.id !== song.id) return [current]
    const last = queue.length - 1
    const nextIdx =
      repeat === 'one' && !autoplay
        ? queueIndex
        : queueIndex < last
          ? queueIndex + 1
          : repeat === 'all' && !autoplay
            ? 0
            : -1
    const prevIdx = queueIndex > 0 ? queueIndex - 1 : last
    const used = new Set([song.id])
    const keyFor = (s: Song, tag: string) => {
      const key = used.has(s.id) ? `${s.id}:${tag}` : s.id
      used.add(key)
      return key
    }
    const nextSong = nextIdx >= 0 ? queue[nextIdx] : undefined
    const prevSong = queue[prevIdx]
    const next = nextSong
      ? { key: keyFor(nextSong, 'n'), song: nextSong, role: 'next' as const }
      : null
    const prevSlide = prevSong
      ? { key: keyFor(prevSong, 'p'), song: prevSong, role: 'prev' as const }
      : null
    return [prevSlide, current, next].filter((s) => s != null)
  }, [song, queue, queueIndex, repeat, autoplay])

  const pager = useCoverPager({
    hasPrev: pagerSlides.some((s) => s.role === 'prev'),
    hasNext: pagerSlides.some((s) => s.role === 'next'),
    onNext: next,
    onPrev: () => {
      const player = usePlayerStore.getState()
      if (player.currentTime > 3) player.seek(0)
      prev()
    },
    landKey: `${queueIndex}:${song.id}`,
    readLandKey: () => {
      const s = usePlayerStore.getState()
      return `${s.queueIndex}:${s.queue[s.queueIndex]?.id ?? ''}`
    },
    onLockX: () => {
      const d = dismissDrag.current
      if (d?.pulling) return false
      if (d) d.active = false
      return true
    },
  })

  // Drop enter animation so transform is free for drag
  useEffect(() => {
    const t = window.setTimeout(() => setSheetSettled(true), 340)
    return () => window.clearTimeout(t)
  }, [])

  // Swipe-down dismiss — native listeners on the root (works over cover button)
  useEffect(() => {
    const root = rootRef.current
    const panel = panelRef.current
    if (!root || !panel) return

    const blocked = (target: EventTarget | null) => {
      const el = target as HTMLElement | null
      if (!el?.closest) return true
      return Boolean(
        el.closest(
          '.np-stage-dock, .np-lyrics-dock, .np-lyrics-rail, input, .np-glass-btn, .np-ctl, .np-lyrics-tab, .np-lyrics-thumb-btn',
        ),
      )
    }

    const onStart = (e: TouchEvent) => {
      if (closingRef.current || coverExpandedRef.current || stageOpenRef.current)
        return
      if (e.touches.length !== 1) return
      const t = e.touches[0]
      if (!t) return

      const inLyrics = lyricsFocusRef.current
      const top = panel.getBoundingClientRect().top
      const yFromTop = t.clientY - top
      const onGrab = Boolean((e.target as HTMLElement)?.closest?.('.np-stage-grab, .np-lyrics-top'))

      // Lyrics: only from header. Cover: grab, or upper half (incl. cover art button).
      if (inLyrics) {
        if (!onGrab) return
      } else if (!onGrab) {
        if (blocked(e.target)) return
        if (yFromTop > window.innerHeight * 0.55) return
      }

      dismissDrag.current = {
        startY: t.clientY,
        startX: t.clientX,
        y: 0,
        active: true,
        pulling: false,
        mode: inLyrics ? 'lyrics' : 'np',
        lastY: t.clientY,
        lastT: performance.now(),
        velocity: 0,
      }
    }

    const onMove = (e: TouchEvent) => {
      const d = dismissDrag.current
      if (!d?.active) return
      const t = e.touches[0]
      if (!t) return

      const dy = t.clientY - d.startY
      const dx = Math.abs(t.clientX - d.startX)
      const now = performance.now()
      const dt = Math.max(1, now - d.lastT)
      d.velocity = ((t.clientY - d.lastY) / dt) * 1000
      d.lastY = t.clientY
      d.lastT = now

      if (!d.pulling) {
        if (dy < 12) return
        if (dx > dy * 0.9) {
          d.active = false
          return
        }
        d.pulling = true
        // Kill CSS enter animation so inline transform wins
        panel.style.animation = 'none'
        root.classList.add('now-playing--pulling')
        setPulling(true)
      }

      const y = Math.max(0, dy)
      d.y = y
      panel.style.transition = 'none'
      panel.style.transform = `translate3d(0, ${y}px, 0)`
      const fade = Math.max(0.2, 1 - y / 400)
      root.style.setProperty('--np-drag-fade', String(fade))
      e.preventDefault()
    }

    const onEnd = () => {
      const d = dismissDrag.current
      dismissDrag.current = null
      if (!d?.pulling) {
        root.classList.remove('now-playing--pulling')
        setPulling(false)
        return
      }

      const fling = d.velocity > 900
      const far = d.y > 100
      const shouldClose = fling || far

      if (d.mode === 'lyrics' && shouldClose) {
        panel.style.transition = ''
        panel.style.transform = ''
        root.style.removeProperty('--np-drag-fade')
        root.classList.remove('now-playing--pulling')
        setPulling(false)
        setLyricsFocus(false)
        return
      }

      if (shouldClose) {
        panel.style.transition = 'transform 0.24s cubic-bezier(0.3, 0, 1, 1)'
        panel.style.transform = 'translate3d(0, 110%, 0)'
        root.style.setProperty('--np-drag-fade', '0')
        root.classList.remove('now-playing--pulling')
        setPulling(false)
        if (!closingRef.current) {
          setClosing(true)
          window.setTimeout(() => onClose(), 380)
        }
        return
      }

      panel.style.transition = 'transform 0.28s cubic-bezier(0.32, 0.72, 0, 1)'
      panel.style.transform = 'translate3d(0, 0, 0)'
      root.style.setProperty('--np-drag-fade', '1')
      root.classList.remove('now-playing--pulling')
      window.setTimeout(() => {
        root.style.removeProperty('--np-drag-fade')
        if (!closingRef.current) panel.style.transform = ''
      }, 280)
      setPulling(false)
    }

    root.addEventListener('touchstart', onStart, { passive: true, capture: true })
    root.addEventListener('touchmove', onMove, { passive: false, capture: true })
    root.addEventListener('touchend', onEnd, { capture: true })
    root.addEventListener('touchcancel', onEnd, { capture: true })
    return () => {
      root.removeEventListener('touchstart', onStart, true)
      root.removeEventListener('touchmove', onMove, true)
      root.removeEventListener('touchend', onEnd, true)
      root.removeEventListener('touchcancel', onEnd, true)
    }
  }, [onClose])

  useEffect(() => {
    const prevOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    return () => {
      document.body.style.overflow = prevOverflow
    }
  }, [])

  useEffect(() => {
    setFollowLyrics(lyricsFollowPref === 'auto')
    setAbA(null)
    setAbB(null)
    setAbOn(false)
    setNoteDraft(useTrackNotesStore.getState().get(song.id))
    setTranslating(false)
  }, [song.id, lyricsFollowPref])

  const linesRef = useRef(lines)
  linesRef.current = lines
  const translateGenRef = useRef(0)

  const runTranslate = useCallback(
    async (opts?: { force?: boolean }) => {
      const current = linesRef.current
      if (!current.length) return
      const gen = ++translateGenRef.current
      let target = preferredLyricsLang()
      setTranslating(true)
      try {
        let result = await translateLyricTexts(
          song.id,
          current.map((l) => l.text),
          target,
          { force: opts?.force },
        )
        // Device language matches the song (e.g. Spanish phone + Spanish
        // lyrics) — fall back to English so under-lines still appear.
        if (
          result.provider === 'passthrough' &&
          target !== 'en' &&
          gen === translateGenRef.current
        ) {
          target = 'en'
          result = await translateLyricTexts(
            song.id,
            current.map((l) => l.text),
            'en',
            { force: true },
          )
        }
        if (gen !== translateGenRef.current) return
        // Already in the target language — stay quiet, nothing to show.
        if (result.provider === 'passthrough') return
        const filled = result.translations.filter((t) => t.trim()).length
        if (!filled) return
        setLines((prev) => {
          const next = applyTranslations(prev, result.translations, {
            overwrite: opts?.force,
          })
          updateCachedLyricsLines(song.id, next)
          return next
        })
      } catch {
        /* silent — glyph stops spinning; user can tap again */
      } finally {
        if (gen === translateGenRef.current) setTranslating(false)
      }
    },
    [song.id],
  )

  // Auto-translate once lyrics land when the pref is on.
  useEffect(() => {
    if (!lyricsShowTranslation) return
    if (loading || !lines.length) return
    const needsWork = lines.some(
      (l) => Boolean(l.text.trim()) && !l.translation?.trim(),
    )
    if (!needsWork) return
    void runTranslate()
    // Only re-run when the track / lyric set identity changes — not on every
    // lines reference update after we attach translations.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [song.id, lyricsShowTranslation, loading, lines.length, synced, runTranslate])

  const toggleTranslate = useCallback(() => {
    const next = !lyricsShowTranslation
    setLyricsShowTranslation(next)
    if (next) void runTranslate({ force: true })
  }, [lyricsShowTranslation, setLyricsShowTranslation, runTranslate])

  // Prefetch album for Album tab + artistId fallback (many songs omit artistId).
  // Heal stale albumId via path-stable getSong after local retag/rescans.
  useEffect(() => {
    if (!server) {
      setAlbumDetail(null)
      setAlbumLoading(false)
      return
    }
    let cancelled = false
    setAlbumLoading(true)
    void (async () => {
      try {
        let albumId = song.albumId
        if (albumId) {
          const a = await getAlbum(server, albumId).catch(() => null)
          if (cancelled) return
          if (a) {
            setAlbumDetail(a)
            return
          }
        }
        const { getSong } = await import('../api/subsonic')
        const fresh = await getSong(server, song.id).catch(() => null)
        if (cancelled) return
        if (fresh?.albumId && fresh.albumId !== albumId) {
          usePlayerStore.getState().patchSongInQueue(song.id, {
            albumId: fresh.albumId,
            artistId: fresh.artistId ?? song.artistId,
            album: fresh.album ?? song.album,
            artist: fresh.artist ?? song.artist,
            coverArt: fresh.coverArt ?? song.coverArt,
          })
          albumId = fresh.albumId
          const a = await getAlbum(server, albumId).catch(() => null)
          if (!cancelled) setAlbumDetail(a ?? null)
          return
        }
        if (!cancelled) setAlbumDetail(null)
      } finally {
        if (!cancelled) setAlbumLoading(false)
      }
    })()
    return () => {
      cancelled = true
    }
  }, [server, song.id, song.albumId, song.artistId, song.album, song.artist, song.coverArt])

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
        const lines = result.synced
          ? attachWordTimings(result.lines)
          : result.lines
        setLines(lines)
        setSynced(result.synced)
        setSource(result.source)
        setMatchHint(result.matchHint)
        setError(null)
        if (result.synced) updateCachedLyricsLines(songId, lines)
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

    // A provider that timed out / errored isn't cached — ask again a few times
    // so a blip doesn't leave the song on plain lyrics
    let retries = 0
    let retryTimer = 0
    const start = () => {
      const s = songRef.current
      if (cancelled || !s || s.id !== songId) return
      void fetchLyricsBackground({
        server,
        song: s,
        fetchExternal: enrichmentEnabled
          ? (sg, sources) => ensureLyrics(sg, sources)
          : undefined,
        timeoutMs: 15_000,
        signal: ac.signal,
      }).then((result) => {
        apply(result)
        if (!cancelled && result.timedOut && !result.synced && retries < 3) {
          retries += 1
          retryTimer = window.setTimeout(start, 15_000)
        }
      })
    }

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
      window.clearTimeout(retryTimer)
    }
  }, [server, song.id, enrichmentEnabled, ensureLyrics])

  const releaseFollow = useCallback(() => setFollowLyrics(false), [])

  const seekToLine = useCallback(
    (line: LyricLine) => {
      if (line.start == null) return
      setFollowLyrics(true)
      onSeek(line.start)
    },
    [onSeek],
  )

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (stageOpen) return
        if (lyricsFocus) setLyricsFocus(false)
        else if (coverExpanded) setCoverExpanded(false)
        else handleClose()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [handleClose, coverExpanded, lyricsFocus, stageOpen])

  const displayTitle = identity.title || song.title
  const displayArtist = identity.artist || song.artist || 'Unknown artist'
  const coverSource = cached?.cover?.source
  const canOpenArtist = Boolean(
    song.artistId ||
      albumDetail?.artistId ||
      song.albumId ||
      (song.artist || identity.artist)?.trim(),
  )

  const openArtist = useCallback(() => {
    void openArtistPage(server, song, albumDetail?.artistId).then((ok) => {
      if (ok) handleClose()
    })
  }, [server, song, albumDetail?.artistId, handleClose])

  const copyLine = (line: LyricLine) => {
    const stamp =
      line.start != null ? `[${formatTime(line.start)}] ` : ''
    const body = line.translation?.trim()
      ? `${line.text}\n${line.translation.trim()}`
      : line.text
    const text = `${stamp}${body}\n— ${displayTitle} · ${displayArtist}`
    void navigator.clipboard?.writeText(text).then(
      () => toast('Lyric copied'),
      () => toast('Could not copy'),
    )
  }

  const moodRadio = async (mode: 'more' | 'less' | 'vibe' | 'surprise') => {
    if (!server) return
    toast(
      mode === 'more'
        ? 'More like this…'
        : mode === 'less'
          ? 'Steering away…'
          : mode === 'vibe'
            ? 'Keeping the vibe…'
            : 'Surprise after this…',
    )
    let pool =
      mode === 'surprise'
        ? await getRandomSongs(server, 40).catch(() => [] as Song[])
        : await getSimilarSongs2(server, song.id, 40).catch(() => [] as Song[])
    if (!pool.length) {
      pool = await getRandomSongs(server, 40).catch(() => [] as Song[])
    }
    if (mode === 'less' && pool.length > 4) {
      // Drop closest half by putting random first
      pool = [...pool].reverse()
    }
    const rest = pool.filter((s) => s.id !== song.id)
    if (!rest.length) {
      toast('No similar tracks found')
      return
    }
    if (mode === 'surprise') {
      usePlayerStore.getState().playNext(rest.slice(0, 1))
      toast('Surprise queued next')
      return
    }
    // Replace only the upcoming tail — do NOT restart the current track
    usePlayerStore.getState().replaceUpcoming(rest, {
      autoplay: true,
      source: 'radio',
      sourceLabel:
        mode === 'vibe'
          ? `Vibe · ${displayArtist}`
          : mode === 'more'
            ? `More like · ${displayTitle}`
            : `Less like · ${displayTitle}`,
    })
    toast(
      mode === 'vibe'
        ? 'Queue reshaped to this vibe'
        : mode === 'more'
          ? 'Queue filled with similar tracks'
          : 'Queue steered away',
    )
    setTab('upnext')
  }

  // Playback rate on the real <audio> element
  useEffect(() => {
    const el = document.querySelector('audio')
    if (el) el.playbackRate = playbackRate
    return () => {
      if (el) el.playbackRate = 1
    }
  }, [playbackRate, song.id])

  const sourceBadge = (() => {
    if (autoplay || queueSource === 'autoplay') return 'Radio · unlimited'
    if (queueSource === 'radio')
      return queueSourceLabel ? `Radio · ${queueSourceLabel}` : 'Radio'
    if (queueSource === 'album')
      return queueSourceLabel ? `Album · ${queueSourceLabel}` : 'Album'
    if (queueSource === 'playlist')
      return queueSourceLabel ? `Playlist · ${queueSourceLabel}` : 'Playlist'
    if (queueSource === 'search') return 'Search'
    if (queueSource === 'likes') return 'Liked songs'
    return queueSourceLabel || 'Queue'
  })()

  const heard = useHeardPlayback()
  const streamCtx = {
    onLan: musicLan,
    losslessOnLan,
    songId: song.id,
    heard,
  }
  const localStream = playbackQuality(song, streamQuality, streamCtx)
  const plannedStream = plannedPlaybackQuality(song, streamQuality, {
    onLan: musicLan,
    losslessOnLan,
    songId: song.id,
  })
  // The receiver pulls the original file itself
  const stream = castTarget
    ? {
        ...localStream,
        label: `${castTarget.name} · ${localStream.sourceLabel}`,
        transcoded: false,
      }
    : localStream
  const formatBadge = stream.label
  const iosRemapsOriginal = iosForcesTranscode(streamQuality, {
    onLan: musicLan,
    losslessOnLan,
  })
  const nextDiffers =
    plannedStream.label !== localStream.label ||
    plannedStream.transcoded !== localStream.transcoded
  const audioSpec = audioSpecLine(song)

  const coverId = song.coverArt || song.albumId || null

  // Cover-derived matte wash + accent; same URL drives the blurred backdrop img.
  // (CoverArt in the backdrop stayed on a placeholder on iOS — flat wash only.)
  useEffect(() => {
    if (!server || !coverId) {
      setBackdropSrc(null)
      setBackdropNeutral(false)
      return
    }
    let cancelled = false
    setBackdropSrc(null)
    setBackdropNeutral(false)
    void (async () => {
      let url = cachedCoverSrc(coverId, 200)
      if (!url && isNativeShell()) {
        url = await ensureCoverCached(server, coverId, 200)
      }
      if (!url && !isNativeShell()) {
        url = coverArtUrl(server, coverId, 200)
      }
      if (!url || cancelled) return
      setBackdropSrc(url)
      const palette = await extractCoverPalette(url)
      if (cancelled || !palette) return
      const root = document.querySelector('.now-playing') as HTMLElement | null
      if (!root) return
      // Mid matte wash (not near-black palette.bg) so the stage has colour
      root.style.setProperty('--np-wash', palette.wash)
      root.style.setProperty('--np-wash-soft', palette.glow)
      root.style.setProperty('--np-accent', palette.accent)
      setBackdropNeutral(Boolean(palette.neutral))
    })()
    return () => {
      cancelled = true
    }
  }, [server, coverId])

  const openLyrics = () => {
    if (isMobile) setLyricsFocus(true)
    else {
      setTab('lyrics')
      setLyricsFocus(true)
    }
  }

  const openMore = () => {
    if (isMobile) {
      setMobileSheet('more')
      setSheetFull(false)
    } else {
      setTab('more')
    }
  }

  const openQueue = () => {
    if (isMobile) {
      setMobileSheet('upnext')
      setSheetFull(false)
    } else {
      setQueueOpen(true)
    }
  }

  const cycleViz = () => {
    const modes: ('none' | 'bars' | 'wave' | 'aura')[] = [
      'bars',
      'wave',
      'aura',
      'none',
    ]
    const nextMode = modes[(modes.indexOf(visualizerMode) + 1) % modes.length]
    setVisualizerMode(nextMode)
  }

  const stageHeader = lyricsFocus ? (
    <header className="np-lyrics-top np-stage-top">
      <button
        type="button"
        className="np-lyrics-thumb-btn"
        onClick={() => setLyricsFocus(false)}
        aria-label="Back to cover"
        title="Back"
      >
        <CoverArt
          song={song}
          id={song.coverArt || song.albumId}
          size={96}
          priority
          className="np-lyrics-thumb"
          alt=""
        />
      </button>
      <div className="np-lyrics-meta">
        <div className="np-lyrics-song">
          {displayTitle}
          {explicit && <ExplicitBadge className="explicit-badge--sm" />}
        </div>
        <div className="np-lyrics-artist">{displayArtist}</div>
      </div>
      {lines.length > 0 && (
        <button
          type="button"
          className={`np-glass-btn touch-44 np-translate-btn ${
            lyricsShowTranslation ? 'on' : ''
          } ${translating ? 'is-loading' : ''}`}
          title={
            lyricsShowTranslation ? 'Hide translation' : 'Show translation'
          }
          aria-label={
            lyricsShowTranslation ? 'Hide translation' : 'Show translation'
          }
          aria-pressed={lyricsShowTranslation}
          onClick={toggleTranslate}
        >
          <IconTranslate size={18} />
        </button>
      )}
      {isMobile && (
        <button
          type="button"
          className="np-glass-btn touch-44"
          title="Full screen stage"
          aria-label="Full screen stage"
          onClick={() => onOpenStage?.()}
        >
          <IconExpand size={18} />
        </button>
      )}
      <button
        type="button"
        className={`np-glass-btn touch-44 ${liked ? 'liked' : ''}`}
        title={liked ? 'Unlike' : 'Like'}
        aria-label={liked ? 'Unlike' : 'Like'}
        onClick={() => void toggleLike(server, song).catch(() => {})}
      >
        <IconHeart size={18} filled={liked} />
      </button>
      <button
        type="button"
        className="np-glass-btn touch-44"
        aria-label="More"
        onClick={openMore}
      >
        <IconMore size={18} />
      </button>
    </header>
  ) : (
    <div className="np-stage-grab">
      <button
        type="button"
        className="np-stage-grab-hit"
        onClick={handleClose}
        aria-label="Close now playing"
      />
      <i />
    </div>
  )

  const albumLine = identity.album || song.album || ''

  const stageDock = (
    <footer className="np-lyrics-dock np-stage-dock">
      <NpProgress
        duration={duration}
        fallbackDuration={song.duration || 1}
        chapters={isMobile || lyricsFocus ? [] : chapters}
        abA={isMobile || lyricsFocus ? null : abA}
        abB={isMobile || lyricsFocus ? null : abB}
        abOn={!isMobile && !lyricsFocus && abOn}
        onSeek={onSeek}
        onSeekStart={onSeekStart}
        onSeekEnd={onSeekEnd}
        remaining
        hideSeekBtns={isMobile || lyricsFocus}
      />
      <div className="np-lyrics-tech-wrap">
        <button
          type="button"
          className={`np-lyrics-tech ${stream.transcoded ? 'is-transcoded' : ''}`}
          onClick={toggleQualityTip}
          aria-expanded={qualityTip}
          aria-label={
            stream.transcoded
              ? `Playing ${stream.label}, transcoded. Show source file.`
              : `Playing ${stream.label}. Show source file.`
          }
        >
          <span>{formatBadge}</span>
          {stream.transcoded ? (
            <span className="np-transcode-pill" aria-hidden>
              TC
            </span>
          ) : null}
        </button>
        {qualityTip ? (
          <div className="np-quality-tip" role="status">
            <span className="np-quality-tip-k">Source</span>
            <span className="np-quality-tip-v">{stream.sourceLabel}</span>
            {audioSpec ? <span className="np-quality-tip-spec">{audioSpec}</span> : null}
            <span className="np-quality-tip-size">{formatBytes(song.size)}</span>
          </div>
        ) : null}
      </div>
      <div className="np-lyrics-transport">
        <button
          type="button"
          className={`np-ctl touch-44 ${shuffle ? 'is-on' : ''}`}
          onClick={toggleShuffle}
          aria-label="Shuffle"
          title="Shuffle"
        >
          <IconShuffle size={20} />
        </button>
        <button
          type="button"
          className="np-ctl touch-44"
          onClick={prev}
          aria-label="Previous"
        >
          <IconSkipBack size={28} />
        </button>
        <button
          type="button"
          className="np-ctl np-ctl-play touch-44"
          onClick={onTogglePlay}
          aria-label={isPlaying ? 'Pause' : 'Play'}
        >
          {isPlaying ? <IconPause size={34} /> : <IconPlay size={34} />}
        </button>
        <button
          type="button"
          className="np-ctl touch-44"
          onClick={next}
          aria-label="Next"
        >
          <IconSkipForward size={28} />
        </button>
        <button
          type="button"
          className={`np-ctl touch-44 ${repeat !== 'off' ? 'is-on' : ''}`}
          onClick={cycleRepeat}
          aria-label={`Repeat ${repeat}`}
          title={`Repeat: ${repeat}`}
        >
          <IconRepeat size={20} />
          {repeat === 'one' && <span className="np-repeat-1">1</span>}
        </button>
      </div>
      <div className={`np-lyrics-volume ${castTarget ? 'is-remote' : ''}`}>
        <button
          type="button"
          className="np-ctl np-ctl-sm touch-44"
          onClick={toggleMute}
          aria-label={muted ? 'Unmute' : 'Mute'}
        >
          {muted || volume === 0 ? (
            <IconVolumeMute size={15} />
          ) : (
            <IconVolume size={15} />
          )}
        </button>
        <input
          type="range"
          className="np-lyrics-vol-slider"
          min={0}
          max={1}
          step={0.01}
          value={muted ? 0 : volume}
          onChange={(e) => setVolume(Number(e.target.value))}
          style={
            {
              '--progress': `${(muted ? 0 : volume) * 100}%`,
            } as CSSProperties
          }
          aria-label="Volume"
        />
        <IconVolume size={16} className="np-lyrics-vol-end" aria-hidden />
      </div>
      <nav className="np-lyrics-tabs" aria-label="Now playing tools">
        <button
          type="button"
          className={`np-lyrics-tab ${lyricsFocus ? 'on' : ''}`}
          aria-label="Lyrics"
          aria-pressed={lyricsFocus}
          onClick={() => {
            if (lyricsFocus) setLyricsFocus(false)
            else openLyrics()
          }}
        >
          <IconLyrics size={20} />
        </button>
        <button
          type="button"
          className={`np-lyrics-tab ${visualizerMode !== 'none' ? 'on' : ''}`}
          aria-label="Visualizer"
          onClick={cycleViz}
        >
          <IconVisualizer size={20} />
        </button>
        <button
          type="button"
          className="np-lyrics-tab"
          aria-label="Queue"
          onClick={openQueue}
        >
          <IconList size={20} />
        </button>
        <button
          type="button"
          className={`np-lyrics-tab ${castTarget ? 'on' : ''}`}
          aria-label={castTarget ? `Playing on ${castTarget.name}` : 'Audio output'}
          onClick={() => setOutputOpen(true)}
        >
          <IconSpeaker size={20} />
        </button>
        <button
          type="button"
          className="np-lyrics-tab"
          aria-label={lyricsFocus ? 'Close lyrics' : 'Close'}
          onClick={() => {
            if (lyricsFocus) setLyricsFocus(false)
            else handleClose()
          }}
        >
          <IconChevronLeft size={20} className="np-lyrics-chevron-down" />
        </button>
      </nav>
    </footer>
  )

  return createPortal(
    <div
      ref={rootRef}
      className={`now-playing ${closing ? 'now-playing--closing' : 'now-playing--open'} ${
        sheetSettled ? 'now-playing--settled' : ''
      } ${lyricsFocus ? 'now-playing--lyrics-focus' : ''} ${
        isMobile ? 'now-playing--mobile' : 'now-playing--desktop'
      } ${pulling ? 'now-playing--pulling' : ''} ${
        stageOpen ? 'now-playing--behind-stage' : ''
      }`}
      role="dialog"
      aria-modal="true"
      aria-label="Now playing"
      aria-hidden={stageOpen || undefined}
    >
      <div className="np-backdrop" aria-hidden>
        {backdropSrc && (
          <img
            className="np-backdrop-img"
            src={backdropSrc}
            alt=""
            draggable={false}
            decoding="async"
          />
        )}
        <div
          className="np-backdrop-tint"
          data-neutral={backdropNeutral ? '1' : undefined}
        />
        {visualizerMode !== 'none' && (
          <AudioVisualizer
            isPlaying={isPlaying}
            mode={visualizerMode}
            className="np-visualizer-canvas"
          />
        )}
        <div className="np-backdrop-veil" />
      </div>

      <div ref={panelRef} className="now-playing-panel np-stage">
        {stageHeader}

        <div
          className={`now-playing-body now-playing-body--room ${
            isMobile ? 'now-playing-body--mobile' : ''
          }`}
        >
          <div className={`now-playing-art-col np-stage-art ${lyricsFocus ? 'is-lyrics' : ''}`}>
            {lyricsFocus ? (
              <div className="np-stage-lyrics">
                {loading && (
                  <div className="np-lyrics-focus-status">Looking up lyrics…</div>
                )}
                {error && !loading && (
                  <div className="np-lyrics-focus-status is-error">{error}</div>
                )}
                {!loading && !error && lines.length === 0 && (
                  <div className="np-lyrics-focus-status">No lyrics for this track</div>
                )}
                {!loading && !error && lines.length > 0 && (
                  <FocusLyricsList
                    lines={lines}
                    synced={synced}
                    offset={lyricOffset}
                    follow={followLyrics}
                    showTranslation={lyricsShowTranslation}
                    onReleaseFollow={releaseFollow}
                    onSeekLine={seekToLine}
                  />
                )}
              </div>
            ) : (
              <div className="np-stage-main">
                <div
                  ref={pager.frameRef}
                  className="np-cover-frame np-cover-pager"
                  style={{ '--np-pager-gap': `${PAGER_GAP}px` } as CSSProperties}
                  {...pager.handlers}
                >
                  <div ref={pager.trackRef} className="np-cover-track">
                    {pagerSlides.map((slide) => {
                      const isCurrent = slide.role === 'current'
                      return (
                        <div
                          key={slide.key}
                          className={`np-cover-slide np-cover-slide--${slide.role}`}
                          aria-hidden={isCurrent ? undefined : true}
                        >
                          <button
                            type="button"
                            className={`now-playing-cover-btn ${
                              isCurrent && disco ? 'np-disco' : ''
                            }`}
                            tabIndex={isCurrent ? undefined : -1}
                            onClick={
                              isCurrent
                                ? () => {
                                    const now = Date.now()
                                    if (now - lastTapRef.current < 320) {
                                      void toggleLike(server, song).catch(() => {})
                                      lastTapRef.current = 0
                                      return
                                    }
                                    lastTapRef.current = now
                                    window.setTimeout(() => {
                                      if (Date.now() - lastTapRef.current >= 300) {
                                        setCoverExpanded(true)
                                      }
                                    }, 320)
                                  }
                                : undefined
                            }
                            title={
                              isCurrent
                                ? 'Enlarge cover · double-tap to like'
                                : undefined
                            }
                          >
                            <CoverArt
                              song={slide.song}
                              id={slide.song.coverArt || slide.song.albumId}
                              size={800}
                              priority
                              className="now-playing-cover"
                              alt={
                                isCurrent ? song.album || displayTitle : ''
                              }
                            />
                            {isCurrent && disco && isPlaying && (
                              <div className="np-eq-bars" aria-hidden>
                                <i />
                                <i />
                                <i />
                                <i />
                                <i />
                              </div>
                            )}
                          </button>
                        </div>
                      )
                    })}
                  </div>
                </div>

                <div className="np-stage-info">
                  <div className="np-meta-row">
                    <div className="np-meta-text">
                      <h2 className="np-meta-title">
                        {explicit && <ExplicitBadge className="explicit-badge--sm" />}
                        <span>{displayTitle}</span>
                      </h2>
                      {canOpenArtist ? (
                        <ArtistCredits
                          className="np-meta-artist"
                          linkClassName="np-meta-artist-part"
                          display={
                            song.displayArtist ||
                            identity.artist ||
                            song.artist ||
                            displayArtist
                          }
                          artists={song.artists}
                          primaryId={
                            song.artistId || albumDetail?.artistId || undefined
                          }
                          primaryName={song.artist || identity.artist}
                          onNavigated={handleClose}
                        />
                      ) : (
                        <p className="np-meta-artist">{displayArtist}</p>
                      )}
                      {albumLine ? (
                        song.albumId ? (
                          <button
                            type="button"
                            className="np-meta-album np-meta-link"
                            onClick={() => {
                              goToAlbum(server, song.albumId)
                              handleClose()
                            }}
                            aria-label={`View album ${albumLine}`}
                          >
                            {albumLine}
                          </button>
                        ) : (
                          <p className="np-meta-album">{albumLine}</p>
                        )
                      ) : null}
                    </div>
                    <div className="np-meta-actions">
                      {isMobile && (
                        <button
                          type="button"
                          className="np-glass-btn touch-44"
                          title="Full screen stage"
                          aria-label="Full screen stage"
                          onClick={() => onOpenStage?.()}
                        >
                          <IconExpand size={18} />
                        </button>
                      )}
                      <button
                        type="button"
                        className={`np-glass-btn touch-44 ${liked ? 'liked' : ''}`}
                        title={liked ? 'Unlike' : 'Like'}
                        aria-label={liked ? 'Unlike' : 'Like'}
                        onClick={() => void toggleLike(server, song).catch(() => {})}
                      >
                        <IconHeart size={18} filled={liked} />
                      </button>
                      <button
                        type="button"
                        className="np-glass-btn touch-44"
                        aria-label="More"
                        onClick={openMore}
                      >
                        <IconMore size={18} />
                      </button>
                    </div>
                  </div>

                  <LyricPeek
                    lines={lines}
                    synced={synced}
                    offset={lyricOffset}
                    showTranslation={lyricsShowTranslation}
                  />

                  <div
                    className={`np-star-row ${ratingBusy ? 'is-busy' : ''}`}
                    role="group"
                    aria-label={`Rating ${userRating} of 5`}
                  >
                    {[1, 2, 3, 4, 5].map((n) => (
                      <button
                        key={n}
                        type="button"
                        className={`np-star ${n <= userRating ? 'is-on' : ''}`}
                        aria-label={
                          n === userRating
                            ? `Clear rating (${n} stars)`
                            : `Rate ${n} stars`
                        }
                        aria-pressed={n <= userRating}
                        disabled={ratingBusy || !server}
                        onClick={() => void rateSong(n)}
                      >
                        ★
                      </button>
                    ))}
                  </div>

                  {!isMobile && (
                    <div className="np-quality-row desktop-only">
                      <div className="np-lyrics-tech-wrap np-lyrics-tech-wrap--desktop">
                        <button
                          type="button"
                          className={`np-quality-badge ${stream.transcoded ? 'is-transcoded' : ''}`}
                          onClick={toggleQualityTip}
                          aria-expanded={qualityTip}
                          aria-label={
                            stream.transcoded
                              ? `Playing ${stream.label}, transcoded. Show source file.`
                              : `Playing ${stream.label}. Show source file.`
                          }
                        >
                          {formatBadge}
                          {stream.transcoded ? (
                            <span className="np-transcode-pill" aria-hidden>
                              TC
                            </span>
                          ) : null}
                        </button>
                        {qualityTip ? (
                          <div className="np-quality-tip" role="status">
                            <span className="np-quality-tip-k">Source</span>
                            <span className="np-quality-tip-v">{stream.sourceLabel}</span>
                            {audioSpec ? (
                              <span className="np-quality-tip-spec">{audioSpec}</span>
                            ) : null}
                            <span className="np-quality-tip-size">
                              {formatBytes(song.size)}
                            </span>
                          </div>
                        ) : null}
                      </div>
                      {coverSource && (
                        <span className="enrichment-badge">
                          Art · {coverSource === 'itunes' ? 'Apple Music' : 'Deezer'}
                        </span>
                      )}
                    </div>
                  )}
                </div>
              </div>
            )}

            {stageDock}

            {!isMobile && (
              <div className="np-quick-actions desktop-only">
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  onClick={() => {
                    playNext(song)
                  }}
                >
                  <IconQueue size={14} /> Play next
                </button>
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  onClick={() => setAddPlaylist(true)}
                >
                  <IconPlusCircle size={14} /> Playlist
                </button>
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  onClick={() => void startRadio(server, song).catch(() => {})}
                >
                  <IconRadio size={14} /> Radio
                </button>
              </div>
            )}
          </div>

          {/* Phones get the bottom sheets below instead. This whole panel used
              to be mounted and hidden with CSS, so a phone still paid to
              render the lyric list, the queue and every album track. */}
          {!isMobile && (
          <div className="now-playing-side desktop-only">
            <div className="np-tabs" role="tablist" aria-label="Now playing panels">
              {(
                [
                  ['lyrics', 'Lyrics', IconLyrics],
                  ['upnext', 'Up next', IconList],
                  ['album', 'Album', IconDisc],
                  ['more', 'More', IconMore],
                ] as const
              ).map(([id, label, Icon]) => (
                <button
                  key={id}
                  type="button"
                  role="tab"
                  aria-selected={tab === id}
                  className={`np-tab ${tab === id ? 'on' : ''}`}
                  onClick={() => setTab(id)}
                >
                  <Icon size={14} />
                  {label}
                  {id === 'upnext' && upNext.length > 0 && (
                    <span className="np-tab-count">{upNext.length}</span>
                  )}
                </button>
              ))}
            </div>

            <div className="np-tab-panel" role="tabpanel">
              {tab === 'lyrics' && (
                <div className="now-playing-lyrics">
                  <div className="lyrics-head">
                    <h3>
                      <IconLyrics size={16} /> Lyrics
                      {source && <span className="lyrics-source">{source}</span>}
                    </h3>
                    <div className="lyrics-head-actions">
                      {synced && lines.length > 0 && (
                        <>
                          <div className="lyric-offset-stepper" title="Lyric sync timing adjustment">
                            <button
                              type="button"
                              className="btn btn-ghost btn-xs"
                              onClick={() => setLyricOffset(Number((lyricOffset - 0.2).toFixed(1)))}
                            >
                              -0.2s
                            </button>
                            <span className="lyric-offset-val">
                              {lyricOffset > 0 ? `+${lyricOffset.toFixed(1)}s` : `${lyricOffset.toFixed(1)}s`}
                            </span>
                            <button
                              type="button"
                              className="btn btn-ghost btn-xs"
                              onClick={() => setLyricOffset(Number((lyricOffset + 0.2).toFixed(1)))}
                            >
                              +0.2s
                            </button>
                          </div>
                          <button
                            type="button"
                            className={`lyrics-follow-chip ${followLyrics ? 'on' : ''}`}
                            onClick={() => setFollowLyrics((v) => !v)}
                          >
                            {followLyrics ? 'Following' : 'Follow'}
                          </button>
                        </>
                      )}
                      {lines.length > 0 && (
                        <button
                          type="button"
                          className={`lyrics-translate-btn ${
                            lyricsShowTranslation ? 'on' : ''
                          } ${translating ? 'is-loading' : ''}`}
                          onClick={toggleTranslate}
                          title={
                            lyricsShowTranslation
                              ? 'Hide translation'
                              : 'Show translation'
                          }
                          aria-label={
                            lyricsShowTranslation
                              ? 'Hide translation'
                              : 'Show translation'
                          }
                          aria-pressed={lyricsShowTranslation}
                        >
                          <IconTranslate size={15} />
                        </button>
                      )}
                      <button
                        type="button"
                        className="btn btn-ghost btn-sm"
                        onClick={() => setLyricsFocus(true)}
                        title="Distraction-free lyrics"
                      >
                        Focus
                      </button>
                    </div>
                  </div>
                  {matchHint && <p className="lyrics-match-hint">{matchHint}</p>}
                  {loading && (
                    <div className="loading lyrics-loading">Looking up lyrics…</div>
                  )}
                  {error && !loading && (
                    <div className="empty lyrics-empty">{error}</div>
                  )}
                  {!loading && !error && lines.length === 0 && (
                    <div className="empty lyrics-empty">No lyrics available</div>
                  )}
                  <LyricsScroller
                    lines={lines}
                    synced={synced}
                    offset={lyricOffset}
                    follow={followLyrics}
                    showTranslation={lyricsShowTranslation}
                    onReleaseFollow={releaseFollow}
                    onSeekLine={seekToLine}
                    onCopyLine={copyLine}
                  />
                </div>
              )}

              {tab === 'upnext' && (
                <div className="np-upnext">
                  <div className="np-panel-head">
                    <h3>
                      <IconList size={16} /> Up next
                    </h3>
                    <div className="np-panel-head-actions">
                      <span className="muted">{upNext.length} tracks</span>
                      <QueueSyncToggle />
                    </div>
                  </div>
                  {upNext.length === 0 ? (
                    <div className="empty lyrics-empty">
                      Nothing queued after this track
                      {autoplay ? ' — radio will fetch more' : ''}.
                      <div style={{ marginTop: '0.75rem' }}>
                        <button
                          type="button"
                          className="btn btn-secondary btn-sm"
                          onClick={() => void startRadio(server, song).catch(() => {})}
                        >
                          <IconRadio size={14} /> Start radio
                        </button>
                      </div>
                    </div>
                  ) : (
                    <ul className="np-upnext-list">
                      {upNext.map(({ song: s, index }) => (
                        <li
                          key={`${s.id}-${index}`}
                          className="np-upnext-item"
                          draggable
                          onDragStart={() => {
                            dragFrom.current = index
                          }}
                          onDragOver={(e) => e.preventDefault()}
                          onDrop={() => {
                            const from = dragFrom.current
                            dragFrom.current = null
                            if (from != null && from !== index) {
                              moveInQueue(from, index)
                            }
                          }}
                        >
                          <button
                            type="button"
                            className="np-upnext-main"
                            onClick={() => playQueue(queue, index)}
                            {...songPress(s)}
                          >
                            <CoverArt
                              id={s.coverArt || s.albumId}
                              size={64}
                              className="np-upnext-cover"
                              alt=""
                            />
                            <div className="np-upnext-meta">
                              <div className="np-upnext-title">
                                {s.title}
                                {isExplicit(s) && (
                                  <ExplicitBadge className="explicit-badge--sm" />
                                )}
                              </div>
                              <div className="np-upnext-sub">{s.artist}</div>
                            </div>
                            <span className="np-upnext-dur">
                              {formatDuration(s.duration)}
                            </span>
                          </button>
                          <button
                            type="button"
                            className="icon-btn"
                            title="Play next"
                            aria-label={`Play next: ${s.title}`}
                            onClick={() => {
                              const target = queueIndex + 1
                              if (index !== target) moveInQueue(index, target)
                            }}
                          >
                            <IconQueue size={14} />
                          </button>
                          <button
                            type="button"
                            className="icon-btn"
                            title="Remove"
                            aria-label={`Remove ${s.title}`}
                            onClick={() => removeFromQueue(index)}
                          >
                            <IconX size={14} />
                          </button>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              )}

              {tab === 'album' && (
                <div className="np-album">
                  <div className="np-panel-head">
                    <h3>
                      <IconDisc size={16} /> Album
                    </h3>
                    {(albumDetail?.id || song.albumId) && (
                      <button
                        type="button"
                        className="btn btn-ghost btn-sm"
                        onClick={() => {
                          goToAlbum(server, albumDetail?.id || song.albumId)
                          handleClose()
                        }}
                      >
                        Open
                      </button>
                    )}
                  </div>
                  {albumLoading ? (
                    <div className="loading">Loading album…</div>
                  ) : !song.albumId && !albumDetail ? (
                    <div className="empty lyrics-empty">
                      Album unavailable — try Search if the library was retagged.
                    </div>
                  ) : !albumDetail ? (
                    <div className="empty lyrics-empty">
                      Album unavailable — link may be out of date after a library scan.
                    </div>
                  ) : (
                    <>
                      <div className="np-album-hero">
                        <CoverArt
                          album={albumDetail}
                          id={
                            albumDetail?.coverArt ||
                            song.coverArt ||
                            song.albumId
                          }
                          size={200}
                          className="np-album-cover"
                          alt=""
                        />
                        <div>
                          <div className="np-album-name">
                            {albumDetail?.name || song.album || 'Album'}
                          </div>
                          <div className="muted">
                            {albumDetail?.artist || song.artist}
                            {(albumDetail?.year || song.year)
                              ? ` · ${albumDetail?.year || song.year}`
                              : ''}
                          </div>
                          <div className="muted" style={{ fontSize: '0.8rem' }}>
                            {albumDetail?.songCount != null
                              ? `${albumDetail.songCount} tracks`
                              : ''}
                            {albumDetail?.duration
                              ? ` · ${formatDuration(albumDetail.duration)}`
                              : ''}
                          </div>
                        </div>
                      </div>
                      <ul className="np-album-tracks">
                        {(albumDetail?.song ?? []).map((t, i) => (
                          <li key={t.id}>
                            <button
                              type="button"
                              className={`np-album-track ${
                                t.id === song.id ? 'active' : ''
                              }`}
                              onClick={() => {
                                const songs = albumDetail?.song ?? [t]
                                const idx = songs.findIndex((x) => x.id === t.id)
                                playQueue(songs, idx >= 0 ? idx : 0, {
                                  source: 'album',
                                  sourceLabel: albumDetail?.name || song.album,
                                })
                              }}
                              {...songPress(t)}
                            >
                              <span className="np-album-num">
                                {t.track || i + 1}
                              </span>
                              <span className="np-album-t">
                                {t.title}
                                {isExplicit(t) && (
                                  <ExplicitBadge className="explicit-badge--sm" />
                                )}
                              </span>
                              <span className="np-album-d">
                                {formatDuration(t.duration)}
                              </span>
                            </button>
                          </li>
                        ))}
                      </ul>
                      {canOpenArtist && (
                        <div className="np-artist-trail">
                          <button
                            type="button"
                            className="btn btn-secondary btn-sm"
                            onClick={openArtist}
                          >
                            <IconUsers size={14} /> More from {displayArtist}
                          </button>
                        </div>
                      )}
                    </>
                  )}
                </div>
              )}

              {tab === 'more' && (
                <div className="np-more">
                  <div className="np-panel-head">
                    <h3>
                      <IconMore size={16} /> More
                    </h3>
                  </div>

                  <section className="np-more-section">
                    <h4>Actions</h4>
                    <div className="np-action-grid">
                      <button
                        type="button"
                        className="np-action"
                        onClick={() => void toggleLike(server, song).catch(() => {})}
                      >
                        <IconHeart size={16} filled={liked} />
                        {liked ? 'Unlike' : 'Like'}
                      </button>
                      <button
                        type="button"
                        className="np-action"
                        onClick={() => playNext(song)}
                      >
                        <IconQueue size={16} /> Play next
                      </button>
                      <button
                        type="button"
                        className="np-action"
                        onClick={() => addToQueue(song)}
                      >
                        <IconPlus size={16} /> Add to queue
                      </button>
                      <button
                        type="button"
                        className="np-action"
                        onClick={() => setAddPlaylist(true)}
                      >
                        <IconPlusCircle size={16} /> Playlist
                      </button>
                      <button
                        type="button"
                        className="np-action"
                        onClick={() => void startRadio(server, song).catch(() => {})}
                      >
                        <IconRadio size={16} /> Song radio
                      </button>
                      {song.albumId && (
                        <button
                          type="button"
                          className="np-action"
                          onClick={() => {
                            goToAlbum(server, song.albumId)
                            handleClose()
                          }}
                        >
                          <IconDisc size={16} /> Go to album
                        </button>
                      )}
                      {canOpenArtist && (
                        <button
                          type="button"
                          className="np-action"
                          onClick={openArtist}
                        >
                          <IconUsers size={16} /> Go to artist
                        </button>
                      )}
                    </div>
                  </section>

                  <section className="np-more-section">
                    <h4>Mood</h4>
                    <div className="np-mood-row">
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        onClick={() => void moodRadio('more')}
                      >
                        More like this
                      </button>
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        onClick={() => void moodRadio('less')}
                      >
                        Less like this
                      </button>
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        onClick={() => void moodRadio('vibe')}
                      >
                        Keep this vibe
                      </button>
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        onClick={() => void moodRadio('surprise')}
                      >
                        Surprise me next
                      </button>
                    </div>
                  </section>

                  <section className="np-more-section">
                    <h4>Behind the track</h4>
                    <dl className="np-meta-grid">
                      <div>
                        <dt>Format</dt>
                        <dd>{song.suffix?.toUpperCase() || song.contentType || '—'}</dd>
                      </div>
                      <div>
                        <dt>Bitrate</dt>
                        <dd>{song.bitRate ? `${song.bitRate} kbps` : '—'}</dd>
                      </div>
                      <div>
                        <dt>Size</dt>
                        <dd>{formatBytes(song.size)}</dd>
                      </div>
                      <div>
                        <dt>Duration</dt>
                        <dd>{formatDuration(song.duration ?? duration)}</dd>
                      </div>
                      <div>
                        <dt>Playing</dt>
                        <dd>
                          {formatBadge}
                          {stream.transcoded ? ' · TC' : ''}
                        </dd>
                      </div>
                      <div>
                        <dt>Source file</dt>
                        <dd>{stream.sourceLabel}</dd>
                      </div>
                      <div>
                        <dt>Stream pref</dt>
                        <dd>
                          <select
                            className="np-inline-select"
                            value={streamQuality}
                            onChange={(e) =>
                              setStreamQuality(e.target.value as StreamQuality)
                            }
                          >
                            <option value="raw">Original</option>
                            <option value="high">High (320)</option>
                            <option value="medium">Medium (160)</option>
                          </select>
                        </dd>
                      </div>
                      <div>
                        <dt>On LAN</dt>
                        <dd>
                          <select
                            className="np-inline-select"
                            value={losslessOnLan ? 'lossless' : 'same'}
                            onChange={(e) => setLosslessOnLan(e.target.value === 'lossless')}
                          >
                            <option value="lossless">Lossless (original)</option>
                            <option value="same">Same as stream pref</option>
                          </select>
                          {musicLan ? ' · connected' : ''}
                        </dd>
                      </div>
                      <div>
                        <dt>Source</dt>
                        <dd>{sourceBadge}</dd>
                      </div>
                      <div>
                        <dt>Added</dt>
                        <dd>{formatDate(song.created)}</dd>
                      </div>
                      <div>
                        <dt>Server plays</dt>
                        <dd>
                          {listeningStats.serverPlayCount != null
                            ? listeningStats.serverPlayCount
                            : '—'}
                        </dd>
                      </div>
                      <div>
                        <dt>Genre</dt>
                        <dd>{song.genre || '—'}</dd>
                      </div>
                      <div>
                        <dt>Year</dt>
                        <dd>{song.year ?? '—'}</dd>
                      </div>
                      <div>
                        <dt>Path</dt>
                        <dd className="np-path" title={song.path}>
                          {song.path || '—'}
                        </dd>
                      </div>
                    </dl>
                    <p className="muted" style={{ fontSize: '0.78rem' }}>
                      Pref {qualityLabel(streamQuality)}
                      {iosRemapsOriginal
                        ? ' · on iPhone this is MP3 320 unless you’re on LAN with Lossless'
                        : ''}
                      {nextDiffers
                        ? ` · next track: ${plannedStream.label}${plannedStream.transcoded ? ' · TC' : ''}`
                        : heard?.kind === 'local'
                          ? ' · playing downloaded file'
                          : ' · applies on next track load'}
                    </p>
                  </section>

                  <section className="np-more-section">
                    <h4>Your listening</h4>
                    <ul className="np-stats-list">
                      <li>
                        {listeningStats.localPlays > 0
                          ? `Your ${ordinal(listeningStats.localPlays)} play in Cirrus history`
                          : 'First time in local history — enjoy'}
                      </li>
                      {listeningStats.firstPlayed && (
                        <li>
                          First played {formatDate(listeningStats.firstPlayed)}
                        </li>
                      )}
                      {listeningStats.topMonth && (
                        <li>Most played month: {listeningStats.topMonth}</li>
                      )}
                      {listeningStats.artistRank != null &&
                        listeningStats.artistRank > 0 && (
                          <li>
                            #{listeningStats.artistRank} for {displayArtist}{' '}
                            in your recent history
                          </li>
                        )}
                    </ul>
                  </section>

                  <section className="np-more-section">
                    <h4>A / B loop</h4>
                    <div className="np-ab-controls">
                      <button
                        type="button"
                        className={`btn btn-sm ${abA != null ? 'btn-secondary' : 'btn-ghost'}`}
                        onClick={() => setAbA(getClockTime())}
                      >
                        Set A {abA != null ? formatTime(abA) : ''}
                      </button>
                      <button
                        type="button"
                        className={`btn btn-sm ${abB != null ? 'btn-secondary' : 'btn-ghost'}`}
                        onClick={() => setAbB(getClockTime())}
                      >
                        Set B {abB != null ? formatTime(abB) : ''}
                      </button>
                      <button
                        type="button"
                        className={`btn btn-sm ${abOn ? 'btn-secondary' : 'btn-ghost'}`}
                        disabled={abA == null || abB == null || abB <= (abA ?? 0)}
                        onClick={() => setAbOn((v) => !v)}
                      >
                        {abOn ? 'Loop on' : 'Loop A–B'}
                      </button>
                      <button
                        type="button"
                        className="btn btn-ghost btn-sm"
                        onClick={() => {
                          setAbA(null)
                          setAbB(null)
                          setAbOn(false)
                        }}
                      >
                        Clear
                      </button>
                    </div>
                  </section>

                  <section className="np-more-section">
                    <h4>
                      <IconMoon size={14} style={{ verticalAlign: '-2px' }} /> Sleep
                      timer
                    </h4>
                    <div className="np-sleep-row">
                      {SLEEP_OPTS.map((m) => (
                        <button
                          key={m}
                          type="button"
                          className={`library-chip ${
                            sleepMinutes === m ? 'on' : ''
                          }`}
                          onClick={() => {
                            if (!m) clearSleep()
                            else
                              setSleep(m, () => {
                                setPlaying(false)
                                toast('Sleep timer — paused')
                              })
                          }}
                        >
                          {m === 0 ? 'Off' : `${m}m`}
                        </button>
                      ))}
                    </div>
                  </section>

                  <section className="np-more-section">
                    <h4>Playback</h4>
                    <div className="np-rate-row">
                      <span className="muted">Speed</span>
                      {[0.75, 1, 1.25, 1.5].map((r) => (
                        <button
                          key={r}
                          type="button"
                          className={`library-chip ${
                            playbackRate === r ? 'on' : ''
                          }`}
                          onClick={() => setPlaybackRate(r)}
                        >
                          {r === 1 ? '1×' : `${r}×`}
                        </button>
                      ))}
                    </div>
                    <label className="prefs-toggle np-toggle">
                      <div className="prefs-label">
                        <strong>Disco visualizer</strong>
                        <span>EQ bars on the cover while playing</span>
                      </div>
                      <input
                        type="checkbox"
                        checked={disco}
                        onChange={(e) => setDisco(e.target.checked)}
                      />
                    </label>
                    <label className="prefs-toggle np-toggle">
                      <div className="prefs-label">
                        <strong>Soft crossfade hint</strong>
                        <span>UI preference (server gapless when available)</span>
                      </div>
                      <input
                        type="checkbox"
                        checked={softCrossfade}
                        onChange={(e) => setSoftCrossfade(e.target.checked)}
                      />
                    </label>
                    <p className="muted" style={{ fontSize: '0.78rem' }}>
                      Shuffle {shuffle ? 'on' : 'off'} · Repeat {repeat} · Double-tap
                      cover to like · ←/→ seek 10s from the keyboard
                    </p>
                  </section>

                  <section className="np-more-section">
                    <h4>
                      <IconMusic size={14} style={{ verticalAlign: '-2px' }} /> Private
                      note
                    </h4>
                    <textarea
                      className="np-note"
                      rows={3}
                      placeholder="e.g. great driving song, heard with…"
                      value={noteDraft}
                      onChange={(e) => setNoteDraft(e.target.value)}
                      onBlur={() => setNote(song.id, noteDraft)}
                    />
                  </section>
                </div>
              )}
            </div>
          </div>
          )}
        </div>
      </div>

      <BottomSheet
        open={outputOpen}
        onClose={() => setOutputOpen(false)}
        title="Play on"
      >
        <OutputPicker onDone={() => setOutputOpen(false)} />
      </BottomSheet>

      {/* Mobile sheets — Up next / More */}
      {isMobile && (
        <BottomSheet
          open={mobileSheet === 'upnext'}
          onClose={() => setMobileSheet(null)}
          title={`Up next · ${upNext.length}`}
          expanded={sheetFull}
          onToggleExpand={() => setSheetFull((v) => !v)}
          header={
            <div className="bottom-sheet-head">
              <h3 className="bottom-sheet-title">
                Up next · {upNext.length}
              </h3>
              <div className="bottom-sheet-head-actions">
                <QueueSyncToggle className="icon-btn touch-44" size={20} />
                <button
                  type="button"
                  className="icon-btn touch-44"
                  onClick={() => setMobileSheet(null)}
                  aria-label="Close"
                >
                  <IconX size={20} />
                </button>
              </div>
            </div>
          }
        >
          {upNext.length === 0 ? (
            <div className="empty lyrics-empty">
              Nothing after this track.
              <div style={{ marginTop: '0.75rem' }}>
                <button
                  type="button"
                  className="btn btn-secondary touch-44"
                  onClick={() => void startRadio(server, song).catch(() => {})}
                >
                  <IconRadio size={16} /> Start radio
                </button>
              </div>
            </div>
          ) : (
            <ul className="np-mobile-upnext">
              {upNext.map(({ song: s, index }) => (
                <li
                  key={`m-${s.id}-${index}`}
                  className="np-mobile-upnext-row"
                  onTouchStart={(e) => {
                    touchStartX.current = e.touches[0]?.clientX ?? null
                    swipeId.current = s.id
                  }}
                  onTouchEnd={(e) => {
                    const start = touchStartX.current
                    touchStartX.current = null
                    if (start == null || swipeId.current !== s.id) return
                    const end = e.changedTouches[0]?.clientX ?? start
                    if (start - end > 72) removeFromQueue(index)
                  }}
                >
                  <span className="np-drag-handle" aria-hidden>
                    ⋮⋮
                  </span>
                  <button
                    type="button"
                    className="np-mobile-upnext-main touch-44"
                    onClick={() => playQueue(queue, index)}
                    {...songPress(s)}
                  >
                    <CoverArt
                      id={s.coverArt || s.albumId}
                      size={80}
                      className="np-mobile-upnext-cover"
                      alt=""
                    />
                    <div className="np-upnext-meta">
                      <div className="np-upnext-title">
                        {s.title}
                        {isExplicit(s) && (
                          <ExplicitBadge className="explicit-badge--sm" />
                        )}
                      </div>
                      <div className="np-upnext-sub">{s.artist}</div>
                    </div>
                  </button>
                  <button
                    type="button"
                    className="icon-btn touch-44"
                    title="Play next"
                    aria-label={`Play next: ${s.title}`}
                    onClick={() => {
                      const target = queueIndex + 1
                      if (index !== target) moveInQueue(index, target)
                    }}
                  >
                    <IconQueue size={18} />
                  </button>
                  <button
                    type="button"
                    className="icon-btn touch-44"
                    title="More"
                    aria-label={`More for ${s.title}`}
                    onClick={() => openActionSheet({ kind: 'song', song: s })}
                  >
                    <IconMore size={18} />
                  </button>
                </li>
              ))}
            </ul>
          )}
          <p className="muted np-swipe-hint">Swipe left on a row to remove</p>
        </BottomSheet>
      )}

      {isMobile && (
        <BottomSheet
          open={mobileSheet === 'more'}
          onClose={() => setMobileSheet(null)}
          title="More"
          expanded={sheetFull}
          onToggleExpand={() => setSheetFull((v) => !v)}
        >
          <div className="np-more np-more--sheet">
            {(
              [
                ['actions', 'Actions'],
                ['mood', 'Mood'],
                ['details', 'Track details'],
                ['playback', 'Playback'],
                ['sleep', 'Sleep'],
                ['notes', 'Note'],
              ] as const
            ).map(([id, label]) => (
              <section key={id} className="np-acc">
                <button
                  type="button"
                  className="np-acc-toggle touch-44"
                  aria-expanded={moreOpen[id]}
                  onClick={() => toggleMore(id)}
                >
                  <span>{label}</span>
                  <span className="np-acc-chevron">{moreOpen[id] ? '▾' : '▸'}</span>
                </button>
                {moreOpen[id] && (
                  <div className="np-acc-body">
                    {id === 'actions' && (
                      <div className="np-action-grid">
                        <button
                          type="button"
                          className="np-action touch-44"
                          onClick={() => playNext(song)}
                        >
                          <IconQueue size={16} /> Play next
                        </button>
                        <button
                          type="button"
                          className="np-action touch-44"
                          onClick={() => addToQueue(song)}
                        >
                          <IconPlus size={16} /> Queue
                        </button>
                        <button
                          type="button"
                          className="np-action touch-44"
                          onClick={() => setAddPlaylist(true)}
                        >
                          <IconPlusCircle size={16} /> Playlist
                        </button>
                        <button
                          type="button"
                          className="np-action touch-44"
                          onClick={() =>
                            void startRadio(server, song).catch(() => {})
                          }
                        >
                          <IconRadio size={16} /> Radio
                        </button>
                        {song.albumId && (
                          <button
                            type="button"
                            className="np-action touch-44"
                            onClick={() => {
                              goToAlbum(server, song.albumId)
                              handleClose()
                            }}
                          >
                            <IconDisc size={16} /> Album
                          </button>
                        )}
                        {canOpenArtist && (
                          <button
                            type="button"
                            className="np-action touch-44"
                            onClick={openArtist}
                          >
                            <IconUsers size={16} /> Artist
                          </button>
                        )}
                      </div>
                    )}
                    {id === 'mood' && (
                      <div className="np-mood-row">
                        <button
                          type="button"
                          className="btn btn-secondary touch-44"
                          onClick={() => void moodRadio('more')}
                        >
                          More like this
                        </button>
                        <button
                          type="button"
                          className="btn btn-secondary touch-44"
                          onClick={() => void moodRadio('less')}
                        >
                          Less like this
                        </button>
                        <button
                          type="button"
                          className="btn btn-secondary touch-44"
                          onClick={() => void moodRadio('vibe')}
                        >
                          Keep this vibe
                        </button>
                        <button
                          type="button"
                          className="btn btn-secondary touch-44"
                          onClick={() => void moodRadio('surprise')}
                        >
                          Surprise next
                        </button>
                      </div>
                    )}
                    {id === 'details' && (
                      <dl className="np-meta-grid">
                        <div>
                          <dt>Format</dt>
                          <dd>
                            {song.suffix?.toUpperCase() ||
                              song.contentType ||
                              '—'}
                          </dd>
                        </div>
                        <div>
                          <dt>Bitrate</dt>
                          <dd>
                            {song.bitRate ? `${song.bitRate} kbps` : '—'}
                          </dd>
                        </div>
                        <div>
                          <dt>Playing</dt>
                          <dd>
                            {formatBadge}
                            {stream.transcoded ? ' · TC' : ''}
                          </dd>
                        </div>
                        <div>
                          <dt>Source file</dt>
                          <dd>{stream.sourceLabel}</dd>
                        </div>
                        <div>
                          <dt>Source</dt>
                          <dd>{sourceBadge}</dd>
                        </div>
                        <div>
                          <dt>Plays</dt>
                          <dd>{song.playCount ?? '—'}</dd>
                        </div>
                        <div>
                          <dt>Path</dt>
                          <dd className="np-path">{song.path || '—'}</dd>
                        </div>
                      </dl>
                    )}
                    {id === 'playback' && (
                      <>
                        <div className="np-rate-row">
                          {[0.75, 1, 1.25, 1.5].map((r) => (
                            <button
                              key={r}
                              type="button"
                              className={`library-chip touch-44 ${
                                playbackRate === r ? 'on' : ''
                              }`}
                              onClick={() => setPlaybackRate(r)}
                            >
                              {r === 1 ? '1×' : `${r}×`}
                            </button>
                          ))}
                        </div>
                        <div className="np-ab-controls">
                          <button
                            type="button"
                            className="btn btn-sm btn-ghost touch-44"
                            onClick={() => setAbA(getClockTime())}
                          >
                            A {abA != null ? formatTime(abA) : ''}
                          </button>
                          <button
                            type="button"
                            className="btn btn-sm btn-ghost touch-44"
                            onClick={() => setAbB(getClockTime())}
                          >
                            B {abB != null ? formatTime(abB) : ''}
                          </button>
                          <button
                            type="button"
                            className="btn btn-sm btn-secondary touch-44"
                            disabled={
                              abA == null || abB == null || abB <= (abA ?? 0)
                            }
                            onClick={() => setAbOn((v) => !v)}
                          >
                            {abOn ? 'Loop on' : 'A–B'}
                          </button>
                        </div>
                      </>
                    )}
                    {id === 'sleep' && (
                      <div className="np-sleep-row">
                        {SLEEP_OPTS.map((m) => (
                          <button
                            key={m}
                            type="button"
                            className={`library-chip touch-44 ${
                              sleepMinutes === m ? 'on' : ''
                            }`}
                            onClick={() => {
                              if (!m) clearSleep()
                              else
                                setSleep(m, () => {
                                  setPlaying(false)
                                  toast('Sleep timer — paused')
                                })
                            }}
                          >
                            {m === 0 ? 'Off' : `${m}m`}
                          </button>
                        ))}
                      </div>
                    )}
                    {id === 'notes' && (
                      <textarea
                        className="np-note"
                        rows={3}
                        placeholder="Private note…"
                        value={noteDraft}
                        onChange={(e) => setNoteDraft(e.target.value)}
                        onBlur={() => setNote(song.id, noteDraft)}
                      />
                    )}
                  </div>
                )}
              </section>
            ))}
          </div>
        </BottomSheet>
      )}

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
            <div>
              {displayTitle}
              {explicit && <ExplicitBadge className="explicit-badge--frost" />}
            </div>
            <div className="muted">{displayArtist}</div>
          </div>
        </div>
      )}

      {addPlaylist && (
        <PlaylistEditor
          mode="add-to"
          initialSongs={[song]}
          onClose={() => setAddPlaylist(false)}
          onSaved={() => {
            setAddPlaylist(false)
            toast('Added to playlist')
          }}
        />
      )}
    </div>,
    document.body,
  )
}
