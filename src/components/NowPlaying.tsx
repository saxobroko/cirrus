import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
} from 'react'
import type { Album, Song } from '../api/types'
import { getAlbum, getSimilarSongs2, getRandomSongs } from '../api/subsonic'
import { useConfigStore } from '../stores/config'
import { useEnrichmentStore } from '../stores/enrichment'
import { useHistoryStore } from '../stores/history'
import { useLikedStore } from '../stores/liked'
import { usePlayerStore } from '../stores/player'
import { usePrefsStore, type StreamQuality } from '../stores/prefs'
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
  type LyricLine,
} from '../lib/lyrics'
import {
  playNext,
  addToQueue,
  toggleLike,
  goToAlbum,
  goToArtist,
  startRadio,
} from '../lib/media-actions'
import { CoverArt } from './CoverArt'
import { ExplicitBadge } from './ExplicitBadge'
import { PlaylistEditor } from './PlaylistEditor'
import { BottomSheet } from './BottomSheet'
import { AudioVisualizer } from './AudioVisualizer'
import { useIsMobile } from '../lib/use-media-query'
import { formatTime, formatDuration } from '../lib/format'
import {
  IconX,
  IconPlay,
  IconPause,
  IconMic,
  IconExpand,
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
} from './Icons'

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
  onReleaseFollow,
  onSeekLine,
  onCopyLine,
}: {
  lines: LyricLine[]
  synced: boolean
  offset?: number
  follow: boolean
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
      {lines.map((line, i) => (
        <div
          key={i}
          ref={i === activeIndex ? activeRef : undefined}
          className={`lyrics-line ${i === activeIndex ? 'active' : ''} ${
            synced && i < activeIndex ? 'passed' : ''
          }`}
        >
          <button
            type="button"
            className="lyrics-line-main"
            onClick={() => onSeekLine(line)}
          >
            {line.text}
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
      ))}
    </div>
  )
})

