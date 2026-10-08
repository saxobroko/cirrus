import {
  memo,
  useCallback,
  useEffect,
  useRef,
  useState,
  type CSSProperties,
} from 'react'
import { useConfigStore } from '../stores/config'
import {
  consumeRestoredTime,
  shouldScrobble,
  usePlayerStore,
} from '../stores/player'
import { useEnrichmentStore } from '../stores/enrichment'
import {
  forgetTranscode,
  noteTranscodeStarted,
  prefetchStream,
  preloadTrackAudio,
  streamUrl,
  transcodeLikelyCached,
  coverArtUrl,
  musicDirectHeaders,
} from '../api/subsonic'
import { logPlayback } from '../lib/playback-log'
import { recheckLanRoutes } from '../lib/lan-route'
import { cachedCoverSrc } from '../lib/cover-cache'
import { isOffline, useNetworkStore } from '../lib/network'
import { isDownloaded, localTrackSrc, markLocalTrackBroken } from '../stores/downloads'
import { useToastStore } from '../stores/toast'
import { CoverArt } from './CoverArt'
import { ExplicitBadge } from './ExplicitBadge'
import { isExplicit } from '../lib/explicit'
import { formatTime } from '../lib/format'
import { prefetchLyrics } from '../lib/lyrics'
import { audioEngine } from '../lib/audio-engine'
import { replayGainLinear } from '../lib/replay-gain'
import {
  applyCoverPalette,
  coverBlobToDataUrl,
  extractCoverPalette,
  fetchCoverBlob,
} from '../lib/cover-theme'
import { pushWidgetArtwork } from '../lib/now-playing-widget'
import { isNativeShell } from '../lib/api-base'
import { EqualizerModal } from './EqualizerModal'
import {
  getClockTime,
  publishClock,
  startClock,
  usePlaybackTime,
} from '../lib/playback-clock'
import {
  bufferedAhead,
  waitForPlaybackReady,
} from '../lib/audio-buffer'
import { useLikedStore } from '../stores/liked'
import { applyAccent, usePrefsStore } from '../stores/prefs'
import {
  currentStreamContext,
  markRawFailed,
  playbackQuality,
  resolveStreamOpts,
} from '../lib/stream-playback'
import type { Song } from '../api/types'
import {
  initRendererOutput,
  isCasting,
  rendererSeek,
  rendererTime,
  useOutputStore,
} from '../lib/renderer-output'
import { initCastKeepalive } from '../lib/cast-keepalive'
import {
  IconPlay,
  IconPause,
  IconSkipBack,
  IconSkipForward,
  IconShuffle,
  IconRepeat,
  IconVolume,
  IconVolumeMute,
  IconQueue,
  IconMusic,
  IconHeart,
  IconRadio,
  IconEqualizer,
  IconSpeaker,
} from './Icons'
import { BottomSheet } from './BottomSheet'
import { OutputPicker } from './OutputPicker'
import { QueuePanel } from './QueuePanel'
import { NowPlaying } from './NowPlaying'

/**
 * Progress row. Split out of PlayerBar and subscribed to the clock directly
 * so a position tick repaints two labels and a slider instead of the whole
 * player (which owns the now-playing panel and the queue dock).
 */
const PlayerSeekBar = memo(function PlayerSeekBar({
  fallbackDuration,
  disabled,
  onScrub,
  onScrubStart,
  onScrubEnd,
}: {
  fallbackDuration: number
  disabled: boolean
  onScrub: (t: number) => void
  onScrubStart: () => void
  onScrubEnd: () => void
}) {
  const time = usePlaybackTime()
  const max = fallbackDuration > 0 ? fallbackDuration : Math.max(time, 1)
  const value = Number.isFinite(time) ? Math.min(time, max) : 0
  const progress = max > 0 ? (value / max) * 100 : 0

  return (
    <div className="player-progress">
      <span className="time">{formatTime(time)}</span>
      <input
        type="range"
        min={0}
        max={max}
        step={0.1}
        value={value}
        disabled={disabled}
        onPointerDown={onScrubStart}
        onPointerUp={onScrubEnd}
        onPointerCancel={onScrubEnd}
        onChange={(e) => onScrub(Number(e.target.value))}
        onInput={(e) => onScrub(Number((e.target as HTMLInputElement).value))}
        style={{ '--progress': `${progress}%` } as CSSProperties}
        aria-label="Seek"
      />
      <span className="time">{formatTime(fallbackDuration)}</span>
    </div>
  )
})

/** Same server origin and transcode settings (auth params may differ) */
function sameStream(a: string, b: string): boolean {
  try {
    const x = new URL(a)
    const y = new URL(b)
    return (
      x.origin === y.origin &&
      x.pathname === y.pathname &&
      x.searchParams.get('format') === y.searchParams.get('format') &&
      x.searchParams.get('maxBitRate') === y.searchParams.get('maxBitRate') &&
      x.searchParams.get('timeOffset') === y.searchParams.get('timeOffset')
    )
  } catch {
    return false
  }
}

/**
 * Transcodes stream chunked (no Content-Length), so WebKit can only seek
 * inside what it has already buffered — a freshly loaded element snaps any
 * seek back to 0. Those streams are repositioned with `timeOffset` instead.
 */
function seeksViaOffset(song: Song | null): boolean {
  if (!song) return false
  // Downloaded files are complete and range-served — the element seeks natively
  if (localTrackSrc(song.id)) return false
  return playbackQuality(
    song,
    usePrefsStore.getState().streamQuality,
    currentStreamContext(song.id),
  ).transcoded
}

function inRanges(ranges: TimeRanges, t: number): boolean {
  for (let i = 0; i < ranges.length; i++) {
    if (ranges.start(i) <= t && t <= ranges.end(i)) return true
  }
  return false
}

/**
 * Single <audio> element; src only changes when songId changes.
 * Mid-stream disconnects resume instead of skipping/restarting.
 */