/** Distraction-free lyric list used by the focus overlay. */
const FocusLyricsList = memo(function FocusLyricsList({
  lines,
  synced,
  offset = 0,
  onSeekLine,
}: {
  lines: LyricLine[]
  synced: boolean
  offset?: number
  onSeekLine: (line: LyricLine) => void
}) {
  const activeIndex = useActiveLyricIndex(lines, synced, offset)
  const activeRef = useRef<HTMLDivElement>(null)
  const lastIndexRef = useRef(-1)

  useEffect(() => {
    if (activeIndex < 0 || activeIndex === lastIndexRef.current) return
    lastIndexRef.current = activeIndex
    activeRef.current?.scrollIntoView({ block: 'center', behavior: 'auto' })
  }, [activeIndex])

  return (
    <>
      {lines.map((line, i) => (
        <div
          key={i}
          ref={i === activeIndex ? activeRef : undefined}
          className={`lyrics-line ${i === activeIndex ? 'active' : ''} ${
            synced && i < activeIndex ? 'passed' : ''
          }`}
          onClick={() => onSeekLine(line)}
        >
          {line.text}
        </div>
      ))}
    </>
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
}) {
  const time = usePlaybackTime()
  const [seekPreview, setSeekPreview] = useState<number | null>(null)

  const shownTime = seekPreview ?? time
  const seekMax =
    duration > 0 ? duration : Math.max(shownTime + 30, fallbackDuration, 1)
  const progress = seekMax > 0 ? (shownTime / seekMax) * 100 : 0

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
        <span>{formatTime(duration > 0 ? duration : seekMax)}</span>
      </div>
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
  const queueSource = usePlayerStore((s) => s.queueSource)
  const queueSourceLabel = usePlayerStore((s) => s.queueSourceLabel)
  const autoplay = usePlayerStore((s) => s.autoplay)

  const ensureLyrics = useEnrichmentStore((s) => s.ensureLyrics)
  const enrichmentEnabled = useEnrichmentStore((s) => s.enabled)
  const cached = useEnrichmentStore((s) => s.cache[song.id])
  const lyricsFollowPref = usePrefsStore((s) => s.lyricsFollow)
  const streamQuality = usePrefsStore((s) => s.streamQuality)
  const setStreamQuality = usePrefsStore((s) => s.setStreamQuality)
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

  const [lines, setLines] = useState<LyricLine[]>([])
  const [synced, setSynced] = useState(false)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [source, setSource] = useState<string | null>(null)
  const [matchHint, setMatchHint] = useState<string | null>(null)
  const [tab, setTab] = useState<NpTab>('lyrics')
  const [coverExpanded, setCoverExpanded] = useState(false)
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
  const [mobileSheet, setMobileSheet] = useState<MobileSheet>(null)
  const [sheetFull, setSheetFull] = useState(false)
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
    window.setTimeout(() => onClose(), 280)
  }, [closing, onClose])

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
  }, [song.id, lyricsFollowPref])

  // Load album for Album tab
  useEffect(() => {
    if (tab !== 'album' || !server || !song.albumId) return
    let cancelled = false
    setAlbumLoading(true)
    void getAlbum(server, song.albumId)
      .then((a) => {
        if (!cancelled) setAlbumDetail(a ?? null)
      })
      .catch(() => {
        if (!cancelled) setAlbumDetail(null)
      })
      .finally(() => {
        if (!cancelled) setAlbumLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [tab, server, song.albumId])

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

    const start = () => {
      const s = songRef.current
      if (cancelled || !s || s.id !== songId) return
      void fetchLyricsBackground({
        server,
        song: s,
        fetchExternal: enrichmentEnabled
          ? (sg) => ensureLyrics(sg)
          : undefined,
        maxAttempts: 3,
        timeoutMs: 10_000,
        signal: ac.signal,
      }).then(apply)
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
        if (lyricsFocus) setLyricsFocus(false)
        else if (coverExpanded) setCoverExpanded(false)
        else handleClose()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [handleClose, coverExpanded, lyricsFocus])

  const displayTitle = identity.title || song.title
  const displayArtist = identity.artist || song.artist || 'Unknown artist'
  const coverSource = cached?.cover?.source

  const copyLine = (line: LyricLine) => {
    const stamp =
      line.start != null ? `[${formatTime(line.start)}] ` : ''
    const text = `${stamp}${line.text}\n— ${displayTitle} · ${displayArtist}`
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

  const formatBadge = (() => {
    const br = song.bitRate
    const suf = (song.suffix || song.contentType || '').toLowerCase()
    if (suf.includes('flac') || song.contentType?.includes('flac')) {
      return br ? `FLAC · ${br} kbps` : 'FLAC'
    }
    if (suf.includes('alac') || suf.includes('aiff') || suf.includes('wav')) {
      return (song.suffix || 'Lossless').toUpperCase()
    }
    if (br && br >= 320) return `Hi-fi · ${br} kbps`
    if (br && br >= 192) return `Good · ${br} kbps`
    if (br) return `${br} kbps`
    return song.suffix?.toUpperCase() || 'Stream'
  })()

  return (
    <div
      className={`now-playing ${closing ? 'now-playing--closing' : 'now-playing--open'} ${
        lyricsFocus ? 'now-playing--lyrics-focus' : ''
      } ${isMobile ? 'now-playing--mobile' : 'now-playing--desktop'}`}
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
        <AudioVisualizer isPlaying={isPlaying} mode={visualizerMode} className="np-visualizer-canvas" />
        <div className="np-backdrop-veil" />
        {isPlaying && <div className="np-pulse" aria-hidden />}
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
          <div className="now-playing-heading">
            {sourceBadge}
          </div>
          <div className="now-playing-header-actions">
            <button
              type="button"
              className={`icon-btn ${liked ? 'liked' : ''}`}
              title={liked ? 'Unlike' : 'Like'}
              aria-label={liked ? 'Unlike' : 'Like'}
              onClick={() => void toggleLike(server, song).catch(() => {})}
            >
              <IconHeart size={18} filled={liked} />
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
          className={`now-playing-body now-playing-body--room ${
            isMobile ? 'now-playing-body--mobile' : ''
          }`}
        >
          <div className="now-playing-art-col">
            <button
              type="button"
              className={`now-playing-cover-btn ${disco ? 'np-disco' : ''}`}
              onClick={() => {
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
              }}
              title="Enlarge cover · double-tap to like"
            >
              <CoverArt
                song={song}
                id={song.coverArt || song.albumId}
                size={600}
                priority
                className="now-playing-cover"
                alt={song.album || displayTitle}
              />
              {disco && isPlaying && (
                <div className="np-eq-bars" aria-hidden>
                  <i />
                  <i />
                  <i />
                  <i />
                  <i />
                </div>
              )}
            </button>
            <h2 className="now-playing-title">
              {displayTitle}
              {explicit && <ExplicitBadge />}
            </h2>
            <p className="now-playing-artist">
              {song.artistId ? (
                <button
                  type="button"
                  className="linkish"
                  onClick={() => {
                    goToArtist(server, song.artistId)
                    handleClose()
                  }}
                >
                  {displayArtist}
                </button>
              ) : (
                displayArtist
              )}
            </p>
            {(identity.album || song.album) && (
              <p className="now-playing-album">
                {song.albumId ? (
                  <button
                    type="button"
                    className="linkish"
                    onClick={() => {
                      goToAlbum(server, song.albumId)
                      handleClose()
                    }}
                  >
                    {identity.album || song.album}
                    {song.year ? ` · ${song.year}` : ''}
                    {song.track != null ? ` · Track ${song.track}` : ''}
                  </button>
                ) : (
                  <>
                    {identity.album || song.album}
                    {song.year ? ` · ${song.year}` : ''}
                  </>
                )}
              </p>
            )}
            <div className="np-quality-row desktop-only">
              <span className="np-quality-badge">{formatBadge}</span>
              {coverSource && (
                <span className="enrichment-badge">
                  Art · {coverSource === 'itunes' ? 'Apple Music' : 'Deezer'}
                </span>
              )}
              <button
                type="button"
                className={`icon-btn touch-44 ${visualizerMode !== 'none' ? 'active' : ''}`}
                onClick={() => {
                  const modes: ('none' | 'bars' | 'wave' | 'aura')[] = ['bars', 'wave', 'aura', 'none']
                  const nextMode = modes[(modes.indexOf(visualizerMode) + 1) % modes.length]
                  setVisualizerMode(nextMode)
                }}
                title={`Visualizer mode: ${visualizerMode}`}
                aria-label="Visualizer mode"
              >
                <IconVisualizer size={18} />
              </button>
            </div>
            {/* Mobile: tiny quality pill opens More sheet */}
            <button
              type="button"
              className="np-quality-pill mobile-only"
              onClick={() => {
                setMoreOpen((s) => ({ ...s, details: true }))
                setMobileSheet('more')
                setSheetFull(false)
              }}
            >
              {formatBadge}
            </button>

            <NpProgress
              duration={duration}
              fallbackDuration={song.duration || 1}
              chapters={chapters}
              abA={abA}
              abB={abB}
              abOn={abOn}
              onSeek={onSeek}
              onSeekStart={onSeekStart}
              onSeekEnd={onSeekEnd}
            />

            <div className="now-playing-controls now-playing-controls--full">
              <button
                type="button"
                className={`icon-btn touch-44 ${shuffle ? 'active' : ''}`}
                onClick={toggleShuffle}
                aria-label="Shuffle"
                title="Shuffle"
              >
                <IconShuffle size={20} />
              </button>
              <button
                type="button"
                className="icon-btn touch-44"
                onClick={prev}
                aria-label="Previous"
              >
                <IconSkipBack size={26} />
              </button>
              <button
                type="button"
                className="icon-btn play-btn now-playing-play touch-44"
                onClick={onTogglePlay}
                aria-label={isPlaying ? 'Pause' : 'Play'}
              >
                {isPlaying ? <IconPause size={30} /> : <IconPlay size={30} />}
              </button>
              <button
                type="button"
                className="icon-btn touch-44"
                onClick={next}
                aria-label="Next"
              >
                <IconSkipForward size={26} />
              </button>
              <button
                type="button"
                className={`icon-btn touch-44 ${repeat !== 'off' ? 'active' : ''}`}
                onClick={cycleRepeat}
                aria-label={`Repeat ${repeat}`}
                title={`Repeat: ${repeat}`}
              >
                <IconRepeat size={20} />
                {repeat === 'one' && <span className="np-repeat-1">1</span>}
              </button>
            </div>

            {/* Mobile essentials only */}
            <div className="np-mobile-actions mobile-only">
              <button
                type="button"
                className={`icon-btn touch-44 ${liked ? 'liked' : ''}`}
                aria-label={liked ? 'Unlike' : 'Like'}
                onClick={() => void toggleLike(server, song).catch(() => {})}
              >
                <IconHeart size={22} filled={liked} />
              </button>
              <button
                type="button"
                className="icon-btn touch-44"
                aria-label="Up next"
                onClick={() => {
                  setMobileSheet('upnext')
                  setSheetFull(false)
                }}
              >
                <IconList size={22} />
              </button>
              <button
                type="button"
                className="icon-btn touch-44"
                aria-label="Lyrics"
                onClick={() => setLyricsFocus(true)}
              >
                <IconMic size={22} />
              </button>
              <button
                type="button"
                className="icon-btn touch-44"
                aria-label="More"
                onClick={() => {
                  setMobileSheet('more')
                  setSheetFull(false)
                }}
              >
                <IconMore size={22} />
              </button>
            </div>

            {/* Desktop quick actions */}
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
                  ['lyrics', 'Lyrics', IconMic],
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
                      <IconMic size={16} /> Lyrics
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
                    <span className="muted">{upNext.length} tracks</span>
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
                    {song.albumId && (
                      <button
                        type="button"
                        className="btn btn-ghost btn-sm"
                        onClick={() => {
                          goToAlbum(server, song.albumId)
                          handleClose()
                        }}
                      >
                        Open
                      </button>
                    )}
                  </div>
                  {!song.albumId ? (
                    <div className="empty lyrics-empty">No album linked</div>
                  ) : albumLoading ? (
                    <div className="loading">Loading album…</div>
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
                      {song.artistId && (
                        <div className="np-artist-trail">
                          <button
                            type="button"
                            className="btn btn-secondary btn-sm"
                            onClick={() => {
                              goToArtist(server, song.artistId)
                              handleClose()
                            }}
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
                      {song.artistId && (
                        <button
                          type="button"
                          className="np-action"
                          onClick={() => {
                            goToArtist(server, song.artistId)
                            handleClose()
                          }}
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
                        <dt>Quality</dt>
                        <dd>{formatBadge}</dd>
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
                      {qualityLabel(streamQuality)} · applies on next track load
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

      {/* Mobile sheets — Up next / More */}
      {isMobile && (
        <BottomSheet
          open={mobileSheet === 'upnext'}
          onClose={() => setMobileSheet(null)}
          title={`Up next · ${upNext.length}`}
          expanded={sheetFull}
          onToggleExpand={() => setSheetFull((v) => !v)}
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
                    title="Play next"
                    aria-label={`Play next: ${s.title}`}
                    onClick={() => playNext(s)}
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
                        {song.artistId && (
                          <button
                            type="button"
                            className="np-action touch-44"
                            onClick={() => {
                              goToArtist(server, song.artistId)
                              handleClose()
                            }}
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
                          <dt>Quality</dt>
                          <dd>{formatBadge}</dd>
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

      {lyricsFocus && (
        <div
          className="np-lyrics-focus"
          role="dialog"
          aria-label="Lyrics focus"
          onTouchStart={(e) => {
            touchStartX.current = e.touches[0]?.clientY ?? null
          }}
          onTouchEnd={(e) => {
            const start = touchStartX.current
            touchStartX.current = null
            if (start == null) return
            const end = e.changedTouches[0]?.clientY ?? start
            if (end - start > 90) setLyricsFocus(false)
          }}
        >
          <div className="np-lyrics-focus-bar">
            <button
              type="button"
              className="icon-btn touch-44"
              onClick={() => setLyricsFocus(false)}
              aria-label="Close lyrics"
            >
              <IconChevronLeft size={22} />
            </button>
            <span className="np-lyrics-focus-title">Lyrics</span>
            <button
              type="button"
              className="icon-btn touch-44"
              onClick={() => setLyricsFocus(false)}
              aria-label="Close"
            >
              <IconX size={22} />
            </button>
          </div>
          <div className="np-lyrics-focus-scroll">
            {loading && <div className="loading">Looking up lyrics…</div>}
            {error && !loading && <div className="empty">{error}</div>}
            <FocusLyricsList
              lines={lines}
              synced={synced}
              offset={lyricOffset}
              onSeekLine={seekToLine}
            />
          </div>
        </div>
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
              {explicit && <ExplicitBadge />}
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
    </div>
  )
}