export function PlayerBar() {
  const server = useConfigStore((s) => s.server)
  const audioRef = useRef<HTMLAudioElement>(null)
  const loadedSongIdRef = useRef<string | null>(null)
  const streamUrlRef = useRef<string | null>(null)
  const playGenerationRef = useRef(0)
  const lastSeekTokenRef = useRef(0)
  const draggingRef = useRef(false)
  /** Latest scrub position while dragging on a receiver (sent on release) */
  const pendingCastSeekRef = useRef<number | null>(null)
  const playLockRef = useRef(false)
  const recoverCountRef = useRef(0)
  /** When true, ignore the next audio 'pause' event (intentional stop / track change) */
  const intentionalPauseRef = useRef(false)
  /** Last known good position — restored if iOS resets currentTime on lock-screen play */
  const savedPosRef = useRef(0)
  /** Song id we last sent a now-playing report for, and when */
  const nowPlayingReportedRef = useRef<string | null>(null)
  const nowPlayingReportedAtRef = useRef(0)
  /** Playhead position at the last stream recovery — used to reset the retry budget */
  const lastRecoverPosRef = useRef(-1)
  /** Stall detector: last observed playhead + when it last moved */
  const stallRef = useRef({ time: -1, since: 0 })
  /** Element went into 'waiting' (buffer ran dry) — logged once it plays again */
  const waitingRef = useRef<{ songId: string | null; at: number; since: number } | null>(null)
  /** Latest recoverStream for the []-dep watchdog effect */
  const recoverStreamRef = useRef<(reason: string) => void>(() => {})
  /** Previous isPlaying, to detect a paused → playing edge */
  const wasPlayingRef = useRef(false)
  const mediaHandlersBoundRef = useRef(false)
  /** Track time at which the loaded stream begins (`timeOffset` restarts) */
  const baseOffsetRef = useRef(0)
  /** Bumped per src load so a stale loadedmetadata listener can't seek the new one */
  const loadTokenRef = useRef(0)
  /** Seek target held while dragging when it needs a stream restart */
  const pendingLocalSeekRef = useRef<number | null>(null)
  /** Latest startStreamAt for interval effects */
  const startStreamAtRef = useRef<
    (audio: HTMLAudioElement, t: number) => 'local' | 'cached' | 'live' | null
  >(() => null)
  /** Latest seekMedia for the []-dep effects */
  const seekMediaRef = useRef<(audio: HTMLAudioElement, t: number, fast?: boolean) => void>(
    () => {},
  )
  /** Song that couldn't load because we're offline and it isn't downloaded */
  const heldBackRef = useRef<string | null>(null)
  const [heldBackRetry, setHeldBackRetry] = useState(0)
  const offline = useNetworkStore((s) => s.offline)
  const [uiDuration, setUiDuration] = useState(0)
  const [eqOpen, setEqOpen] = useState(false)
  const [outputOpen, setOutputOpen] = useState(false)
  const streamQuality = usePrefsStore((s) => s.streamQuality)
  const losslessOnLan = usePrefsStore((s) => s.losslessOnLan)
  /** Audio is coming out of a DLNA receiver — local <audio> stays idle */
  const casting = useOutputStore((s) => Boolean(s.renderer))
  const keepAwake = usePrefsStore((s) => s.keepAwake)
  const eqEnabled = usePrefsStore((s) => s.eqEnabled)
  const dynamicTheme = usePrefsStore((s) => s.dynamicTheme)
  const accent = usePrefsStore((s) => s.accent)
  const wakeLockRef = useRef<{ release: () => Promise<void> } | null>(null)

  const queue = usePlayerStore((s) => s.queue)
  const queueIndex = usePlayerStore((s) => s.queueIndex)
  const isPlaying = usePlayerStore((s) => s.isPlaying)
  const volume = usePlayerStore((s) => s.volume)
  const muted = usePlayerStore((s) => s.muted)
  const shuffle = usePlayerStore((s) => s.shuffle)
  const repeat = usePlayerStore((s) => s.repeat)
  const seekToken = usePlayerStore((s) => s.seekToken)
  const nowPlayingOpen = usePlayerStore((s) => s.nowPlayingOpen)
  const queueOpen = usePlayerStore((s) => s.queueOpen)
  const setQueueOpen = usePlayerStore((s) => s.setQueueOpen)
  const toggleQueueOpen = usePlayerStore((s) => s.toggleQueueOpen)

  const storeTogglePlay = usePlayerStore((s) => s.togglePlay)
  const togglePlay = useCallback(() => {
    // Unlock AudioContext / media on the same user gesture as the tap
    audioEngine.unlockFromGesture()
    storeTogglePlay()
  }, [storeTogglePlay])
  const next = usePlayerStore((s) => s.next)
  const prev = usePlayerStore((s) => s.prev)
  const setCurrentTime = usePlayerStore((s) => s.setCurrentTime)
  const setDuration = usePlayerStore((s) => s.setDuration)
  const setVolume = usePlayerStore((s) => s.setVolume)
  const toggleMute = usePlayerStore((s) => s.toggleMute)
  const toggleShuffle = usePlayerStore((s) => s.toggleShuffle)
  const cycleRepeat = usePlayerStore((s) => s.cycleRepeat)
  const setPlaying = usePlayerStore((s) => s.setPlaying)
  const setNowPlayingOpen = usePlayerStore((s) => s.setNowPlayingOpen)
  const onEndedStore = usePlayerStore((s) => s.onEnded)
  const onPlayStart = usePlayerStore((s) => s.onPlayStart)

  const song = queue[queueIndex] ?? null
  const songId = song?.id ?? null
  const queueSource = usePlayerStore((s) => s.queueSource)
  const replayGainMode = usePrefsStore((s) => s.replayGainMode)
  const replayGainPreamp = usePrefsStore((s) => s.replayGainPreamp)
  const replayGainFallback = usePrefsStore((s) => s.replayGainFallback)
  const replayGain = replayGainLinear(
    song,
    { mode: replayGainMode, preampDb: replayGainPreamp, fallbackDb: replayGainFallback },
    { queue, queueIndex, shuffle, queueSource },
  )
  const [webAudioActive, setWebAudioActive] = useState(() => audioEngine.isGraphActive())
  const enrichmentEnabled = useEnrichmentStore((s) => s.enabled)
  const autoplay = usePlayerStore((s) => s.autoplay)
  const autoplayFilling = usePlayerStore((s) => s.autoplayFilling)
  const startAutoplay = usePlayerStore((s) => s.startAutoplay)
  const setAutoplay = usePlayerStore((s) => s.setAutoplay)
  const refillAutoplay = usePlayerStore((s) => s.refillAutoplay)
  const likedIds = useLikedStore((s) => s.ids)
  const toggleLike = useLikedStore((s) => s.toggle)
  const songLiked = song
    ? Boolean(likedIds[song.id]) || Boolean(song.starred)
    : false
  // Falls back to the enrichment match for libraries with no explicitStatus tag
  const enrichedCover = useEnrichmentStore((s) =>
    songId ? s.cache[songId]?.cover : undefined,
  )
  const songExplicit =
    isExplicit(song) || enrichedCover?.explicit === true

  const streamOpts = useCallback(
    (id?: string | null) => resolveStreamOpts(streamQuality, currentStreamContext(id)),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [streamQuality, losslessOnLan],
  )

  // Keep a stable ref to the current song so effects key off songId only —
  // the song OBJECT identity changes on every queue mutation (append/refill),
  // which used to cancel + restart these effects for the same track.
  const songRef = useRef(song)
  songRef.current = song

  // Enrichment ONLY after playback is healthy — never compete with first buffer
  useEffect(() => {
    if (!songId || !enrichmentEnabled) return
    const handle = window.setTimeout(() => {
      const s = songRef.current
      if (s) void useEnrichmentStore.getState().ensureCover(s).catch(() => {})
    }, 4000)
    return () => window.clearTimeout(handle)
  }, [songId, enrichmentEnabled])

  // Lyrics cache warm after first buffer settles (not 8s later — felt broken)
  useEffect(() => {
    if (!songId || !server || !enrichmentEnabled) return
    let idleId = 0
    const start = () => {
      const s = songRef.current
      if (!s || s.id !== songId) return
      prefetchLyrics({
        server,
        song: s,
        fetchExternal: (sg, sources) =>
          useEnrichmentStore.getState().ensureLyrics(sg, sources),
        timeoutMs: 10_000,
      })
    }
    const delay = window.setTimeout(() => {
      if (typeof requestIdleCallback === 'function') {
        idleId = requestIdleCallback(start, { timeout: 2500 }) as unknown as number
      } else {
        start()
      }
    }, 2500)
    return () => {
      window.clearTimeout(delay)
      if (idleId && typeof cancelIdleCallback === 'function') {
        cancelIdleCallback(idleId)
      }
    }
  }, [songId, server, enrichmentEnabled])

  // Warm the NEXT track once the current one is healthy — but only lightly
  // (metadata + small range, never a full second download that steals bandwidth).
  const warmedNextRef = useRef<string | null>(null)
  /** Next track whose server-side transcode we've already kicked off */
  const transcodeWarmedRef = useRef<string | null>(null)
  /**
   * Track that started on a live (still-transcoding) stream. WebKit can't
   * range-resume that response and keeps refetching it in the background,
   * which is audible as skipping — move it onto the cached file once ready.
   */
  const startedLiveRef = useRef<string | null>(null)
  useEffect(() => {
    if (!server) return
    const iv = window.setInterval(() => {
      const audio = audioRef.current
      if (!audio) return
      const st = usePlayerStore.getState()
      if (!st.isPlaying) return
      const dur = mediaDuration(audio)
      if (dur <= 0) return
      const ahead = bufferedAhead(audio)
      const remaining = dur - mediaTime(audio)

      const liveId = startedLiveRef.current
      if (
        liveId &&
        liveId === loadedSongIdRef.current &&
        !audio.paused &&
        !draggingRef.current &&
        remaining > 15 &&
        transcodeLikelyCached(liveId, streamOpts(liveId))
      ) {
        startedLiveRef.current = null
        const t = mediaTime(audio)
        const mode = startStreamAtRef.current(audio, t)
        logPlayback('cache-swap', { songId: liveId, at: Math.round(t * 10) / 10, mode })
        return
      }

      // Start the next track's transcode early (a 128KB request; the server
      // does the work) so it's cached by the time it plays — including a
      // track just added with Play Next, which may be skipped to any second.
      // Waits until the current track's own transcode has had time to finish.
      const upcoming = st.queue[st.queueIndex + 1]
      if (
        upcoming &&
        transcodeWarmedRef.current !== upcoming.id &&
        mediaTime(audio) >= 15 &&
        ahead >= 8 &&
        !isDownloaded(upcoming.id) &&
        !isOffline()
      ) {
        const opts = streamOpts(upcoming.id)
        transcodeWarmedRef.current = upcoming.id
        if (opts.maxBitRate) prefetchStream(server, upcoming.id, opts)
      }
      // Need a solid buffer on the current track first; prefer late warm-up
      // so we don't compete mid-track on slow links
      const healthy =
        (ahead >= 12 && remaining <= 60) || remaining <= 35
      if (!healthy) return
      const nextSong = st.queue[st.queueIndex + 1]
      if (!nextSong || warmedNextRef.current === nextSong.id) return
      if (isDownloaded(nextSong.id) || isOffline()) return
      warmedNextRef.current = nextSong.id
      const opts = streamOpts(nextSong.id)
      prefetchStream(server, nextSong.id, opts)
      preloadTrackAudio(server, nextSong.id, opts)
    }, 2500)
    return () => window.clearInterval(iv)
  }, [server, streamOpts])

  useEffect(() => {
    if (!server || !autoplay) return
    void refillAutoplay(server)
  }, [server, autoplay, queueIndex, queue.length, refillAutoplay])

  /**
   * Pause without triggering the "unexpected pause" auto-resume. The 'pause'
   * event is dispatched as a separate task, so the flag must outlive the
   * current microtask (a queueMicrotask reset cleared it too early).
   */
  const pauseIntentionally = useCallback((audio: HTMLAudioElement) => {
    if (audio.paused) return // no event will fire
    intentionalPauseRef.current = true
    audio.pause()
    window.setTimeout(() => {
      intentionalPauseRef.current = false
    }, 300)
  }, [])

  const safePlay = useCallback(
    async (audio: HTMLAudioElement, generation: number) => {
      if (playLockRef.current || isCasting()) return false
      playLockRef.current = true
      try {
        // Avoid stacking play() promises on the same element
        if (!audio.paused && !audio.ended) {
          return generation === playGenerationRef.current
        }
        await audio.play()
        if (generation !== playGenerationRef.current) {
          pauseIntentionally(audio)
          return false
        }
        if (!usePlayerStore.getState().isPlaying) {
          pauseIntentionally(audio)
          return false
        }
        return true
      } catch (err) {
        const name = err instanceof DOMException ? err.name : ''
        if (name === 'AbortError') return false
        if (generation === playGenerationRef.current) {
          // Don't flip to paused on transient errors — let recover handle it
          logPlayback('play-failed', {
            songId: loadedSongIdRef.current,
            error: name || (err instanceof Error ? err.message : String(err)),
          })
        }
        return false
      } finally {
        playLockRef.current = false
      }
    },
    [pauseIntentionally],
  )

  /** Position in the track (the element's clock starts at the stream offset) */
  const mediaTime = (audio: HTMLAudioElement) =>
    baseOffsetRef.current + (audio.currentTime || 0)

  const mediaDuration = (audio: HTMLAudioElement) =>
    Number.isFinite(audio.duration) && audio.duration > 0
      ? baseOffsetRef.current + audio.duration
      : songRef.current?.duration ?? 0

  const syncDuration = (audio: HTMLAudioElement) => {
    if (!Number.isFinite(audio.duration) || audio.duration <= 0) return
    const d = mediaDuration(audio)
    setUiDuration(d)
    setDuration(d)
  }

  /**
   * Once metadata arrives, land the playhead on track time `t`. If the server
   * ignored `timeOffset` (pass-through file, or no transcode support) it sent
   * the whole track — fall back to a normal seek on it.
   */
  const armStartPosition = (
    audio: HTMLAudioElement,
    t: number,
    onReady?: () => void,
    /** Full-track load that turned out to be a live (unseekable) transcode */
    onUnseekable?: () => void,
  ) => {
    const token = loadTokenRef.current
    const onMeta = () => {
      if (token !== loadTokenRef.current) return
      const offset = baseOffsetRef.current
      const full = songRef.current?.duration ?? 0
      if (offset && full > 0 && Number.isFinite(audio.duration) && audio.duration > full - offset / 2) {
        baseOffsetRef.current = 0
        syncDuration(audio)
      }
      const rel = t - baseOffsetRef.current
      if (onUnseekable && rel > 1 && !(Number.isFinite(audio.duration) && audio.duration > rel)) {
        onUnseekable()
        return
      }
      try {
        if (rel > 1) audio.currentTime = rel
      } catch {
        /* ignore */
      }
      onReady?.()
    }
    audio.addEventListener('loadedmetadata', onMeta, { once: true })
  }

  /**
   * Reload the current track's stream so playback continues from track time `t`.
   * A transcode the server has finished caching is reloaded whole and seeked
   * (byte-range resumable); otherwise a live transcode restarts at `t`.
   */
  const startStreamAt = (
    audio: HTMLAudioElement,
    t: number,
    forceLive = false,
  ): 'local' | 'cached' | 'live' | null => {
    const cfg = useConfigStore.getState().server
    const s = songRef.current
    if (!cfg || !s || loadedSongIdRef.current !== s.id) return null
    const local = localTrackSrc(s.id)
    const opts = streamOpts(s.id)
    const viaOffset = !local && t > 1 && seeksViaOffset(s)
    const fromCache = viaOffset && !forceLive && transcodeLikelyCached(s.id, opts)
    const offset = viaOffset && !fromCache ? Math.floor(t) : 0
    const fresh = local ?? streamUrl(cfg, s.id, { ...opts, timeOffset: offset })
    // Re-use the same stable stream URL (do not regenerate auth mid-play)
    // unless the route, format or offset changed
    const prev = streamUrlRef.current
    const src = !local && prev && sameStream(prev, fresh) ? prev : fresh
    streamUrlRef.current = src
    baseOffsetRef.current = offset
    loadTokenRef.current += 1
    stallRef.current = { time: -1, since: 0 }
    const generation = playGenerationRef.current
    // Assigning src aborts any in-flight play() (releases the play lock)
    audio.src = src
    audio.load()
    const songId = s.id
    armStartPosition(
      audio,
      t,
      () => {
        if (usePlayerStore.getState().isPlaying) void safePlay(audio, generation)
      },
      fromCache
        ? () => {
            forgetTranscode(songId, opts)
            logPlayback('cache-miss', { songId, at: Math.round(t) })
            startStreamAt(audio, t, true)
          }
        : undefined,
    )
    return local ? 'local' : fromCache ? 'cached' : 'live'
  }
  startStreamAtRef.current = startStreamAt

  /** Seek to track time `t`, restarting the stream when the element can't get there */
  const seekMedia = (audio: HTMLAudioElement, t: number, fast = false) => {
    const rel = t - baseOffsetRef.current
    const reachable =
      rel >= 0 &&
      (!seeksViaOffset(songRef.current) ||
        inRanges(audio.seekable, rel) ||
        inRanges(audio.buffered, rel))
    if (!reachable) {
      startStreamAt(audio, t)
      return
    }
    const el = audio as HTMLMediaElement & { fastSeek?: (time: number) => void }
    try {
      // FastSeek when available (snappier on long files)
      if (fast && typeof el.fastSeek === 'function') el.fastSeek(rel)
      else audio.currentTime = rel
    } catch {
      try {
        audio.currentTime = rel
      } catch {
        /* ignore */
      }
    }
  }
  seekMediaRef.current = seekMedia

  const recoverStream = useCallback(
    (reason: string) => {
      const audio = audioRef.current
      const cfg = useConfigStore.getState().server
      if (!audio || !cfg || !songId) return
      if (loadedSongIdRef.current !== songId) return
      if (recoverCountRef.current >= 2) {
        logPlayback('recover-gave-up', { songId, title: songRef.current?.title, reason })
        usePlayerStore.getState().next()
        return
      }
      recoverCountRef.current += 1
      const t = audio.currentTime
        ? mediaTime(audio)
        : savedPosRef.current || usePlayerStore.getState().currentTime || 0
      lastRecoverPosRef.current = t
      const mode = startStreamAt(audio, t)
      logPlayback('recover', {
        songId,
        title: songRef.current?.title,
        at: Math.round(t * 10) / 10,
        reason,
        attempt: recoverCountRef.current,
        mode,
      })
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [songId, safePlay, setPlaying, streamOpts],
  )
  recoverStreamRef.current = recoverStream

  // Position clock. Runs on a fixed interval rather than requestAnimationFrame:
  // rAF is tied to the compositor, so under render pressure the clock slowed
  // down with the frame rate and the lyric highlight fell behind the audio.
  // Publishing to the external clock store re-renders only the leaves that
  // display time — see lib/playback-clock.
  const lastPositionPushRef = useRef(0)
  const knownDurationRef = useRef(0)
  useEffect(() => {
    // Lock-screen scrubber, at most once a second
    const pushPosition = (t: number, d: number, rate: number) => {
      const now = Date.now()
      if (d <= 0 || now - lastPositionPushRef.current <= 1000) return
      lastPositionPushRef.current = now
      if (!('mediaSession' in navigator) || !('setPositionState' in navigator.mediaSession)) {
        return
      }
      try {
        navigator.mediaSession.setPositionState({
          duration: d,
          playbackRate: rate,
          position: Math.max(0, Math.min(t, d)),
        })
      } catch {
        /* ignore invalid state */
      }
    }
    return startClock(() => {
      if (draggingRef.current) return null
      if (isCasting()) {
        const t = rendererTime()
        const remote = useOutputStore.getState().remote
        const d = remote?.duration || songRef.current?.duration || 0
        if (d > 0 && d !== knownDurationRef.current) {
          knownDurationRef.current = d
          setUiDuration(d)
        }
        if (Math.abs(t - usePlayerStore.getState().currentTime) >= 0.75) setCurrentTime(t)
        pushPosition(t, d, 1)
        return t
      }
      const audio = audioRef.current
      if (!audio) return null
      const t = mediaTime(audio)
      // Chunked transcodes report Infinity — fall back to library metadata
      const d = mediaDuration(audio)

      if (t > 0.5) savedPosRef.current = t
      if (d > 0 && d !== knownDurationRef.current) {
        knownDurationRef.current = d
        setUiDuration(d)
      }

      // The zustand store only needs a coarse position (session restore,
      // A/B checks); keep it off the hot path.
      const st = usePlayerStore.getState()
      if (Math.abs(t - st.currentTime) >= 0.75) setCurrentTime(t)

      // Count the play once enough of it has been heard (not only on 'ended',
      // which skipped tracks never reach).
      if (!st.scrobbled && !audio.paused && shouldScrobble(t, d)) {
        st.submitScrobble(useConfigStore.getState().server)
      }

      // Playback has moved well past the last recovery → stream is healthy
      // again, give future hiccups a fresh retry budget.
      if (
        recoverCountRef.current > 0 &&
        !audio.paused &&
        t - lastRecoverPosRef.current > 8
      ) {
        recoverCountRef.current = 0
      }

      pushPosition(t, d, audio.playbackRate || 1)

      return t
    })
  }, [setCurrentTime])

  // Load track ONLY when song id changes (never on play/pause)
  useEffect(() => {
    const audio = audioRef.current
    const cfg = useConfigStore.getState().server
    if (!audio) return

    if (!cfg || !songId || casting) {
      loadedSongIdRef.current = null
      streamUrlRef.current = null
      baseOffsetRef.current = 0
      loadTokenRef.current += 1
      pauseIntentionally(audio)
      audio.removeAttribute('src')
      audio.load()
      savedPosRef.current = 0
      if (casting) return
      publishClock(0)
      knownDurationRef.current = 0
      setUiDuration(0)
      return
    }

    // Already loaded this track — do not touch src (prevents mid-song restarts)
    if (loadedSongIdRef.current === songId && streamUrlRef.current) {
      return
    }

    const local = localTrackSrc(songId)
    if (!local && offline) {
      loadedSongIdRef.current = null
      streamUrlRef.current = null
      const st = usePlayerStore.getState()
      // Paused (e.g. restored session): wait until play is pressed
      heldBackRef.current = songId
      if (!st.isPlaying) return
      // Can't stream: move on to the next downloaded track in the queue
      const q = st.queue
      let target = -1
      for (let k = 1; k < q.length; k++) {
        const idx = (st.queueIndex + k) % q.length
        if (isDownloaded(q[idx].id)) {
          target = idx
          break
        }
      }
      if (target >= 0 && target !== st.queueIndex) {
        usePlayerStore.setState({
          queueIndex: target,
          currentTime: 0,
          duration: q[target].duration ?? 0,
          scrobbled: false,
        })
        useToastStore.getState().show("Offline — skipped songs that aren't downloaded")
      } else {
        pauseIntentionally(audio)
        setPlaying(false)
        useToastStore.getState().show("You're offline and this song isn't downloaded")
      }
      return
    }

    heldBackRef.current = null
    const generation = ++playGenerationRef.current
    const prevSongId = loadedSongIdRef.current
    const prevAt = savedPosRef.current
    loadedSongIdRef.current = songId
    lastSeekTokenRef.current = usePlayerStore.getState().seekToken
    recoverCountRef.current = 0
    lastRecoverPosRef.current = -1
    stallRef.current = { time: -1, since: 0 }
    savedPosRef.current = 0
    pendingLocalSeekRef.current = null

    // Reload restore: put the needle back where the last session left off
    const resumeAt = consumeRestoredTime(songId)
    const startAt = resumeAt && resumeAt > 3 ? resumeAt : 0
    const offset =
      !local && startAt && seeksViaOffset(songRef.current) ? Math.floor(startAt) : 0

    const opts = streamOpts(songId)
    const src = local ?? streamUrl(cfg, songId, { ...opts, timeOffset: offset })
    const warm = !local && Boolean(opts.maxBitRate) && transcodeLikelyCached(songId, opts)
    if (!local && !offset && opts.maxBitRate) noteTranscodeStarted(songId, opts)
    startedLiveRef.current = !local && !offset && opts.maxBitRate && !warm ? songId : null
    logPlayback('track-load', {
      songId,
      title: songRef.current?.title,
      artist: songRef.current?.artist,
      source: local ? 'download' : opts.format === 'raw' ? 'raw' : `${opts.format}-${opts.maxBitRate}`,
      warm,
      startAt: Math.round(startAt),
      prevSongId,
      prevAt: prevSongId ? Math.round(prevAt) : undefined,
    })
    streamUrlRef.current = src
    baseOffsetRef.current = offset
    loadTokenRef.current += 1
    warmedNextRef.current = null

    // NOTE: no prefetchStream here — the <audio> element is about to request
    // this exact URL itself. A parallel range fetch doubled server load
    // (a second transcode/read of the same track) at the worst moment.

    pauseIntentionally(audio)
    audio.preload = 'auto'
    // Avoid double-load thrash: set src then load once
    if (audio.src !== src) {
      audio.src = src
    }
    audio.load()

    if (startAt) {
      savedPosRef.current = startAt
      publishClock(startAt)
      setCurrentTime(startAt)
      armStartPosition(audio, startAt)
    } else {
      publishClock(0)
      setCurrentTime(0)
    }

    const ac = new AbortController()
    let playStarted = false

    // Wait for a usable buffer, then play. Don't over-wait (feels laggy) but
    // give FLAC enough headroom so we don't start and immediately rebuffer.
    const tryPlay = () => {
      if (playStarted) return
      if (generation !== playGenerationRef.current) return
      if (!usePlayerStore.getState().isPlaying) return
      playStarted = true
      void waitForPlaybackReady(audio, {
        minAhead: opts.maxBitRate ? 0.7 : 1.2,
        timeoutMs: opts.maxBitRate ? 2500 : 4000,
        signal: ac.signal,
      }).then(() => {
        if (generation !== playGenerationRef.current) return
        if (!usePlayerStore.getState().isPlaying) return
        // Now-playing / history are reported from the element's 'playing'
        // event, which fires no matter which code path started playback.
        void safePlay(audio, generation)
      })
    }

    audio.addEventListener('loadeddata', tryPlay, { once: true })
    audio.addEventListener('canplay', tryPlay, { once: true })
    if (audio.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA) {
      tryPlay()
    }

    return () => {
      ac.abort()
    }
    // Intentionally only songId — quality changes apply on next track.
    // `offline` / `heldBackRetry` re-run it for a track held back while offline.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    songId,
    casting,
    offline,
    heldBackRetry,
    safePlay,
    pauseIntentionally,
    setCurrentTime,
    streamOpts,
  ])

  // Play pressed on a track that was held back while offline — try it again
  useEffect(() => {
    if (isPlaying && heldBackRef.current && heldBackRef.current === songId) {
      setHeldBackRetry((n) => n + 1)
    }
  }, [isPlaying, songId])

  /**
   * Server-side "now playing" + local history. Driven by the 'playing' event
   * so it covers every start path (buffer-ready play, tap after paused load,
   * lock-screen resume, stream recovery). Re-sent on resume after a pause so
   * Navidrome's entry doesn't expire while the track is still going.
   */
  const handlePlaying = useCallback(() => {
    const waited = waitingRef.current
    waitingRef.current = null
    if (waited && waited.songId === loadedSongIdRef.current) {
      const ms = Date.now() - waited.since
      if (ms >= 1000) {
        logPlayback('buffer-wait', { songId: waited.songId, at: Math.round(waited.at), ms })
      }
    }
    const cfg = useConfigStore.getState().server
    const st = usePlayerStore.getState()
    const current = st.queue[st.queueIndex]
    if (!current || loadedSongIdRef.current !== current.id) return
    const now = Date.now()
    if (nowPlayingReportedRef.current !== current.id) {
      nowPlayingReportedRef.current = current.id
      nowPlayingReportedAtRef.current = now
      onPlayStart(cfg)
      return
    }
    // Same track resuming (pause → play, rebuffer) — keep server entry fresh
    if (now - nowPlayingReportedAtRef.current > 30_000) {
      nowPlayingReportedAtRef.current = now
      st.reportNowPlaying(cfg)
    }
  }, [onPlayStart])

  // Hard restart only when seekToken bumps (user prev / re-tap same song)
  useEffect(() => {
    const audio = audioRef.current
    if (!audio || !songId || casting) return
    if (seekToken === lastSeekTokenRef.current) return
    if (loadedSongIdRef.current !== songId) return
    lastSeekTokenRef.current = seekToken

    seekMediaRef.current(audio, 0)
    publishClock(0)
    setCurrentTime(0)
    if (usePlayerStore.getState().isPlaying) {
      void safePlay(audio, playGenerationRef.current)
    }
  }, [seekToken, songId, casting, safePlay, setCurrentTime])

  // Play / pause intent
  useEffect(() => {
    const audio = audioRef.current
    if (!audio || !songId || casting) return
    if (loadedSongIdRef.current !== songId) return
    const generation = playGenerationRef.current
    const resumed = isPlaying && !wasPlayingRef.current
    wasPlayingRef.current = isPlaying
    if (isPlaying) {
      // An explicit play (tap, lock screen, remote) is a fresh start — give
      // the stream a new retry budget instead of inheriting an exhausted one.
      if (resumed) recoverCountRef.current = 0
      // The element died (network error, exhausted retries) — play() on it
      // would just fail again, reload the stream instead.
      if (audio.error) {
        recoverStream(`play on errored element (code ${audio.error.code})`)
        return
      }
      if (audio.paused) void safePlay(audio, generation)
    } else if (!audio.paused) {
      pauseIntentionally(audio)
    }
  }, [isPlaying, songId, casting, safePlay, pauseIntentionally, recoverStream])

  useEffect(() => {
    initRendererOutput()
    initCastKeepalive()
  }, [])

  useEffect(
    () => audioEngine.onGraphChange(() => setWebAudioActive(audioEngine.isGraphActive())),
    [],
  )

  // Volume + iOS background-friendly attributes
  useEffect(() => {
    const audio = audioRef.current
    if (!audio) return
    const base = muted ? 0 : volume
    audioEngine.setReplayGain(webAudioActive ? replayGain : 1)
    audio.volume = webAudioActive ? base : Math.max(0, Math.min(1, base * replayGain))
    audio.setAttribute('playsinline', 'true')
    audio.setAttribute('webkit-playsinline', 'true')
    audio.setAttribute('x-webkit-airplay', 'allow')
  }, [volume, muted, replayGain, webAudioActive])

  // Global keyboard bridge: arrow seek + queue toggle come from App shortcuts
  useEffect(() => {
    const onSeekBy = (e: Event) => {
      const audio = audioRef.current
      const delta = Number((e as CustomEvent).detail) || 0
      if (isCasting() && delta) {
        rendererSeek(Math.max(0, rendererTime() + delta))
        return
      }
      if (!audio || !delta) return
      const max = mediaDuration(audio) || Infinity
      const t = Math.max(0, Math.min(mediaTime(audio) + delta, max))
      seekMediaRef.current(audio, t)
      savedPosRef.current = t
      publishClock(t)
      setCurrentTime(t)
    }
    const onToggleQueue = () => toggleQueueOpen()
    window.addEventListener('cirrus:seek-by', onSeekBy)
    window.addEventListener('cirrus:toggle-queue', onToggleQueue)
    return () => {
      window.removeEventListener('cirrus:seek-by', onSeekBy)
      window.removeEventListener('cirrus:toggle-queue', onToggleQueue)
    }
  }, [setCurrentTime, toggleQueueOpen])

  // Per-track ambient tint — either cover-derived (dynamic theme) or a
  // deterministic hue from the song id for the aurora wash.
  useEffect(() => {
    const root = document.documentElement
    if (!songId) {
      root.style.setProperty('--tint-h', '0')
      if (dynamicTheme) {
        applyCoverPalette(null)
        applyAccent(accent)
      }
      return
    }

    if (!dynamicTheme) {
      applyCoverPalette(null)
      applyAccent(accent)
      let h = 0
      for (let i = 0; i < songId.length; i++) {
        h = (h * 31 + songId.charCodeAt(i)) >>> 0
      }
      root.style.setProperty('--tint-h', String(h % 360))
      return
    }

    const cfg = useConfigStore.getState().server
    const coverId = song?.coverArt || song?.albumId
    if (!cfg || !coverId) {
      applyCoverPalette(null)
      applyAccent(accent)
      return
    }

    let cancelled = false
    const url = cachedCoverSrc(coverId, 200) ?? coverArtUrl(cfg, coverId, 200)
    if (!url) {
      applyCoverPalette(null)
      applyAccent(accent)
      return
    }
    void extractCoverPalette(url).then((palette) => {
      if (cancelled) return
      if (palette) {
        applyCoverPalette(palette)
      } else {
        applyCoverPalette(null)
        applyAccent(accent)
      }
    })

    return () => {
      cancelled = true
    }
  }, [songId, song?.coverArt, song?.albumId, dynamicTheme, accent])

  // Optional Wake Lock while playing
  useEffect(() => {
    let cancelled = false
    const release = async () => {
      try {
        await wakeLockRef.current?.release()
      } catch {
        /* ignore */
      }
      wakeLockRef.current = null
    }
    const request = async () => {
      if (!keepAwake || !isPlaying) {
        await release()
        return
      }
      const wl = (
        navigator as Navigator & {
          wakeLock?: { request: (t: 'screen') => Promise<{ release: () => Promise<void> }> }
        }
      ).wakeLock
      if (!wl) return
      try {
        const lock = await wl.request('screen')
        if (cancelled) {
          await lock.release()
          return
        }
        wakeLockRef.current = lock
      } catch {
        /* unsupported / denied */
      }
    }
    void request()
    return () => {
      cancelled = true
      void release()
    }
  }, [keepAwake, isPlaying])

  // Keep playing when screen locks / app backgrounds (don't treat hide as pause)
  useEffect(() => {
    const restorePositionIfReset = (audio: HTMLAudioElement) => {
      const saved = savedPosRef.current
      if (audio.currentTime < 0.75 && saved - mediaTime(audio) > 1.5) {
        seekMediaRef.current(audio, saved)
      }
    }

    const resumeIfNeeded = () => {
      const audio = audioRef.current
      if (!audio || isCasting()) return
      if (!usePlayerStore.getState().isPlaying) return
      restorePositionIfReset(audio)
      // If load never finished while backgrounded, nudge load+play
      if (audio.readyState < 2 && streamUrlRef.current) {
        audio.load()
        audio.addEventListener(
          'loadeddata',
          () => {
            restorePositionIfReset(audio)
            if (usePlayerStore.getState().isPlaying) {
              void audio.play().catch(() => {})
            }
          },
          { once: true },
        )
        return
      }
      if (audio.paused && !audio.ended) {
        void audio.play().catch(() => {})
      }
    }

    const onVisibility = () => {
      if (document.visibilityState === 'visible') resumeIfNeeded()
    }
    const onPageShow = () => resumeIfNeeded()

    // Unexpected pause while foregrounded (layout thrash) — don't fight lock screen
    const onAudioPause = () => {
      if (intentionalPauseRef.current || isCasting()) return
      const audio = audioRef.current
      if (!audio) return
      if (!usePlayerStore.getState().isPlaying) return
      if (document.visibilityState === 'hidden') return
      window.setTimeout(() => {
        if (intentionalPauseRef.current) return
        if (!usePlayerStore.getState().isPlaying) return
        if (audio.paused && !audio.ended && loadedSongIdRef.current) {
          restorePositionIfReset(audio)
          void audio.play().catch(() => {})
        }
      }, 120)
    }

    const audio = audioRef.current
    audio?.addEventListener('pause', onAudioPause)
    document.addEventListener('visibilitychange', onVisibility)
    window.addEventListener('pageshow', onPageShow)
    window.addEventListener('focus', resumeIfNeeded)

    // Gentle watchdog. Resuming a paused element is foreground-only so a
    // lock-screen pause stays paused; a frozen playhead is fixed either way
    // (the screen is usually off when listening at work).
    const STALL_MS = 10_000
    const watchdog = window.setInterval(() => {
      const hidden = document.visibilityState === 'hidden'
      const a = audioRef.current
      if (!a || isCasting()) return
      if (!usePlayerStore.getState().isPlaying) {
        stallRef.current = { time: -1, since: 0 }
        return
      }
      if (!hidden) {
        // Errored element: play() can never succeed, reload the stream instead
        if (a.error && loadedSongIdRef.current) {
          recoverStreamRef.current(`watchdog: errored element (code ${a.error.code})`)
          return
        }
        if (a.paused && !a.ended && a.readyState >= 2) {
          restorePositionIfReset(a)
          void a.play().catch(() => {})
          return
        }
      }
      // "Playing" but the playhead isn't moving: iOS tends to do this after a
      // pause/resume on a transcoded stream (range request the server can't
      // honour) — no error, play() pending forever, nothing to retry on.
      if (!a.paused && !a.ended && !draggingRef.current) {
        const now = Date.now()
        const s = stallRef.current
        if (Math.abs(a.currentTime - s.time) > 0.05) {
          stallRef.current = { time: a.currentTime, since: now }
        } else if (s.since && now - s.since > STALL_MS) {
          stallRef.current = { time: -1, since: 0 }
          recoverStreamRef.current(`playhead frozen ${STALL_MS / 1000}s`)
        }
      }
    }, 3000)

    return () => {
      audio?.removeEventListener('pause', onAudioPause)
      document.removeEventListener('visibilitychange', onVisibility)
      window.removeEventListener('pageshow', onPageShow)
      window.removeEventListener('focus', resumeIfNeeded)
      window.clearInterval(watchdog)
    }
  }, [])

  // Media Session — bind handlers ONCE; only update metadata/state when song changes
  // Re-binding play/pause on every isPlaying flip makes iOS jump to t=0.
  useEffect(() => {
    if (!('mediaSession' in navigator)) return

    if (!mediaHandlersBoundRef.current) {
      mediaHandlersBoundRef.current = true

      navigator.mediaSession.setActionHandler('play', () => {
        const a = audioRef.current
        setPlaying(true)
        if (!a || isCasting()) return
        // Restore position if iOS reset the element to 0
        const saved = savedPosRef.current
        if (a.currentTime < 0.75 && saved - mediaTime(a) > 1.5) {
          seekMediaRef.current(a, saved)
        }
        void a.play().catch(() => {})
      })

      navigator.mediaSession.setActionHandler('pause', () => {
        setPlaying(false)
        const a = audioRef.current
        if (a) {
          savedPosRef.current = a.currentTime ? mediaTime(a) : savedPosRef.current
          pauseIntentionally(a)
        }
      })

      navigator.mediaSession.setActionHandler('previoustrack', () => {
        usePlayerStore.getState().prev()
      })
      navigator.mediaSession.setActionHandler('nexttrack', () => {
        usePlayerStore.getState().next()
      })

      try {
        navigator.mediaSession.setActionHandler('seekto', (details) => {
          if (details.seekTime == null) return
          if (isCasting()) {
            rendererSeek(Math.max(0, details.seekTime))
            return
          }
          const a = audioRef.current
          if (!a) return
          seekMediaRef.current(a, details.seekTime)
          savedPosRef.current = details.seekTime
          setCurrentTime(details.seekTime)
          publishClock(details.seekTime)
        })
      } catch {
        /* older browsers */
      }

      // iOS lock screen shows ±10s instead of prev/next whenever seek handlers exist.
      const isIOSWebKit =
        isNativeShell() ||
        /iPhone|iPad|iPod/.test(navigator.userAgent) ||
        (navigator.userAgent.includes('Macintosh') && navigator.maxTouchPoints > 1)
      if (isIOSWebKit) {
        try {
          navigator.mediaSession.setActionHandler('seekbackward', null)
          navigator.mediaSession.setActionHandler('seekforward', null)
        } catch {
          /* ignore */
        }
      } else {
        try {
          navigator.mediaSession.setActionHandler('seekbackward', (d) => {
            if (isCasting()) {
              rendererSeek(Math.max(0, rendererTime() - (d.seekOffset || 10)))
              return
            }
            const a = audioRef.current
            if (!a) return
            const nextT = Math.max(0, mediaTime(a) - (d.seekOffset || 10))
            seekMediaRef.current(a, nextT)
            savedPosRef.current = nextT
            setCurrentTime(nextT)
          })
          navigator.mediaSession.setActionHandler('seekforward', (d) => {
            if (isCasting()) {
              rendererSeek(rendererTime() + (d.seekOffset || 10))
              return
            }
            const a = audioRef.current
            if (!a) return
            const nextT = Math.min(mediaDuration(a) || 1e9, mediaTime(a) + (d.seekOffset || 10))
            seekMediaRef.current(a, nextT)
            savedPosRef.current = nextT
            setCurrentTime(nextT)
          })
        } catch {
          /* ignore */
        }
      }
    }

    return () => {
      /* keep handlers for app lifetime — do not null them on re-render */
    }
  }, [setPlaying, setCurrentTime, pauseIntentionally])

  // Media Session metadata (artwork) — only refetch when the track changes.
  // Artwork must be a data URL on iOS: lock screen can't auth-fetch Subsonic/CF covers.
  useEffect(() => {
    if (!('mediaSession' in navigator) || !song) return
    let cancelled = false

    const setMeta = (artwork?: MediaMetadataInit['artwork']) => {
      if (cancelled) return
      navigator.mediaSession.metadata = new MediaMetadata({
        title: song.title,
        artist: song.artist || 'Unknown artist',
        album: song.album || '',
        artwork,
      })
    }

    setMeta()

    const cfg = useConfigStore.getState().server
    const coverId = song.coverArt || song.albumId
    const enriched = useEnrichmentStore.getState().cache[song.id]?.cover?.url
    const remote =
      cachedCoverSrc(coverId, 600) ||
      (cfg && coverId ? coverArtUrl(cfg, coverId, 600) : null) ||
      enriched ||
      null
    if (!remote) return

    const cfHeaders = cfg ? musicDirectHeaders(cfg) : undefined

    void (async () => {
      try {
        if (isNativeShell()) {
          const blob = await fetchCoverBlob(remote, cfHeaders)
          const src = await coverBlobToDataUrl(blob)
          if (cancelled) return
          pushWidgetArtwork(song.id, src)
          const type = blob.type || 'image/jpeg'
          setMeta([
            { src, sizes: '512x512', type },
            { src, sizes: '256x256', type },
          ])
        } else {
          setMeta([
            { src: remote, sizes: '96x96', type: 'image/jpeg' },
            { src: remote, sizes: '256x256', type: 'image/jpeg' },
            { src: remote, sizes: '512x512', type: 'image/jpeg' },
          ])
        }
      } catch {
        /* keep title/artist without art */
      }
    })()

    return () => {
      cancelled = true
    }
  }, [song])

  useEffect(() => {
    if (!('mediaSession' in navigator)) return
    navigator.mediaSession.playbackState = isPlaying ? 'playing' : 'paused'
  }, [isPlaying])

  const handleEnded = () => {
    const audio = audioRef.current
    const expected =
      (song?.duration && song.duration > 0 ? song.duration : uiDuration) || 0
    const pos = audio ? mediaTime(audio) : getClockTime()

    // Early "ended" (proxy drop / network) — resume instead of restarting queue
    if (expected > 20 && pos > 2 && pos < expected * 0.88) {
      recoverStream(`early ended (expected ${expected.toFixed(0)}s)`)
      return
    }

    if (usePlayerStore.getState().repeat === 'one' && audio) {
      // Each loop is its own play: count this one, arm the next
      usePlayerStore.getState().submitScrobble(server)
      usePlayerStore.setState({ scrobbled: false })
      seekMedia(audio, 0)
      publishClock(0)
      setCurrentTime(0)
      setPlaying(true)
      void safePlay(audio, playGenerationRef.current)
      return
    }
    onEndedStore(server)
  }

  const handleError = () => {
    const audio = audioRef.current
    if (!audio || !songId) return
    // Original file the device can't decode (e.g. odd FLAC on iOS) → MP3 for this track
    const code = audio.error?.code
    const decodeFailed =
      code === MediaError.MEDIA_ERR_DECODE || code === MediaError.MEDIA_ERR_SRC_NOT_SUPPORTED
    if (decodeFailed && streamUrlRef.current?.includes('format=raw')) {
      markRawFailed(songId)
      recoverStream(`raw decode failed (code ${code})`)
      return
    }
    // Downloaded file that won't play (corrupt / unsupported codec) → stream it
    const playingLocal = Boolean(streamUrlRef.current && !/^https?:/i.test(streamUrlRef.current))
    if (playingLocal) {
      markLocalTrackBroken(songId)
      if (!isOffline()) {
        recoverStream(`downloaded file failed (code ${code})`)
        return
      }
    }
    // Offline and the stream dropped: carry on with the next downloaded track
    if (isOffline() && usePlayerStore.getState().isPlaying) {
      usePlayerStore.getState().next()
      return
    }
    // Keep trying while backgrounded — iOS often errors mid-buffer then recovers
    if (usePlayerStore.getState().isPlaying) {
      // Defer slightly so we don't fight a transient network blip; re-probe
      // LAN so a dropped home network recovers over WAN
      window.setTimeout(() => {
        void recheckLanRoutes().then(() => {
          if (!usePlayerStore.getState().isPlaying) return
          if (loadedSongIdRef.current !== songId) return
          recoverStream(`media error (code ${code})`)
        })
      }, document.visibilityState === 'hidden' ? 400 : 150)
      return
    }
    setPlaying(false)
  }

  const displayDuration = uiDuration || song?.duration || 0

  // NOTE: mediaSession.setPositionState is pushed from the clock tick rather
  // than an effect keyed on position — as an effect it re-ran on every tick.

  const scrub = useCallback(
    (t: number, opts?: { dragging?: boolean }) => {
      if (isCasting()) {
        // Dragging would flood the receiver — seek once on release
        if (opts?.dragging || draggingRef.current) {
          draggingRef.current = true
          pendingCastSeekRef.current = t
          publishClock(t)
          return
        }
        rendererSeek(Math.max(0, Number(t) || 0))
        return
      }
      const audio = audioRef.current
      if (!audio) return
      // Prefer live element duration; fall back to song metadata
      const mediaDur = Number.isFinite(audio.duration) && audio.duration > 0
        ? mediaDuration(audio)
        : 0
      const max =
        mediaDur ||
        displayDuration ||
        (song?.duration && song.duration > 0 ? song.duration : 0) ||
        t
      const clamped = Math.max(0, Math.min(Number(t) || 0, max > 0 ? max : Number(t) || 0))
      if (opts?.dragging) draggingRef.current = true
      const rel = clamped - baseOffsetRef.current
      const needsRestart =
        seeksViaOffset(songRef.current) &&
        (rel < 0 || !(inRanges(audio.seekable, rel) || inRanges(audio.buffered, rel)))
      if (needsRestart && draggingRef.current) {
        // Restarting the transcode on every drag tick would thrash the server
        pendingLocalSeekRef.current = clamped
      } else {
        pendingLocalSeekRef.current = null
        seekMediaRef.current(audio, clamped, true)
      }
      savedPosRef.current = clamped
      publishClock(clamped)
      setCurrentTime(clamped)
      // If paused mid-buffer after seek, nudge play when user intends playing
      if (
        usePlayerStore.getState().isPlaying &&
        audio.paused &&
        !audio.ended
      ) {
        void audio.play().catch(() => {})
      }
    },
    [displayDuration, song?.duration, setCurrentTime],
  )

  const startScrub = useCallback(() => {
    draggingRef.current = true
  }, [])

  const endScrub = useCallback(() => {
    draggingRef.current = false
    const pending = pendingCastSeekRef.current
    pendingCastSeekRef.current = null
    if (pending != null && isCasting()) rendererSeek(pending)
    const local = pendingLocalSeekRef.current
    pendingLocalSeekRef.current = null
    const audio = audioRef.current
    if (local != null && audio && !isCasting()) seekMediaRef.current(audio, local)
  }, [])

  const scrubDragging = useCallback(
    (t: number) => scrub(t, { dragging: true }),
    [scrub],
  )

  return (
    <>
      <audio
        ref={audioRef}
        preload="auto"
        playsInline
        onPlay={(e) => audioEngine.attach(e.currentTarget)}
        onPlaying={handlePlaying}
        onDurationChange={(e) => syncDuration(e.currentTarget)}
        onLoadedMetadata={(e) => {
          audioEngine.attach(e.currentTarget)
          syncDuration(e.currentTarget)
        }}
        onWaiting={(e) => {
          if (waitingRef.current || e.currentTarget.paused) return
          waitingRef.current = {
            songId: loadedSongIdRef.current,
            at: mediaTime(e.currentTarget),
            since: Date.now(),
          }
        }}
        onEnded={handleEnded}
        onError={handleError}
        onStalled={() => {
          /* browser will retry; avoid tearing down src */
        }}
      />

      {eqOpen && <EqualizerModal onClose={() => setEqOpen(false)} />}
      <BottomSheet open={outputOpen} onClose={() => setOutputOpen(false)} title="Play on">
        <OutputPicker onDone={() => setOutputOpen(false)} />
      </BottomSheet>
      {queueOpen && <QueuePanel onClose={() => setQueueOpen(false)} />}
      {nowPlayingOpen && song && (
        <NowPlaying
          song={song}
          isPlaying={isPlaying}
          duration={
            displayDuration > 0
              ? displayDuration
              : song.duration && song.duration > 0
                ? song.duration
                : 0
          }
          onClose={() => setNowPlayingOpen(false)}
          onTogglePlay={togglePlay}
          onSeek={(t) => scrub(t)}
          onSeekStart={() => {
            draggingRef.current = true
          }}
          onSeekEnd={endScrub}
        />
      )}

      <footer className={`player-bar ${song ? 'has-track' : ''}`}>
        <div className="player-track">
          {song ? (
            <button
              type="button"
              className="player-track-btn"
              onClick={() => setNowPlayingOpen(true)}
              title="Open now playing"
            >
              <CoverArt
                song={song}
                id={song.coverArt || song.albumId}
                size={112}
                priority
                className="player-cover"
              />
              <div className="player-meta">
                <div className="player-title">
                  {isPlaying && (
                    <span className="eq" aria-hidden>
                      <i />
                      <i />
                      <i />
                    </span>
                  )}
                  <span className="player-title-text">
                    {song.title}
                    {songExplicit && (
                      <ExplicitBadge className="explicit-badge--sm" />
                    )}
                  </span>
                </div>
                <div className="player-artist">{song.artist}</div>
              </div>
              <span className="player-expand-hint" aria-hidden>
                <IconMusic size={14} />
              </span>
            </button>
          ) : (
            <div className="player-meta player-meta--empty">
              <div className="player-title">Nothing playing</div>
              <div className="player-artist">Pick something from your library</div>
            </div>
          )}
        </div>

        {/* Mobile mini-player transport — play/pause + skip only */}
        <div className="player-mini-transport mobile-only">
          <button
            type="button"
            className="icon-btn touch-44 play-btn"
            onClick={togglePlay}
            disabled={!song}
            title={isPlaying ? 'Pause' : 'Play'}
            aria-label={isPlaying ? 'Pause' : 'Play'}
          >
            {isPlaying ? <IconPause size={22} /> : <IconPlay size={22} />}
          </button>
          <button
            type="button"
            className="icon-btn touch-44"
            onClick={next}
            disabled={!song}
            title="Next"
            aria-label="Next track"
          >
            <IconSkipForward size={20} />
          </button>
        </div>

        <div className="player-controls desktop-only">
          <div className="player-buttons">
            <button
              type="button"
              className={`icon-btn player-btn-secondary touch-44 ${shuffle ? 'active' : ''}`}
              onClick={toggleShuffle}
              title="Shuffle"
            >
              <IconShuffle size={16} />
            </button>
            <button
              type="button"
              className="icon-btn player-btn-secondary touch-44"
              onClick={prev}
              title="Previous"
            >
              <IconSkipBack size={18} />
            </button>
            <button
              type="button"
              className="icon-btn play-btn touch-44"
              onClick={togglePlay}
              disabled={!song}
              title={isPlaying ? 'Pause' : 'Play'}
            >
              {isPlaying ? <IconPause size={20} /> : <IconPlay size={20} />}
            </button>
            <button
              type="button"
              className="icon-btn player-btn-secondary touch-44"
              onClick={next}
              title="Next"
            >
              <IconSkipForward size={18} />
            </button>
            <button
              type="button"
              className={`icon-btn player-btn-secondary touch-44 ${repeat !== 'off' ? 'active' : ''}`}
              onClick={cycleRepeat}
              title={
                repeat === 'all'
                  ? 'Repeat: queue (loops album/playlist)'
                  : repeat === 'one'
                    ? 'Repeat: one'
                    : 'Repeat: off (stops at end of queue)'
              }
            >
              <IconRepeat size={16} />
              {repeat === 'one' && <span className="repeat-one">1</span>}
            </button>
          </div>
          <PlayerSeekBar
            fallbackDuration={displayDuration}
            disabled={!song}
            onScrub={scrubDragging}
            onScrubStart={startScrub}
            onScrubEnd={endScrub}
          />
        </div>

        <div className="player-extra desktop-only">
          {song && (
            <button
              type="button"
              className={`icon-btn touch-44 ${songLiked ? 'liked' : ''}`}
              title={songLiked ? 'Unlike' : 'Like'}
              onClick={() => {
                if (!server) return
                void toggleLike(server, song).catch(() => {})
              }}
            >
              <IconHeart size={18} filled={songLiked} />
            </button>
          )}
          <button
            type="button"
            className={`icon-btn touch-44 ${autoplay ? 'active' : ''}`}
            title={
              autoplay
                ? autoplayFilling
                  ? 'Autoplay — loading more…'
                  : 'Autoplay on (unlimited random)'
                : 'Start unlimited autoplay radio'
            }
            onClick={() => {
              if (!server) return
              if (autoplay) setAutoplay(false)
              else void startAutoplay(server)
            }}
          >
            <IconRadio size={18} />
          </button>
          <button
            type="button"
            className={`icon-btn touch-44 ${eqEnabled ? 'active' : ''}`}
            onClick={() => setEqOpen(true)}
            title="Audio Equalizer"
            aria-label="Equalizer"
          >
            <IconEqualizer size={18} />
          </button>
          <button
            type="button"
            className={`icon-btn touch-44 ${casting ? 'active' : ''}`}
            onClick={() => setOutputOpen(true)}
            title="Play on another device"
            aria-label="Audio output and other devices"
          >
            <IconSpeaker size={18} />
          </button>
          <button
            type="button"
            className={`icon-btn touch-44 ${queueOpen ? 'active' : ''}`}
            onClick={() => toggleQueueOpen()}
            title="Queue"
            aria-label={queueOpen ? 'Close queue' : 'Open queue'}
            aria-pressed={queueOpen}
          >
            <IconQueue size={18} />
          </button>
          <button type="button" className="icon-btn touch-44" onClick={toggleMute} title="Mute">
            {muted || volume === 0 ? (
              <IconVolumeMute size={18} />
            ) : (
              <IconVolume size={18} />
            )}
          </button>
          <input
            type="range"
            className="volume-slider"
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
          />
        </div>
      </footer>
    </>
  )
}
