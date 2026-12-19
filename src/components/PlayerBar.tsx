import {
  memo,
  useCallback,
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type SyntheticEvent,
} from 'react'
import { useConfigStore } from '../stores/config'
import {
  clearRestoredTime,
  peekRestoredTime,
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
import { cachedCoverSrc, ensureCoverCached } from '../lib/cover-cache'
import { isOffline, useNetworkStore } from '../lib/network'
import {
  downloadsReady,
  ensurePlaybackFile,
  isDownloaded,
  localTrackSrc,
  markLocalTrackBroken,
  isLocalTrackBroken,
  mustPlayLocal,
  PLAYBACK_CACHE_AHEAD,
  useDownloadsStore,
  whenDownloadsReady,
} from '../stores/downloads'
import { useToastStore } from '../stores/toast'
import { CoverArt } from './CoverArt'
import { ExplicitBadge } from './ExplicitBadge'
import { isExplicit } from '../lib/explicit'
import { formatTime } from '../lib/format'
import { prefetchLyrics } from '../lib/lyrics'
import { audioEngine } from '../lib/audio-engine'
import { prepareMediaElementCors } from '../lib/media-cors'
import { replayGainLinear, volumeTrimLinear } from '../lib/replay-gain'
import {
  applyCoverPalette,
  coverBlobToDataUrl,
  extractCoverPalette,
  fetchCoverBlob,
} from '../lib/cover-theme'
import { pushWidgetArtwork } from '../lib/now-playing-widget'
import { getHostAccessHeaders, isNativeShell } from '../lib/api-base'
import { activeHostLanBase } from '../lib/lan-route'
import { isTvShell } from '../lib/tv-shell'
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
import { clearStandby, handoffToUrl } from '../lib/audio-handoff'
import { useLikedStore } from '../stores/liked'
import { applyAccent, usePrefsStore } from '../stores/prefs'
import {
  currentStreamContext,
  markRawFailed,
  playbackQuality,
  resolveStreamOpts,
  setHeardPlayback,
} from '../lib/stream-playback'
import type { Song } from '../api/types'
import {
  initRendererOutput,
  isCasting,
  rendererSeek,
  rendererTime,
  returnToPhone,
  useOutputStore,
} from '../lib/renderer-output'
import { initCastKeepalive, watchAudioRoute } from '../lib/cast-keepalive'
import {
  isNativeStreamPlayerAvailable,
  nativePause,
  nativePlay,
  nativeReleaseForCast,
  nativeReplace,
  nativeResume,
  nativeSeek,
  nativeSetNowPlaying,
  nativeSetVolume,
  nativeStatus,
  shouldUseNativeAudioEngine,
  watchNativePlayer,
} from '../lib/native-stream-player'
import { isPreviewActive } from '../lib/preview-player'
import { nativeMediaHeaders } from '../api/subsonic'
import { getToken } from '../api/account'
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
import { NowPlayingStage } from './NowPlayingStage'
import {
  isDeviceLandscape,
  onOrientationChange,
  setLandscapeAllowed,
  shouldUsePhoneLandscapeStage,
} from '../lib/orientation'

type StageSource = 'button' | 'landscape'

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

/** Advance to the next playable downloaded track, or stop if none remain. */
function skipUnavailableTrack(
  st: ReturnType<typeof usePlayerStore.getState>,
  reason: 'offline' | 'local-failed' = 'offline',
) {
  const q = st.queue
  let target = -1
  for (let k = 1; k < q.length; k++) {
    const idx = (st.queueIndex + k) % q.length
    if (isDownloaded(q[idx].id) && localTrackSrc(q[idx].id)) {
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
    useToastStore
      .getState()
      .show(
        reason === 'local-failed'
          ? 'Skipped a downloaded file that wouldn’t play'
          : "Offline — skipped songs that aren't downloaded",
      )
  } else {
    usePlayerStore.getState().setPlaying(false)
    useToastStore
      .getState()
      .show(
        reason === 'local-failed'
          ? "Downloaded file wouldn’t play"
          : "You're offline and this song isn't downloaded",
      )
  }
}

/**
 * Survives React StrictMode remount / effect re-entry so we don't tear down a
 * healthy native/HTML5 load and restart the same song from 0 (and double-log
 * track-load). Cleared when we intentionally unload.
 */
let committedLoad: { songId: string; src: string; at: number } | null = null

function clearCommittedLoad(songId?: string) {
  if (!songId || committedLoad?.songId === songId) committedLoad = null
}

/**
 * Dual <audio> slots: one plays, the other arms seamless mid-song URL upgrades
 * (live→cached, stream→download). `audioRef` always points at the active slot.
 * Mid-stream disconnects resume instead of skipping/restarting.
 */
export function PlayerBar() {
  const server = useConfigStore((s) => s.server)
  const slotARef = useRef<HTMLAudioElement>(null)
  const slotBRef = useRef<HTMLAudioElement>(null)
  /** Which DOM slot is currently the playing element */
  const activeSlotRef = useRef<'a' | 'b'>('a')
  /** Always the playing element — updated on mount and after handoff swaps */
  const audioRef = useRef<HTMLAudioElement | null>(null)
  const syncActiveAudio = () => {
    audioRef.current =
      activeSlotRef.current === 'a' ? slotARef.current : slotBRef.current
  }
  const standbyAudio = () =>
    activeSlotRef.current === 'a' ? slotBRef.current : slotARef.current
  const swapActiveSlot = () => {
    activeSlotRef.current = activeSlotRef.current === 'a' ? 'b' : 'a'
    syncActiveAudio()
  }
  /** Abort in-flight seamless handoff (seek / skip / pause / new track) */
  const handoffAbortRef = useRef<AbortController | null>(null)
  /** URL we've already armed (or completed) a handoff for this track */
  const handoffArmedUrlRef = useRef<string | null>(null)
  const abortHandoff = () => {
    handoffAbortRef.current?.abort()
    handoffAbortRef.current = null
    handoffArmedUrlRef.current = null
    clearStandby(standbyAudio())
  }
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
  /**
   * Suppress `ended` while we tear down / replace src. Clearing src or calling
   * load() on the active element fires `ended` in WKWebView — that was skipping
   * the queue mid-song (handoffs and recovers).
   */
  const ignoreEndedRef = useRef(false)
  const suppressEnded = (ms = 500) => {
    ignoreEndedRef.current = true
    window.setTimeout(() => {
      ignoreEndedRef.current = false
    }, ms)
  }
  /** Last known good position — restored if iOS resets currentTime on lock-screen play */
  const savedPosRef = useRef(0)
  /** Wall-clock when the current src began — used when iOS zeros currentTime on `ended` */
  const trackLoadedAtRef = useRef(0)
  /** Prevent ended-watchdog ↔ handleEnded re-entry */
  const endingRef = useRef(false)
  /** Latest handleEnded for the []-dep watchdog */
  const handleEndedRef = useRef<() => void>(() => {})
  /** Wall-clock of last successful dual-slot handoff — mid-song ended is recover, not advance */
  const lastHandoffAtRef = useRef(0)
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
  /**
   * iOS shell: AVPlayer owns local music (speaker / BT / CarPlay).
   * Synced every render from shouldUseNativeAudioEngine(); false while casting.
   */
  const nativeAudioRef = useRef(shouldUseNativeAudioEngine())
  nativeAudioRef.current = shouldUseNativeAudioEngine()
  /** Adopt live AVPlayer before JS pause can stop an already-playing stream */
  const nativeHydratedRef = useRef(false)
  /**
   * Last AVPlayer sample — clock must not read muted HTML5 (always ~0).
   * `songId` gates stale samples: after a natural end the native player still
   * reports the finished track's playhead until the next item loads, and that
   * used to seek every following song to the previous end (instant skip cascade).
   */
  const nativePosRef = useRef<{
    songId: string
    t: number
    at: number
    dur: number
    playing: boolean
  } | null>(null)
  /** Data-URL cover for lock screen while casting (HTTP covers need CF auth). */
  const castArtworkDataUrlRef = useRef<{ songId: string; dataUrl: string } | null>(
    null,
  )
  /** AirPlay / AVR route — avoid mid-song URL replaces (audible gaps on the receiver). */
  const airplayRef = useRef(false)
  /**
   * True only when JS intentionally paused (UI / store). Spurious native pause
   * events (route flip, WebKit Media Session on background) must not stick.
   */
  const userPausedNativeRef = useRef(false)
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

  /** Stage overlay: button expand vs auto landscape */
  const [stageSource, setStageSource] = useState<StageSource | null>(null)
  /** Only blocks *immediate* reopen after dismissing stage while still landscape */
  const suppressLandscapeOpen = useRef(false)

  const openStage = useCallback((source: StageSource) => {
    suppressLandscapeOpen.current = false
    setStageSource(source)
  }, [])

  useEffect(() => {
    // Keep landscape unlocked — locking portrait on boot (before queue hydrate)
    // left the phone sideways with full browse chrome instead of the stage.
    void setLandscapeAllowed(true)
    const t1 = window.setTimeout(() => void setLandscapeAllowed(true), 250)
    const t2 = window.setTimeout(() => void setLandscapeAllowed(true), 1000)
    return () => {
      window.clearTimeout(t1)
      window.clearTimeout(t2)
    }
  }, [])

  // Open remote-style stage in landscape. Also polls native device orientation
  // so Control Center “portrait lock” / late unlock still reaches stage.
  // Apple TV hosts its own embedded stage — never open a second portal.
  useEffect(() => {
    if (isTvShell()) return
    if (!song || stageSource || suppressLandscapeOpen.current) return
    let cancelled = false
    const tryOpen = async () => {
      if (cancelled || suppressLandscapeOpen.current) return
      if (shouldUsePhoneLandscapeStage()) {
        setStageSource('landscape')
        return
      }
      // Phone on its side but UI still portrait — nudge unlock, then stage once CSS catches up
      if (await isDeviceLandscape()) {
        void setLandscapeAllowed(true)
        window.setTimeout(() => {
          if (!cancelled && !suppressLandscapeOpen.current && shouldUsePhoneLandscapeStage()) {
            setStageSource('landscape')
          }
        }, 400)
      }
    }
    void tryOpen()
    const id = window.setInterval(() => void tryOpen(), 1000)
    return () => {
      cancelled = true
      window.clearInterval(id)
    }
  }, [song, songId, stageSource, nowPlayingOpen])

  useEffect(() => {
    if (isTvShell()) return
    let prevLandscape = shouldUsePhoneLandscapeStage()
    const syncStageToViewport = () => {
      const landscape = shouldUsePhoneLandscapeStage()
      if (landscape) {
        // Portrait → landscape is an intentional rotate into stage
        if (!prevLandscape) suppressLandscapeOpen.current = false
        prevLandscape = true
        if (suppressLandscapeOpen.current) return
        const st = usePlayerStore.getState()
        if (!st.queue[st.queueIndex]) return
        setStageSource((cur) => cur ?? 'landscape')
        return
      }
      prevLandscape = false
      suppressLandscapeOpen.current = false
      // Back to portrait / desktop-sized window: dismiss only if we entered via rotate
      setStageSource((cur) => (cur === 'landscape' ? null : cur))
    }
    const stopOrientation = onOrientationChange(() => syncStageToViewport())
    window.addEventListener('resize', syncStageToViewport)
    return () => {
      stopOrientation()
      window.removeEventListener('resize', syncStageToViewport)
    }
  }, [])

  useEffect(() => {
    if (isTvShell()) return
    if (!song && stageSource) setStageSource(null)
  }, [song, stageSource])

  const closeStage = useCallback(() => {
    // Only suppress while still landscape so dismiss doesn't instantly bounce back
    if (shouldUsePhoneLandscapeStage()) suppressLandscapeOpen.current = true
    const fromButton = stageSource === 'button'
    setStageSource(null)
    if (fromButton) usePlayerStore.getState().setNowPlayingOpen(true)
  }, [stageSource])

  /** Re-run load once the offline catalogue is ready so downloads win over streams */
  const downloadsInitialized = useDownloadsStore((s) => s.initialized)
  const currentDownloaded = useDownloadsStore((s) =>
    songId ? Boolean(s.tracks[songId]) : false,
  )
  const queueSource = usePlayerStore((s) => s.queueSource)
  const replayGainMode = usePrefsStore((s) => s.replayGainMode)
  const replayGainPreamp = usePrefsStore((s) => s.replayGainPreamp)
  const replayGainFallback = usePrefsStore((s) => s.replayGainFallback)
  const volumeTrimDb = usePrefsStore((s) => s.volumeTrimDb)
  const replayGain = replayGainLinear(
    song,
    { mode: replayGainMode, preampDb: replayGainPreamp, fallbackDb: replayGainFallback },
    { queue, queueIndex, shuffle, queueSource },
  )
  const playbackGain = replayGain * volumeTrimLinear(volumeTrimDb ?? 0)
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
   * Track that started on a live (still-transcoding) stream. Once the server
   * has cached it, we seamless-handoff onto the rangeable URL via standby
   * <audio> — never reload the playing element (that is the audible pause).
   */
  const startedLiveRef = useRef<string | null>(null)
  const trySeamlessHandoffRef = useRef<(url: string, reason: string) => Promise<boolean>>(
    async () => false,
  )
  const streamOptsRef = useRef(streamOpts)
  streamOptsRef.current = streamOpts

  const nativeHandoffHeaders = useCallback(() => {
    const cfg = useConfigStore.getState().server
    if (!cfg) return {}
    const id = loadedSongIdRef.current
    return {
      ...getHostAccessHeaders(),
      ...nativeMediaHeaders(cfg, id),
      ...(getToken() ? { Authorization: `Bearer ${getToken()}` } : {}),
    }
  }, [])

  /** Mid-song URL upgrade on AVPlayer (live→cached / stream→download). */
  const tryNativeHandoff = useCallback(
    async (url: string, reason: string) => {
      if (!nativeAudioRef.current || casting || draggingRef.current) return false
      // AirPlay/AVR: replacing the item mid-track glitches the receiver.
      if (airplayRef.current && reason !== 'recover') return false
      if (!url || handoffArmedUrlRef.current === url) return false
      if (streamUrlRef.current === url) return false
      const songId = loadedSongIdRef.current
      if (!songId) return false
      const sample =
        nativePosRef.current?.songId === songId ? nativePosRef.current : null
      const t = sample
        ? sample.playing
          ? sample.t + (Date.now() - sample.at) / 1000
          : sample.t
        : getClockTime() || savedPosRef.current || 0
      handoffArmedUrlRef.current = url
      const cfg = useConfigStore.getState().server
      const artId = songRef.current?.coverArt || songRef.current?.albumId
      logPlayback('native-handoff', {
        songId,
        reason,
        at: Math.round(t),
        to: url.startsWith('file') || url.includes('_capacitor_file_') ? 'file' : 'http',
      })
      try {
        await nativeReplace({
          url,
          headers: nativeHandoffHeaders(),
          position: t,
          artworkUrl:
            cfg && artId ? coverArtUrl(cfg, artId, 300) ?? undefined : undefined,
        })
        streamUrlRef.current = url
        if (reason === 'stream-to-download') startedLiveRef.current = null
        if (reason === 'live-to-cache') startedLiveRef.current = null
        lastHandoffAtRef.current = Date.now()
        return true
      } catch {
        if (handoffArmedUrlRef.current === url) handoffArmedUrlRef.current = null
        logPlayback('native-handoff-failed', { songId, reason })
        return false
      }
    },
    [casting, nativeHandoffHeaders],
  )

  /**
   * Arm live→cached handoff when the server is likely done. Called from
   * `timeupdate` (HTML5) or native time ticks / interval (AVPlayer).
   */
  const maybeArmLiveHandoff = useCallback(
    (audio?: HTMLAudioElement | null) => {
      const liveId = startedLiveRef.current
      if (!liveId || liveId !== loadedSongIdRef.current) return
      // Downloaded (or handed-off to download) — never arm a network cache URL
      if (localTrackSrc(liveId) || mustPlayLocal(liveId)) {
        startedLiveRef.current = null
        return
      }
      if (draggingRef.current) return

      let remaining = 0
      let playing = false
      if (nativeAudioRef.current) {
        const sample =
          nativePosRef.current?.songId === loadedSongIdRef.current
            ? nativePosRef.current
            : null
        if (!sample?.playing) return
        playing = true
        const t = sample.t + (Date.now() - sample.at) / 1000
        const d = sample.dur || songRef.current?.duration || 0
        remaining = d > 0 ? d - t : 999
      } else {
        if (!audio || audio.paused) return
        playing = true
        remaining = mediaDuration(audio) - mediaTime(audio)
      }
      if (!playing || remaining <= 15) return

      const opts = streamOptsRef.current(liveId)
      if (!transcodeLikelyCached(liveId, opts)) return
      const cfg = useConfigStore.getState().server
      if (!cfg) return
      const cachedUrl = streamUrl(cfg, liveId, opts)
      if (!cachedUrl || handoffArmedUrlRef.current === cachedUrl) return
      if (streamUrlRef.current === cachedUrl) return
      if (nativeAudioRef.current) {
        void tryNativeHandoff(cachedUrl, 'live-to-cache')
      } else {
        void trySeamlessHandoffRef.current(cachedUrl, 'live-to-cache')
      }
    },
    [tryNativeHandoff],
  )

  /** Next song id loaded onto the standby slot for gapless advance */
  const gaplessNextIdRef = useRef<string | null>(null)

  /** Light next-track warm — also from timeupdate so it works while locked */
  const maybeWarmUpcoming = useCallback((audio: HTMLAudioElement) => {
    const cfg = useConfigStore.getState().server
    if (!cfg || isOffline()) return
    const st = usePlayerStore.getState()
    if (!st.isPlaying) return
    const ahead = bufferedAhead(audio)
    const t = mediaTime(audio)
    const upcoming = st.queue[st.queueIndex + 1]
    if (
      upcoming &&
      transcodeWarmedRef.current !== upcoming.id &&
      t >= 5 &&
      ahead >= 3 &&
      !isDownloaded(upcoming.id)
    ) {
      const opts = streamOptsRef.current(upcoming.id)
      transcodeWarmedRef.current = upcoming.id
      if (opts.maxBitRate) prefetchStream(cfg, upcoming.id, opts)
    }
    const remaining = mediaDuration(audio) - t
    const healthy = (ahead >= 12 && remaining <= 60) || remaining <= 35
    if (!healthy) return
    const nextSong = st.queue[st.queueIndex + 1]
    if (!nextSong || warmedNextRef.current === nextSong.id) return
    if (isDownloaded(nextSong.id)) return
    warmedNextRef.current = nextSong.id
    const opts = streamOptsRef.current(nextSong.id)
    prefetchStream(cfg, nextSong.id, opts)
    preloadTrackAudio(cfg, nextSong.id, opts)
  }, [])

  /**
   * Gapless standby cutover is disabled: on iOS the incoming element fires
   * `ended` within ~50ms of the swap (see gapless-advance → ended-suppressed
   * pairs), suppressEnded then leaves the queue stuck until a manual skip.
   * Next-track downloads still warm via syncPlaybackCache; advance goes through
   * the normal onEnded → next() → track-load path.
   */
  const maybeArmGaplessNext = useCallback((_audio: HTMLAudioElement) => {
    /* intentionally no-op — see comment above */
  }, [])

  useEffect(() => {
    syncActiveAudio()
  }, [])

  // Foreground-only backup for warm-up when timeupdate is sparse (paused UI)
  useEffect(() => {
    if (!server) return
    const iv = window.setInterval(() => {
      if (!usePlayerStore.getState().isPlaying) return
      if (nativeAudioRef.current) {
        maybeArmLiveHandoff(null)
        return
      }
      const audio = audioRef.current
      if (!audio || audio.paused) return
      maybeArmLiveHandoff(audio)
      maybeWarmUpcoming(audio)
      maybeArmGaplessNext(audio)
    }, 2500)
    return () => window.clearInterval(iv)
  }, [server, maybeArmLiveHandoff, maybeWarmUpcoming, maybeArmGaplessNext])

  useEffect(() => {
    if (!server || !autoplay) return
    void refillAutoplay(server)
  }, [server, autoplay, queueIndex, queue.length, refillAutoplay])

  // Keep the current track + next few on disk. MUST include the current song —
  // evicting it mid-play deleted the file after ~10s of buffer and fired
  // early-ended → recover → gap/skip (see playback logs: early-ended @ 10.1s
  // on almost every download while locked at work).
  const playbackCacheKey = queue
    .slice(queueIndex, queueIndex + 1 + PLAYBACK_CACHE_AHEAD)
    .map((s) => s.id)
    .join(',')
  useEffect(() => {
    if (!server) return
    const keep = queue.slice(queueIndex, queueIndex + 1 + PLAYBACK_CACHE_AHEAD)
    const t = window.setTimeout(() => {
      void useDownloadsStore.getState().syncPlaybackCache(server, keep)
    }, 400)
    return () => window.clearTimeout(t)
    // keep is derived from playbackCacheKey; queue/queueIndex omitted on purpose
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [server, playbackCacheKey])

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

  /** Seamless upgrade to `url` on the standby slot; swaps active on success. */
  const trySeamlessHandoff = useCallback(
    async (url: string, reason: string) => {
      const primary = audioRef.current
      const standby = standbyAudio()
      // Native AVPlayer path has no dual-slot HTML5 handoff (phase 1).
      if (!primary || !standby || casting || nativeAudioRef.current || draggingRef.current) {
        return false
      }
      if (!url || handoffArmedUrlRef.current === url) return false
      if (streamUrlRef.current === url) return false
      const songId = loadedSongIdRef.current
      if (!songId) return false

      handoffAbortRef.current?.abort()
      const ac = new AbortController()
      handoffAbortRef.current = ac
      handoffArmedUrlRef.current = url

      const { result, driftMs, at } = await handoffToUrl({
        primary,
        standby,
        url,
        trackTime: () => mediaTime(primary),
        signal: ac.signal,
        pausePrimary: pauseIntentionally,
      })

      if (handoffAbortRef.current === ac) handoffAbortRef.current = null

      if (result !== 'swapped') {
        // Allow a later retry of the same URL unless a newer handoff took over
        if (handoffArmedUrlRef.current === url) handoffArmedUrlRef.current = null
        if (result !== 'aborted') {
          logPlayback('handoff-failed', {
            songId,
            reason,
            result,
            pos: at != null ? Math.round(at * 10) / 10 : undefined,
          })
          clearStandby(standby)
          // Emergency: primary is already starving — hard reload is better than silence
          const primaryNow = audioRef.current
          if (
            primaryNow &&
            reason === 'live-to-cache' &&
            (Boolean(waitingRef.current) || bufferedAhead(primaryNow) < 1.5)
          ) {
            startStreamAtRef.current(primaryNow, mediaTime(primaryNow))
          }
        }
        return false
      }

      // Truncated/corrupt downloads report a tiny duration — playing past EOF
      // fires immediate `ended` and used to skip the queue via the watchdog.
      const expectedDur = songRef.current?.duration ?? 0
      const standbyDur = Number.isFinite(standby.duration) ? standby.duration : 0
      if (
        reason === 'stream-to-download' &&
        expectedDur > 30 &&
        standbyDur > 0 &&
        standbyDur < expectedDur * 0.5
      ) {
        logPlayback('handoff-aborted-short-file', {
          songId,
          reason,
          standbyDur: Math.round(standbyDur),
          expected: Math.round(expectedDur),
        })
        if (songId) markLocalTrackBroken(songId)
        clearStandby(standby)
        if (handoffArmedUrlRef.current === url) handoffArmedUrlRef.current = null
        return false
      }

      // Swap first so tearing down the outgoing element can't fire `ended` on
      // the active slot (that was advancing the queue mid-song). After the swap,
      // ifActive already ignores the outgoing element — do NOT suppressEnded here:
      // the incoming slot has been seen to fire a spurious `ended` within ~50ms
      // (same failure mode as the old gapless cutover), and swallowing it left
      // playback dead until the ended-watchdog ran mid-song and skipped.
      swapActiveSlot()
      streamUrlRef.current = url
      baseOffsetRef.current = 0
      loadTokenRef.current += 1
      stallRef.current = { time: -1, since: 0 }
      lastHandoffAtRef.current = Date.now()
      if (startedLiveRef.current === songId) startedLiveRef.current = null
      // Carry volume from the outgoing element (standby started muted at 1.0)
      standby.volume = primary.volume
      standby.muted = usePlayerStore.getState().muted
      audioEngine.attach(standby)
      if (reason === 'stream-to-download' && songId) {
        const localQuality = useDownloadsStore.getState().tracks[songId]?.quality
        setHeardPlayback({
          songId,
          kind: 'local',
          localQuality,
          opts:
            localQuality === 'mp3-192'
              ? { maxBitRate: 192, format: 'mp3' }
              : localQuality === 'mp3-320'
                ? { maxBitRate: 320, format: 'mp3' }
                : { format: 'raw' },
        })
      } else if (reason === 'live-to-cache' && songId) {
        const opts = streamOptsRef.current(songId)
        setHeardPlayback({ songId, kind: 'stream', opts })
      }
      clearStandby(primary)

      // If the incoming file is short/corrupt, play() can land already-ended.
      // Recover on the active slot instead of waiting for the watchdog to skip.
      const cutAt = at ?? mediaTime(standby)
      if (standby.ended || (standby.paused && usePlayerStore.getState().isPlaying)) {
        logPlayback('handoff-dead-on-arrival', {
          songId,
          reason,
          pos: Math.round(cutAt * 10) / 10,
          ended: standby.ended,
          paused: standby.paused,
        })
        // Prefer staying on network if we just jumped to a bad download
        if (reason === 'stream-to-download' && songId) {
          markLocalTrackBroken(songId)
        }
        startStreamAtRef.current(standby, cutAt)
      } else {
        // Confirm it keeps moving; silent death still happens a tick later on iOS
        window.setTimeout(() => {
          const active = audioRef.current
          if (!active || active !== standby) return
          if (loadedSongIdRef.current !== songId) return
          if (!usePlayerStore.getState().isPlaying) return
          if (!active.ended && !active.paused) return
          logPlayback('handoff-died', {
            songId,
            reason,
            pos: Math.round((savedPosRef.current || cutAt) * 10) / 10,
            ended: active.ended,
          })
          if (reason === 'stream-to-download' && songId) {
            markLocalTrackBroken(songId)
          }
          startStreamAtRef.current(active, savedPosRef.current || cutAt)
        }, 350)
      }

      logPlayback('handoff', {
        songId,
        title: songRef.current?.title,
        reason,
        pos: at != null ? Math.round(at * 10) / 10 : undefined,
        driftMs,
      })
      return true
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [casting, pauseIntentionally],
  )
  trySeamlessHandoffRef.current = trySeamlessHandoff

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
    if (mustPlayLocal(s.id) && !local) return null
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
    const localQuality = local
      ? useDownloadsStore.getState().tracks[s.id]?.quality
      : undefined
    setHeardPlayback({
      songId: s.id,
      kind: local ? 'local' : 'stream',
      localQuality,
      opts: local
        ? localQuality === 'mp3-192'
          ? { maxBitRate: 192, format: 'mp3' }
          : localQuality === 'mp3-320'
            ? { maxBitRate: 320, format: 'mp3' }
            : { format: 'raw' }
        : opts,
    })
    const generation = playGenerationRef.current
    // Assigning src aborts any in-flight play() (releases the play lock)
    suppressEnded()
    prepareMediaElementCors(audio, src)
    audio.muted = usePlayerStore.getState().muted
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
      const cfg = useConfigStore.getState().server
      if (!cfg || !songId) return
      if (loadedSongIdRef.current !== songId) return
      if (recoverCountRef.current >= 2) {
        logPlayback('recover-gave-up', { songId, title: songRef.current?.title, reason })
        usePlayerStore.getState().next()
        return
      }
      recoverCountRef.current += 1

      if (nativeAudioRef.current) {
        const sample =
          nativePosRef.current?.songId === songId ? nativePosRef.current : null
        const t = sample
          ? sample.t
          : savedPosRef.current || usePlayerStore.getState().currentTime || 0
        lastRecoverPosRef.current = t
        const local = localTrackSrc(songId)
        const opts = streamOpts(songId)
        const url = local ?? streamUrl(cfg, songId, opts)
        if (!url) {
          logPlayback('recover-noop', {
            songId,
            title: songRef.current?.title,
            pos: Math.round(t * 10) / 10,
            reason,
            attempt: recoverCountRef.current,
          })
          if (mustPlayLocal(songId) && isOffline()) {
            skipUnavailableTrack(usePlayerStore.getState(), 'local-failed')
          }
          return
        }
        streamUrlRef.current = url
        const artId = songRef.current?.coverArt || songRef.current?.albumId
        logPlayback('recover', {
          songId,
          title: songRef.current?.title,
          pos: Math.round(t * 10) / 10,
          reason,
          attempt: recoverCountRef.current,
          mode: local ? 'native-local' : 'native-stream',
        })
        void nativeReplace({
          url,
          headers: {
            ...getHostAccessHeaders(),
            ...nativeMediaHeaders(cfg, songId),
            ...(getToken() ? { Authorization: `Bearer ${getToken()}` } : {}),
          },
          position: t,
          artworkUrl: artId ? coverArtUrl(cfg, artId, 300) ?? undefined : undefined,
        })
        return
      }

      const audio = audioRef.current
      if (!audio) return
      const t = audio.currentTime
        ? mediaTime(audio)
        : savedPosRef.current || usePlayerStore.getState().currentTime || 0
      lastRecoverPosRef.current = t
      const mode = startStreamAt(audio, t)
      if (!mode) {
        // mustPlayLocal blocked stream and local missing — don't burn retries silently
        logPlayback('recover-noop', {
          songId,
          title: songRef.current?.title,
          pos: Math.round(t * 10) / 10,
          reason,
          attempt: recoverCountRef.current,
        })
        if (mustPlayLocal(songId) && isOffline()) {
          skipUnavailableTrack(usePlayerStore.getState(), 'local-failed')
        } else if (isDownloaded(songId)) {
          markLocalTrackBroken(songId)
          const streamed = startStreamAt(audio, t)
          logPlayback('recover', {
            songId,
            title: songRef.current?.title,
            pos: Math.round(t * 10) / 10,
            reason: `${reason} → stream`,
            attempt: recoverCountRef.current,
            mode: streamed,
          })
        }
        return
      }
      logPlayback('recover', {
        songId,
        title: songRef.current?.title,
        pos: Math.round(t * 10) / 10,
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
      // Native AVPlayer: HTML5 is muted/empty — sampling it publishes 0.
      // Ignore samples from a previous songId (post-ended playhead leak).
      if (nativeAudioRef.current) {
        const loadedId = loadedSongIdRef.current
        const sample =
          nativePosRef.current && loadedId && nativePosRef.current.songId === loadedId
            ? nativePosRef.current
            : null
        if (!sample) return null
        const t = sample.playing
          ? sample.t + (Date.now() - sample.at) / 1000
          : sample.t
        const d = sample.dur || songRef.current?.duration || 0
        if (t > 0.5) savedPosRef.current = t
        if (d > 0 && d !== knownDurationRef.current) {
          knownDurationRef.current = d
          setUiDuration(d)
        }
        const st = usePlayerStore.getState()
        if (Math.abs(t - st.currentTime) >= 0.75) setCurrentTime(t)
        if (!st.scrobbled && sample.playing && shouldScrobble(t, d)) {
          st.submitScrobble(useConfigStore.getState().server)
        }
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
      // Casting takes over audio — tear down. A missing cfg flicker must NOT
      // unload a healthy stream (that restarts the track from 0).
      if (!casting && loadedSongIdRef.current === songId && streamUrlRef.current) {
        return
      }
      clearCommittedLoad(songId || undefined)
      loadedSongIdRef.current = null
      streamUrlRef.current = null
      baseOffsetRef.current = 0
      loadTokenRef.current += 1
      setHeardPlayback(null)
      pauseIntentionally(audio)
      audio.removeAttribute('src')
      audio.load()
      savedPosRef.current = 0
      if (casting) {
        // Keep lock-screen Now Playing — clearing MPNowPlayingInfo blanked
        // Control Center / Dynamic Island while the AVR kept playing.
        void nativeReleaseForCast()
        nativePosRef.current = null
        nativeHydratedRef.current = false
        return
      }
      publishClock(0)
      knownDurationRef.current = 0
      setUiDuration(0)
      return
    }

    // Already loaded this track — do not touch src (prevents mid-song restarts)
    if (loadedSongIdRef.current === songId && streamUrlRef.current) {
      return
    }

    // StrictMode remount / effect re-entry right after a successful load:
    // refs were reset but AVPlayer/HTML5 still own this track — adopt, don't
    // re-log / re-fetch / restart from 0 (restore was already peeked).
    if (
      committedLoad &&
      committedLoad.songId === songId &&
      Date.now() - committedLoad.at < 8_000
    ) {
      loadedSongIdRef.current = songId
      streamUrlRef.current = committedLoad.src
      lastSeekTokenRef.current = usePlayerStore.getState().seekToken
      return
    }

    // Wait for the offline catalogue before picking stream vs download, so a
    // downloaded track never burns a cold network start on launch / resume.
    if (!downloadsReady()) {
      void whenDownloadsReady().then(() => {
        if (usePlayerStore.getState().queue[usePlayerStore.getState().queueIndex]?.id !== songId) {
          return
        }
        setHeldBackRetry((n) => n + 1)
      })
      return
    }

    const local = localTrackSrc(songId)
    // Downloaded tracks must never open a network stream.
    if (mustPlayLocal(songId) && !local) {
      clearCommittedLoad(songId)
      loadedSongIdRef.current = null
      streamUrlRef.current = null
      heldBackRef.current = songId
      // File marked unplayable this session — skip rather than stream
      if (isLocalTrackBroken(songId)) {
        const st = usePlayerStore.getState()
        if (st.isPlaying) skipUnavailableTrack(st, 'local-failed')
        return
      }
      // Dirs still hydrating — wait, do not fall through to streamUrl
      void whenDownloadsReady().then(() => {
        if (usePlayerStore.getState().queue[usePlayerStore.getState().queueIndex]?.id !== songId) {
          return
        }
        setHeldBackRetry((n) => n + 1)
      })
      return
    }
    if (!local && offline) {
      // Keep a live HTTP stream going across brief "offline" flaps — unloading
      // here was restarting mid-song from t=0 when reachability flickered.
      if (
        loadedSongIdRef.current === songId &&
        streamUrlRef.current &&
        /^https?:/i.test(streamUrlRef.current)
      ) {
        return
      }
      clearCommittedLoad(songId)
      loadedSongIdRef.current = null
      streamUrlRef.current = null
      const st = usePlayerStore.getState()
      // Paused (e.g. restored session): wait until play is pressed
      heldBackRef.current = songId
      if (!st.isPlaying) return
      skipUnavailableTrack(st)
      return
    }

    heldBackRef.current = null
    abortHandoff()
    syncActiveAudio()
    const generation = ++playGenerationRef.current
    const prevSongId = loadedSongIdRef.current
    const prevAt = Math.max(
      savedPosRef.current || 0,
      usePlayerStore.getState().currentTime || 0,
      getClockTime() || 0,
    )
    loadedSongIdRef.current = songId
    lastSeekTokenRef.current = usePlayerStore.getState().seekToken
    recoverCountRef.current = 0
    lastRecoverPosRef.current = -1
    stallRef.current = { time: -1, since: 0 }
    savedPosRef.current = 0
    pendingLocalSeekRef.current = null

    // Reload restore: put the needle back where the last session left off.
    // Peek (don't clear yet) so StrictMode remount can still see the position.
    // Same-song remounts (offline flap, heldBackRetry, WebView recycle) used to
    // ignore prevAt when pendingRestore was empty → audible restart from 0.
    const resumeAt = peekRestoredTime(songId)
    const sameSongReload = Boolean(prevSongId && prevSongId === songId)
    const startAt =
      resumeAt && resumeAt > 3
        ? resumeAt
        : sameSongReload && prevAt > 3
          ? prevAt
          : 0
    const offset =
      !local && startAt && seeksViaOffset(songRef.current) ? Math.floor(startAt) : 0

    // Drop the previous track's native playhead before any async nativePlay.
    // Stale samples + getClockTime() were seeking the next song to the old end.
    if (!sameSongReload) {
      nativePosRef.current = null
      publishClock(startAt || 0)
      if (!startAt) setCurrentTime(0)
    }

    const opts = streamOpts(songId)
    const src = local ?? streamUrl(cfg, songId, { ...opts, timeOffset: offset })
    const warm = !local && Boolean(opts.maxBitRate) && transcodeLikelyCached(songId, opts)
    if (!local && !offset && opts.maxBitRate) noteTranscodeStarted(songId, opts)
    startedLiveRef.current = !local && !offset && opts.maxBitRate && !warm ? songId : null
    const localQuality = local
      ? useDownloadsStore.getState().tracks[songId]?.quality
      : undefined
    setHeardPlayback({
      songId,
      kind: local ? 'local' : 'stream',
      localQuality,
      opts: local
        ? localQuality === 'mp3-192'
          ? { maxBitRate: 192, format: 'mp3' }
          : localQuality === 'mp3-320'
            ? { maxBitRate: 320, format: 'mp3' }
            : { format: 'raw' }
        : opts,
    })
    logPlayback('track-load', {
      songId,
      title: songRef.current?.title,
      artist: songRef.current?.artist,
      stream: local ? 'download' : opts.format === 'raw' ? 'raw' : `${opts.format}-${opts.maxBitRate}`,
      warm,
      startAt: Math.round(startAt),
      prevSongId,
      prevAt: prevSongId ? Math.round(prevAt) : undefined,
      sameSongReload: sameSongReload || undefined,
    })
    streamUrlRef.current = src
    committedLoad = { songId, src, at: Date.now() }
    clearRestoredTime(songId)
    baseOffsetRef.current = offset
    loadTokenRef.current += 1
    trackLoadedAtRef.current = Date.now()
    endingRef.current = false
    warmedNextRef.current = null
    gaplessNextIdRef.current = null

    // iOS shell: skip audible HTML5 load — AVPlayer takes the stream URL.
    if (nativeAudioRef.current) {
      pauseIntentionally(audio)
      audio.volume = 0
      audioEngine.shutdown()
      // HTML5 has no src here — seed duration from metadata so the bar isn't 0:00.
      const metaDur = songRef.current?.duration ?? 0
      if (metaDur > 0) {
        knownDurationRef.current = metaDur
        setUiDuration(metaDur)
        setDuration(metaDur)
      }
      const headers = nativeMediaHeaders(cfg, songId)
      const artId = songRef.current?.coverArt || songRef.current?.albumId
      const resumePos = offset || startAt || 0
      const wantPlay = usePlayerStore.getState().isPlaying
      const loadGen = loadTokenRef.current
      const needsCfHeaders = Object.keys(getHostAccessHeaders()).length > 0
      const onLan = Boolean(activeHostLanBase())
      // AVPlayer drops CF-Access-* headers on HTTPS streams → Operation Stopped
      // / silence. CapacitorHttp (playback-cache) sends them correctly.
      const preferCache = !local && needsCfHeaders && !onLan
      void (async () => {
        let playSrc = src
        if (preferCache && songRef.current) {
          logPlayback('track-cache-wait', {
            songId,
            title: songRef.current.title,
          })
          const cached = await ensurePlaybackFile(cfg, songRef.current, 15_000)
          if (loadTokenRef.current !== loadGen || loadedSongIdRef.current !== songId) {
            return
          }
          if (cached) {
            playSrc = cached
            streamUrlRef.current = cached
            committedLoad = { songId, src: cached, at: Date.now() }
            setHeardPlayback({
              songId,
              kind: 'local',
              localQuality: useDownloadsStore.getState().tracks[songId]?.quality,
              opts: { maxBitRate: 320, format: 'mp3' },
            })
            logPlayback('track-cache-hit', {
              songId,
              title: songRef.current?.title,
              ms: Date.now() - trackLoadedAtRef.current,
            })
          } else {
            logPlayback('track-cache-miss', {
              songId,
              title: songRef.current?.title,
              ms: Date.now() - trackLoadedAtRef.current,
            })
          }
        }
        const st = await nativeStatus()
        if (loadTokenRef.current !== loadGen || loadedSongIdRef.current !== songId) {
          return
        }
        // Remount while AVPlayer already owns this track — adopt, don't restart.
        if (st.songId === songId && (st.playing || st.position > 1)) {
          nativeHydratedRef.current = true
          if (st.playing || wantPlay) {
            userPausedNativeRef.current = false
            if (st.playing) usePlayerStore.getState().setPlaying(true)
            else if (wantPlay) void nativeResume()
          }
          const pos = st.position > 0 ? st.position : resumePos
          const dur = st.duration > 0 ? st.duration : metaDur
          if (pos > 0 || st.playing) {
            nativePosRef.current = {
              songId,
              t: pos,
              at: Date.now(),
              dur,
              playing: st.playing || wantPlay,
            }
            if (pos > 0) {
              publishClock(pos)
              setCurrentTime(pos)
            }
          }
          if (dur > 0) {
            knownDurationRef.current = dur
            setUiDuration(dur)
            setDuration(dur)
          }
          return
        }
        userPausedNativeRef.current = false
        const isFile = playSrc.startsWith('file:') || playSrc.includes('/_capacitor_file_/')
        void nativePlay({
          url: playSrc,
          headers: isFile
            ? {}
            : {
                ...getHostAccessHeaders(),
                ...headers,
                ...(getToken() ? { Authorization: `Bearer ${getToken()}` } : {}),
              },
          songId,
          title: songRef.current?.title,
          artist: songRef.current?.artist,
          album: songRef.current?.album,
          artworkUrl: artId ? coverArtUrl(cfg, artId, 300) ?? undefined : undefined,
          position: resumePos,
          autoplay: wantPlay,
        }).then(() => {
          if (loadTokenRef.current === loadGen) nativeHydratedRef.current = true
        })
      })()
      return
    }

    // NOTE: no prefetchStream here — the <audio> element is about to request
    // this exact URL itself. A parallel range fetch doubled server load
    // (a second transcode/read of the same track) at the worst moment.

    pauseIntentionally(audio)
    audio.preload = 'auto'
    // Avoid double-load thrash: set src then load once
    suppressEnded()
    prepareMediaElementCors(audio, src)
    audio.muted = usePlayerStore.getState().muted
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
        // Local files are complete — don't invent a multi-second gap between tracks
        minAhead: local ? 0 : opts.maxBitRate ? 0.7 : 1.2,
        timeoutMs: local ? 400 : opts.maxBitRate ? 2500 : 4000,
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

  // Downloads finished hydrating / this track landed on disk while we were still
  // on a network URL — seamless handoff to the local file (skip if already deep in).
  useEffect(() => {
    if (!songId || casting || !downloadsInitialized || !currentDownloaded) return
    const src = streamUrlRef.current
    if (!src || !/^https?:/i.test(src)) return
    const local = localTrackSrc(songId)
    if (!local) return
    if (nativeAudioRef.current) {
      const sample =
        nativePosRef.current?.songId === songId ? nativePosRef.current : null
      const t = sample
        ? sample.playing
          ? sample.t + (Date.now() - sample.at) / 1000
          : sample.t
        : getClockTime()
      if (t > 20) return
      void tryNativeHandoff(local, 'stream-to-download')
      return
    }
    const audio = audioRef.current
    if (!audio) return
    const t = mediaTime(audio)
    if (t > 20) return
    void trySeamlessHandoffRef.current(local, 'stream-to-download')
  }, [songId, casting, downloadsInitialized, currentDownloaded, tryNativeHandoff])

  // Abort any armed handoff when the track or a user seek changes
  useEffect(() => {
    abortHandoff()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [songId, seekToken, casting])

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

    if (nativeAudioRef.current) {
      void nativeSeek(0)
      publishClock(0)
      setCurrentTime(0)
      // Seek must not unmute an intentional pause
      if (userPausedNativeRef.current || !usePlayerStore.getState().isPlaying) {
        void nativePause()
      }
      return
    }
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
    if (nativeAudioRef.current) {
      // AVPlayer owns audible output; keep HTML5 paused/muted.
      pauseIntentionally(audio)
      audio.volume = 0
      // Until we've adopted a live native player, don't apply persisted pause
      // (that was stopping CarPlay / background audio when the WebView remounted).
      if (!nativeHydratedRef.current) {
        void nativeStatus().then((st) => {
          if (st.songId === songId && (st.playing || st.position > 1)) {
            nativeHydratedRef.current = true
            // Prefer live AVPlayer over store — never pause background audio on remount,
            // but never unmute an intentional UI pause either.
            if (st.playing && !userPausedNativeRef.current) {
              usePlayerStore.getState().setPlaying(true)
            } else if (usePlayerStore.getState().isPlaying) {
              void nativeResume()
            } else if (st.playing && userPausedNativeRef.current) {
              void nativePause()
            }
            if (st.position > 0) {
              publishClock(st.position)
              setCurrentTime(st.position)
            }
            if (st.duration > 0) {
              knownDurationRef.current = st.duration
              setUiDuration(st.duration)
              setDuration(st.duration)
            }
            return
          }
          nativeHydratedRef.current = true
          if (usePlayerStore.getState().isPlaying) {
            userPausedNativeRef.current = false
            void nativeResume()
          }
          // Store paused + native idle — leave stopped. Do NOT pause a foreign songId.
        })
        return
      }
      if (isPlaying) {
        userPausedNativeRef.current = false
        // Resume only — never nativePlay here. Track-load owns starts; a second
        // play (including stale async callbacks after a songId change) tore
        // down the in-flight item → Operation Stopped and silence.
        void nativeStatus().then((st) => {
          if (!usePlayerStore.getState().isPlaying) return
          const currentId =
            usePlayerStore.getState().queue[usePlayerStore.getState().queueIndex]
              ?.id
          if (!currentId || currentId !== songId) return
          if (st.songId === songId) void nativeResume()
        })
      } else {
        userPausedNativeRef.current = true
        void nativePause()
      }
      return
    }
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
      abortHandoff()
      pauseIntentionally(audio)
    }
  }, [isPlaying, songId, casting, safePlay, pauseIntentionally, recoverStream])

  useEffect(() => {
    initRendererOutput()
    initCastKeepalive()
  }, [])

  // iOS shell: AVPlayer owns all local music. Mute HTML5, adopt live player,
  // and never fall back to WebKit when CarPlay disconnects (same engine).
  useEffect(() => {
    if (!isNativeShell() || !isNativeStreamPlayerAvailable()) return

    const muteHtml5 = () => {
      audioEngine.shutdown()
      const audio = audioRef.current
      if (audio) {
        pauseIntentionally(audio)
        audio.volume = 0
      }
    }

    const adoptOrPushNative = (opts?: { onlyIfPlaying?: boolean }) => {
      if (!shouldUseNativeAudioEngine()) return
      muteHtml5()
      const song = usePlayerStore.getState().queue[usePlayerStore.getState().queueIndex]
      const wantPlay = usePlayerStore.getState().isPlaying
      void nativeStatus().then((st) => {
        // Only adopt when native already owns the queue's current song —
        // a finished prior track's playhead must not seed the next one.
        if (st.songId && song && st.songId === song.id) {
          nativeHydratedRef.current = true
          // Mirror live native → store, but never invent a play from a pause.
          if (st.playing && !userPausedNativeRef.current) {
            usePlayerStore.getState().setPlaying(true)
          } else if (st.playing && userPausedNativeRef.current) {
            void nativePause()
          }
          nativePosRef.current = {
            songId: song.id,
            t: st.position || 0,
            at: Date.now(),
            dur: st.duration || song.duration || 0,
            playing: st.playing && !userPausedNativeRef.current,
          }
          if (st.position > 0) {
            publishClock(st.position)
            setCurrentTime(st.position)
          }
          if (st.duration > 0) {
            knownDurationRef.current = st.duration
            setUiDuration(st.duration)
            setDuration(st.duration)
          }
          return
        }
        // Track-load owns starting playback. Adopting here with nativePlay
        // raced the track-load play and cancelled it (Operation Stopped).
        nativeHydratedRef.current = true
        if (
          opts?.onlyIfPlaying &&
          wantPlay &&
          song &&
          usePlayerStore.getState().isPlaying &&
          loadedSongIdRef.current === song.id &&
          st.songId !== song.id &&
          Date.now() - trackLoadedAtRef.current > 2_000
        ) {
          // Native never picked up the track-load after 2s — resume path only
          void nativeResume()
        }
      })
    }

    /** Leave the bedroom AVR / DLNA receiver when entering the car. */
    const stopCastForCar = async () => {
      if (!isCasting()) return
      const wasPlaying = usePlayerStore.getState().isPlaying
      await returnToPhone({ keepPlaying: false })
      // returnToPhone leaves phone paused; restore intent only if we should
      // continue in the car (user was actively playing through the cast).
      if (wasPlaying) usePlayerStore.getState().setPlaying(true)
    }

    if (casting) {
      void nativeReleaseForCast()
      nativePosRef.current = null
      nativeHydratedRef.current = false
    } else {
      // Mount: sync with live native if any, but don't start from a paused session.
      adoptOrPushNative({ onlyIfPlaying: true })
    }

    let carRouteActive = false
    // Route changes no longer switch engines. CarPlay connect must stop cast
    // and must not surprise-start a paused session.
    const unwatchRoute = watchAudioRoute(({ airplay, carAudio, carPlayScene }) => {
      airplayRef.current = Boolean(airplay)
      const car = Boolean(carAudio || carPlayScene)
      const enteredCar = car && !carRouteActive
      carRouteActive = car
      if (!enteredCar) return
      void (async () => {
        await stopCastForCar()
        if (!shouldUseNativeAudioEngine()) return
        // Transfer only if something is supposed to be playing after cast stop.
        adoptOrPushNative({ onlyIfPlaying: true })
      })()
    })

    const unwatchNative = watchNativePlayer((e) => {
      // Rate Swipe owns AVPlayer during chorus preview — ignore ticks / ended
      // so we never advance the queue or flip isPlaying from preview audio.
      if (isPreviewActive()) return
      if (e.state === 'released') return
      const castingNow = isCasting()
      const queueSongId =
        usePlayerStore.getState().queue[usePlayerStore.getState().queueIndex]?.id
      const onOurSong = Boolean(e.songId) && e.songId === queueSongId
      // While casting, lock-screen transport has no AVPlayer — still honor it.
      if (!nativeAudioRef.current && !onOurSong && !castingNow) return
      if (e.state === 'seek' && typeof e.position === 'number') {
        if (castingNow) {
          rendererSeek(Math.max(0, e.position))
          return
        }
        if (nativeAudioRef.current) {
          void nativeSeek(e.position)
          setCurrentTime(e.position)
          publishClock(e.position)
        }
        return
      }
      if (e.state === 'ended' || e.state === 'next') {
        // Drop the finished playhead before advancing — otherwise the clock
        // and a racing nativePlay seek the next track to this end position.
        if (e.state === 'ended') {
          nativePosRef.current = null
          savedPosRef.current = 0
          publishClock(0)
        }
        usePlayerStore.getState().next()
      } else if (e.state === 'previous') {
        usePlayerStore.getState().prev()
      } else if (e.state === 'time' && typeof e.position === 'number') {
        // Ignore ticks for a song that is no longer current (post-ended leak).
        if (!onOurSong && e.songId && e.songId !== loadedSongIdRef.current) return
        if (nativeAudioRef.current || onOurSong) {
          nativeHydratedRef.current = true
          const tickSongId = e.songId || loadedSongIdRef.current || queueSongId || ''
          const dur =
            typeof e.duration === 'number' && e.duration > 0
              ? e.duration
              : nativePosRef.current?.songId === tickSongId
                ? nativePosRef.current.dur
                : 0
          if (tickSongId) {
            nativePosRef.current = {
              songId: tickSongId,
              t: e.position,
              at: Date.now(),
              dur,
              playing: Boolean(e.playing ?? usePlayerStore.getState().isPlaying),
            }
          }
          if (typeof e.duration === 'number' && e.duration > 0) {
            knownDurationRef.current = e.duration
            setUiDuration(e.duration)
            setDuration(e.duration)
          }
          // Never unmute an intentional UI/lock-screen pause from a late tick
          // (seek-to-0 after queue-sync used to flip play back on).
          if (
            e.playing &&
            !userPausedNativeRef.current &&
            !usePlayerStore.getState().isPlaying
          ) {
            usePlayerStore.getState().setPlaying(true)
          }
          // timeupdate equivalent — arm live→cached while locked/backgrounded
          if (e.playing) maybeArmLiveHandoff(null)
        }
      } else if (e.state === 'playing') {
        nativeHydratedRef.current = true
        // Only suppress if the store still wants pause — never pause a fresh play
        // because a sticky userPausedNativeRef from the previous track.
        if (
          userPausedNativeRef.current &&
          !usePlayerStore.getState().isPlaying &&
          !castingNow
        ) {
          void nativePause()
          return
        }
        userPausedNativeRef.current = false
        if (nativePosRef.current && (!e.songId || nativePosRef.current.songId === e.songId)) {
          nativePosRef.current.playing = true
        }
        usePlayerStore.getState().setPlaying(true)
      } else if (e.state === 'paused') {
        if (castingNow) {
          usePlayerStore.getState().setPlaying(false)
          return
        }
        if (!nativeHydratedRef.current || !nativeAudioRef.current) return
        // `paused` is only emitted from intentional pause() (UI or lock screen).
        if (nativePosRef.current && (!e.songId || nativePosRef.current.songId === e.songId)) {
          nativePosRef.current.playing = false
        }
        // Don't stick user-paused if JS already wants playback (race with play).
        if (!usePlayerStore.getState().isPlaying) {
          userPausedNativeRef.current = true
        }
      } else if (e.state === 'error' && nativeAudioRef.current) {
        const msg = String(e.message || 'native AVPlayer error')
        const errSong = typeof e.songId === 'string' ? e.songId : ''
        const current =
          usePlayerStore.getState().queue[usePlayerStore.getState().queueIndex]?.id
        // Stale item from a replaced song — ignore. Same-song cancels still recover.
        if (
          errSong &&
          current &&
          errSong !== current &&
          (/operation stopped/i.test(msg) ||
            /cancelled/i.test(msg) ||
            /canceled/i.test(msg))
        ) {
          logPlayback('native-error-stale', { songId: errSong, message: msg })
          return
        }
        logPlayback('native-error', {
          songId: errSong || current,
          message: msg,
        })
        recoverStreamRef.current(msg)
      }
    })

    return () => {
      unwatchRoute()
      unwatchNative()
    }
    // maybeArmLiveHandoff is read via the watchNative closure; listing it as a
    // dep re-ran adoptOrPushNative on every handoff-callback identity change
    // and double-started AVPlayer (Operation Stopped).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [casting, pauseIntentionally, setCurrentTime, setDuration])

  // Keep native player on the current track — never restart a track native
  // already owns (phone open over a live car stream used to hitch / seek 0).
  useEffect(() => {
    if (isPreviewActive()) return
    if (!isNativeShell() || !nativeAudioRef.current || casting || !songId) return
    if (!streamUrlRef.current) return
    const cfg = useConfigStore.getState().server
    const song = usePlayerStore.getState().queue[usePlayerStore.getState().queueIndex]
    if (!cfg || !song || song.id !== songId) return
    const audio = audioRef.current
    if (audio) {
      pauseIntentionally(audio)
      audio.volume = 0
    }
    audioEngine.shutdown()
    void nativeStatus().then((st) => {
      if (st.songId !== song.id) {
        // Track-load owns starting a new songId — never nativePlay here
        // (second play cancelled the in-flight item → Operation Stopped).
        return
      }
      nativeHydratedRef.current = true
      if (st.playing && !userPausedNativeRef.current) {
        usePlayerStore.getState().setPlaying(true)
      } else if (st.playing && userPausedNativeRef.current) {
        void nativePause()
      } else if (usePlayerStore.getState().isPlaying) {
        void nativeResume()
      }
      nativePosRef.current = {
        songId: song.id,
        t: st.position || 0,
        at: Date.now(),
        dur: st.duration || song.duration || 0,
        playing:
          (st.playing || usePlayerStore.getState().isPlaying) &&
          !userPausedNativeRef.current,
      }
      if (st.position > 0) {
        publishClock(st.position)
        setCurrentTime(st.position)
      }
      if (st.duration > 0) {
        knownDurationRef.current = st.duration
        setUiDuration(st.duration)
        setDuration(st.duration)
      }
    })
  }, [songId, casting, setCurrentTime, setDuration])

  useEffect(
    () => audioEngine.onGraphChange(() => setWebAudioActive(audioEngine.isGraphActive())),
    [],
  )

  // Volume + iOS background-friendly attributes
  useEffect(() => {
    const audio = audioRef.current
    const base = muted ? 0 : volume
    const gain = Math.max(0, base * playbackGain)
    if (nativeAudioRef.current) {
      if (audio) {
        audio.volume = 0
        audio.muted = true
      }
      void nativeSetVolume(gain)
      return
    }
    if (!audio) return
    // Store mute must drive element.muted — handoffs leave standby muted, and
    // volume=0 alone does not unmute a leftover muted=true attribute.
    audio.muted = muted
    audioEngine.setReplayGain(webAudioActive ? playbackGain : 1)
    audioEngine.setOutputGain(1)
    audio.volume = webAudioActive ? base : Math.min(1, gain)
    audio.setAttribute('playsinline', 'true')
    audio.setAttribute('webkit-playsinline', 'true')
    audio.setAttribute('x-webkit-airplay', 'allow')
  }, [volume, muted, playbackGain, webAudioActive, casting])

  // Global keyboard bridge: arrow seek + queue toggle come from App shortcuts
  useEffect(() => {
    const onSeekBy = (e: Event) => {
      const audio = audioRef.current
      const delta = Number((e as CustomEvent).detail) || 0
      if (isCasting() && delta) {
        rendererSeek(Math.max(0, rendererTime() + delta))
        return
      }
      if (!delta) return
      if (nativeAudioRef.current) {
        const sid = loadedSongIdRef.current || songRef.current?.id || ''
        const sample =
          nativePosRef.current?.songId === sid ? nativePosRef.current : null
        const cur = sample
          ? sample.playing
            ? sample.t + (Date.now() - sample.at) / 1000
            : sample.t
          : getClockTime()
        const max = sample?.dur || songRef.current?.duration || Infinity
        const t = Math.max(0, Math.min(cur + delta, max))
        if (sid) {
          nativePosRef.current = {
            songId: sid,
            t,
            at: Date.now(),
            dur: Number.isFinite(max) ? max : sample?.dur || 0,
            playing: usePlayerStore.getState().isPlaying,
          }
        }
        savedPosRef.current = t
        publishClock(t)
        setCurrentTime(t)
        void nativeSeek(t)
        return
      }
      if (!audio) return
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
    // Prefer disk — never pull HTTP just for a palette wash when art is cached
    const url = cachedCoverSrc(coverId, 200) ?? (isNativeShell() ? null : coverArtUrl(cfg, coverId, 200))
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
      if (!audio || isCasting() || nativeAudioRef.current) return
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
      if (intentionalPauseRef.current || isCasting() || nativeAudioRef.current) return
      const audio = audioRef.current
      if (!audio) return
      if (!usePlayerStore.getState().isPlaying) return
      if (document.visibilityState === 'hidden') return
      window.setTimeout(() => {
        if (intentionalPauseRef.current || nativeAudioRef.current) return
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
      // Native AVPlayer owns audio — don't try to revive muted HTML5.
      if (!a || isCasting() || nativeAudioRef.current) return
      if (!usePlayerStore.getState().isPlaying) {
        stallRef.current = { time: -1, since: 0 }
        return
      }
      // iOS sometimes reaches ended without delivering the event (esp. after
      // dual-element swaps). Advance the queue instead of sitting silent —
      // unless we just handed off: that spurious mid-song ended must recover,
      // not skip (see handoff → ended-suppressed → early-ended @ ~4s logs).
      if (a.ended && !endingRef.current && !ignoreEndedRef.current && loadedSongIdRef.current) {
        const sinceHandoff = Date.now() - lastHandoffAtRef.current
        if (sinceHandoff >= 0 && sinceHandoff < 4000) {
          const pos =
            savedPosRef.current ||
            usePlayerStore.getState().currentTime ||
            mediaTime(a) ||
            0
          logPlayback('ended-watchdog-handoff-recover', {
            songId: loadedSongIdRef.current,
            title: songRef.current?.title,
            pos: Math.round(pos * 10) / 10,
            sinceHandoff,
            hidden,
          })
          // Bad local after stream-to-download is the usual cause
          markLocalTrackBroken(loadedSongIdRef.current)
          recoverStreamRef.current(`post-handoff ended (${sinceHandoff}ms)`)
          return
        }
        logPlayback('ended-watchdog', {
          songId: loadedSongIdRef.current,
          title: songRef.current?.title,
          hidden,
        })
        handleEndedRef.current()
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
  // On iOS native, MPRemoteCommandCenter owns transport — WebKit Media Session
  // pause on background was stopping AVPlayer whenever the app was closed.
  useEffect(() => {
    if (!('mediaSession' in navigator)) return

    if (!mediaHandlersBoundRef.current) {
      mediaHandlersBoundRef.current = true

      const bindWebTransport = () => {
        navigator.mediaSession.setActionHandler('play', () => {
          setPlaying(true)
          if (isCasting()) return
          const a = audioRef.current
          if (!a) return
          const saved = savedPosRef.current
          if (a.currentTime < 0.75 && saved - mediaTime(a) > 1.5) {
            seekMediaRef.current(a, saved)
          }
          void a.play().catch(() => {})
        })

        navigator.mediaSession.setActionHandler('pause', () => {
          setPlaying(false)
          if (isCasting()) return
          const a = audioRef.current
          if (a) {
            savedPosRef.current = a.currentTime ? mediaTime(a) : savedPosRef.current
            pauseIntentionally(a)
          }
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
      }

      if (isNativeStreamPlayerAvailable() && isNativeShell()) {
        // Clear WebKit handlers so backgrounding cannot nativePause().
        try {
          navigator.mediaSession.setActionHandler('play', null)
          navigator.mediaSession.setActionHandler('pause', null)
          navigator.mediaSession.setActionHandler('seekto', null)
          navigator.mediaSession.setActionHandler('previoustrack', null)
          navigator.mediaSession.setActionHandler('nexttrack', null)
        } catch {
          /* ignore */
        }
      } else {
        bindWebTransport()
        navigator.mediaSession.setActionHandler('previoustrack', () => {
          usePlayerStore.getState().prev()
        })
        navigator.mediaSession.setActionHandler('nexttrack', () => {
          usePlayerStore.getState().next()
        })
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

    void (async () => {
      try {
        let remote = cachedCoverSrc(coverId, 600) || enriched || null
        // Native: land on disk first — never feed Subsonic HTTP to Media Session
        if (!remote && cfg && coverId && isNativeShell()) {
          remote = await ensureCoverCached(cfg, coverId, 600)
        }
        if (!remote && cfg && coverId && !isNativeShell()) {
          remote = coverArtUrl(cfg, coverId, 600)
        }
        if (!remote || cancelled) return

        const cfHeaders = cfg ? musicDirectHeaders(cfg) : undefined
        if (isNativeShell()) {
          const blob = await fetchCoverBlob(remote, cfHeaders)
          const src = await coverBlobToDataUrl(blob)
          if (cancelled) return
          pushWidgetArtwork(song.id, src)
          castArtworkDataUrlRef.current = { songId: song.id, dataUrl: src }
          if (isCasting()) {
            const st = usePlayerStore.getState()
            void nativeSetNowPlaying({
              songId: song.id,
              title: song.title,
              artist: song.artist || 'Unknown artist',
              album: song.album || '',
              position: rendererTime(),
              duration:
                st.duration > 0 ? st.duration : song.duration || 0,
              isPlaying: st.isPlaying,
              artworkUrl: src,
            })
          }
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

  // While casting, keep MPNowPlayingInfoCenter in sync with the receiver so
  // lock screen / Dynamic Island still show the bedroom track.
  useEffect(() => {
    if (!casting || !isNativeShell() || !isNativeStreamPlayerAvailable()) return
    if (!song) return

    const cfg = useConfigStore.getState().server
    const artId = song.coverArt || song.albumId
    const cachedArt =
      castArtworkDataUrlRef.current?.songId === song.id
        ? castArtworkDataUrlRef.current.dataUrl
        : undefined
    const headers = {
      ...getHostAccessHeaders(),
      ...(getToken() ? { Authorization: `Bearer ${getToken()}` } : {}),
    }
    const artworkUrl =
      cachedArt ||
      (cfg && artId ? coverArtUrl(cfg, artId, 300) ?? undefined : undefined)

    const push = (withArt: boolean) => {
      const st = usePlayerStore.getState()
      const dur =
        st.duration > 0 ? st.duration : song.duration && song.duration > 0 ? song.duration : 0
      void nativeSetNowPlaying({
        songId: song.id,
        title: song.title,
        artist: song.artist || 'Unknown artist',
        album: song.album || '',
        position: rendererTime(),
        duration: dur,
        isPlaying: st.isPlaying,
        artworkUrl: withArt ? artworkUrl : undefined,
        headers: withArt && artworkUrl && !artworkUrl.startsWith('data:') ? headers : undefined,
      })
    }

    push(true)
    const id = window.setInterval(() => push(false), 4_000)
    return () => window.clearInterval(id)
  }, [casting, song, isPlaying, songId])

  useEffect(() => {
    if (!('mediaSession' in navigator)) return
    navigator.mediaSession.playbackState = isPlaying ? 'playing' : 'paused'
  }, [isPlaying])

  const handleEnded = () => {
    if (ignoreEndedRef.current) {
      logPlayback('ended-suppressed', {
        songId,
        title: songRef.current?.title,
      })
      return
    }
    if (endingRef.current) return
    endingRef.current = true
    const finish = () => {
      endingRef.current = false
    }

    const audio = audioRef.current
    const expected =
      (song?.duration && song.duration > 0 ? song.duration : uiDuration) || 0
    // WKWebView often zeros currentTime when firing `ended`. Trust the last
    // heard playhead so a natural finish isn't mistaken for an early abort
    // (that path recovered from 0 and never advanced the queue).
    const elementPos = audio ? mediaTime(audio) : 0
    const pos = Math.max(
      elementPos,
      savedPosRef.current || 0,
      getClockTime() || 0,
      usePlayerStore.getState().currentTime || 0,
    )
    const elementDur =
      audio && Number.isFinite(audio.duration) && audio.duration > 0
        ? baseOffsetRef.current + audio.duration
        : 0
    const listenedMs = trackLoadedAtRef.current
      ? Date.now() - trackLoadedAtRef.current
      : 0
    // If we've been on this src for most of the expected duration but the
    // playhead reads ~0 (iOS ended quirk), treat it as a real finish.
    const naturalByListen =
      expected > 20 && listenedMs >= Math.min(expected * 0.75, expected - 8) * 1000
    const naturalByMeta = expected > 0 && pos >= expected * 0.88
    const naturalByElement =
      elementDur > 20 && (pos >= elementDur * 0.88 || elementPos >= elementDur - 0.75)
    const isNaturalEnd =
      naturalByMeta ||
      naturalByElement ||
      naturalByListen ||
      (expected > 0 && expected <= 20 && pos >= 1)

    // Premature end — recover instead of advancing. Src teardown used to slip
    // through with pos≈0; ignoreEnded covers most of those, and a near-zero
    // best-known position with no real progress is treated as teardown noise.
    // Also treat capacitor file URLs as local even if the catalogue entry was
    // just evicted (playback-cache used to delete the playing file).
    const wasLocalUrl = Boolean(streamUrlRef.current && !/^https?:/i.test(streamUrlRef.current))
    if (!isNaturalEnd && expected > 20) {
      if (pos < 2 && elementPos < 2 && listenedMs < 3000) {
        logPlayback('ended-ignored-teardown', {
          songId,
          title: songRef.current?.title,
          elementPos: Math.round(elementPos * 10) / 10,
          expected: Math.round(expected),
          listenedMs,
        })
        finish()
        return
      }
      const local = songId ? localTrackSrc(songId) : null
      if ((local || wasLocalUrl) && songId) {
        // Truncated/corrupt/deleted download — don't reload the same bad file
        if (recoverCountRef.current >= 1 || pos < 2 || (wasLocalUrl && !local)) {
          markLocalTrackBroken(songId)
        }
        logPlayback('early-ended', {
          songId,
          title: songRef.current?.title,
          pos: Math.round(pos * 10) / 10,
          elementPos: Math.round(elementPos * 10) / 10,
          expected: Math.round(expected),
          via: wasLocalUrl && !local ? 'evicted-local' : 'download',
        })
        if (isOffline()) {
          skipUnavailableTrack(usePlayerStore.getState(), 'local-failed')
          finish()
          return
        }
        recoverStream(`early ended local (expected ${expected.toFixed(0)}s)`)
        finish()
        return
      }
      logPlayback('early-ended', {
        songId,
        title: songRef.current?.title,
        pos: Math.round(pos * 10) / 10,
        elementPos: Math.round(elementPos * 10) / 10,
        expected: Math.round(expected),
        via: 'stream',
      })
      recoverStream(`early ended (expected ${expected.toFixed(0)}s)`)
      finish()
      return
    }

    logPlayback('natural-end', {
      songId,
      title: songRef.current?.title,
      pos: Math.round(pos * 10) / 10,
      elementPos: Math.round(elementPos * 10) / 10,
      expected: Math.round(expected),
      listenedMs,
      via: naturalByListen && !naturalByMeta ? 'listened' : naturalByElement ? 'element' : 'meta',
    })

    // Finished playhead must not seed the next track's start position.
    nativePosRef.current = null
    savedPosRef.current = 0
    publishClock(0)

    if (usePlayerStore.getState().repeat === 'one' && audio) {
      // Each loop is its own play: count this one, arm the next
      usePlayerStore.getState().submitScrobble(server)
      usePlayerStore.setState({ scrobbled: false })
      seekMedia(audio, 0)
      publishClock(0)
      setCurrentTime(0)
      setPlaying(true)
      trackLoadedAtRef.current = Date.now()
      endingRef.current = false
      void safePlay(audio, playGenerationRef.current)
      return
    }
    onEndedStore(server)
    // next() will remount src via the songId effect; allow ended again after
    window.setTimeout(finish, 500)
  }
  handleEndedRef.current = handleEnded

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
    // Local file errors are often transient on iOS (handoff / interruption).
    // Retry the same file first; only mark broken + stream (or skip offline)
    // after a hard decode failure or a second error.
    const playingLocal = Boolean(streamUrlRef.current && !/^https?:/i.test(streamUrlRef.current))
    if (playingLocal) {
      const hardFail = decodeFailed
      logPlayback('local-file-error', {
        songId,
        code,
        hardFail,
        attempt: recoverCountRef.current,
      })
      if (!hardFail && recoverCountRef.current < 1) {
        recoverStream(`local transient (code ${code})`)
        return
      }
      markLocalTrackBroken(songId)
      if (isOffline()) {
        if (usePlayerStore.getState().isPlaying) {
          skipUnavailableTrack(usePlayerStore.getState(), 'local-failed')
        } else {
          setPlaying(false)
        }
        return
      }
      // Online last resort — stream rather than skipping a healthy track
      recoverStream(`downloaded file failed (code ${code})`)
      return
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
      const max =
        displayDuration ||
        (song?.duration && song.duration > 0 ? song.duration : 0) ||
        t
      const clamped = Math.max(0, Math.min(Number(t) || 0, max > 0 ? max : Number(t) || 0))
      if (nativeAudioRef.current) {
        if (opts?.dragging) draggingRef.current = true
        const sid = loadedSongIdRef.current || song?.id || ''
        if (sid) {
          nativePosRef.current = {
            songId: sid,
            t: clamped,
            at: Date.now(),
            dur: max || (nativePosRef.current?.songId === sid ? nativePosRef.current.dur : 0),
            playing: usePlayerStore.getState().isPlaying,
          }
        }
        savedPosRef.current = clamped
        publishClock(clamped)
        setCurrentTime(clamped)
        if (!opts?.dragging) void nativeSeek(clamped)
        return
      }
      const audio = audioRef.current
      if (!audio) return
      // Prefer live element duration; fall back to library metadata
      const mediaDur = Number.isFinite(audio.duration) && audio.duration > 0
        ? mediaDuration(audio)
        : 0
      const elMax =
        mediaDur ||
        displayDuration ||
        (song?.duration && song.duration > 0 ? song.duration : 0) ||
        t
      const elClamped = Math.max(
        0,
        Math.min(Number(t) || 0, elMax > 0 ? elMax : Number(t) || 0),
      )
      if (opts?.dragging) draggingRef.current = true
      const rel = elClamped - baseOffsetRef.current
      const needsRestart =
        seeksViaOffset(songRef.current) &&
        (rel < 0 || !(inRanges(audio.seekable, rel) || inRanges(audio.buffered, rel)))
      if (needsRestart && draggingRef.current) {
        // Restarting the transcode on every drag tick would thrash the server
        pendingLocalSeekRef.current = elClamped
      } else {
        pendingLocalSeekRef.current = null
        seekMediaRef.current(audio, elClamped, true)
      }
      savedPosRef.current = elClamped
      publishClock(elClamped)
      setCurrentTime(elClamped)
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
    if (nativeAudioRef.current) {
      const t = nativePosRef.current?.t ?? getClockTime()
      if (t >= 0) void nativeSeek(t)
      return
    }
    const local = pendingLocalSeekRef.current
    pendingLocalSeekRef.current = null
    const audio = audioRef.current
    if (local != null && audio && !isCasting()) seekMediaRef.current(audio, local)
  }, [])

  const scrubDragging = useCallback(
    (t: number) => scrub(t, { dragging: true }),
    [scrub],
  )

  /** Ignore events from the standby slot — only the active element drives playback UI */
  const ifActive =
    (fn: (e: SyntheticEvent<HTMLAudioElement>) => void) =>
    (e: SyntheticEvent<HTMLAudioElement>) => {
      if (e.currentTarget !== audioRef.current) return
      fn(e)
    }

  const audioSlotProps = {
    preload: 'auto' as const,
    playsInline: true,
    onPlay: ifActive((e) => audioEngine.attach(e.currentTarget)),
    onPlaying: ifActive(() => handlePlaying()),
    // Fires while audio plays with the screen locked — unlike setInterval
    onTimeUpdate: ifActive((e) => {
      const el = e.currentTarget
      maybeArmLiveHandoff(el)
      maybeWarmUpcoming(el)
      maybeArmGaplessNext(el)
    }),
    onDurationChange: ifActive((e) => syncDuration(e.currentTarget)),
    onLoadedMetadata: ifActive((e) => {
      audioEngine.attach(e.currentTarget)
      syncDuration(e.currentTarget)
    }),
    onWaiting: ifActive((e) => {
      if (waitingRef.current || e.currentTarget.paused) return
      waitingRef.current = {
        songId: loadedSongIdRef.current,
        at: mediaTime(e.currentTarget),
        since: Date.now(),
      }
    }),
    onEnded: ifActive(() => handleEnded()),
    onError: ifActive(() => handleError()),
    onStalled: () => {
      /* browser will retry; avoid tearing down src */
    },
  }

  return (
    <>
      <audio
        ref={(el) => {
          slotARef.current = el
          if (activeSlotRef.current === 'a') audioRef.current = el
        }}
        {...audioSlotProps}
      />
      <audio
        ref={(el) => {
          slotBRef.current = el
          if (activeSlotRef.current === 'b') audioRef.current = el
        }}
        {...audioSlotProps}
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
          stageOpen={Boolean(stageSource)}
          onOpenStage={() => openStage('button')}
        />
      )}
      {stageSource && song && !isTvShell() && (
        <NowPlayingStage onClose={closeStage} />
      )}

      <footer className={`player-bar ${song ? 'has-track' : ''}`}>
        <div className="player-track">
          {song ? (
            <button
              type="button"
              className="player-track-btn"
              onClick={(e) => {
                // Drop sticky iOS focus/hover before NP covers the bar
                ;(e.currentTarget as HTMLButtonElement).blur()
                // Landscape phone is often >720px → desktop NP with every control;
                // go straight to the remote-style stage instead.
                if (shouldUsePhoneLandscapeStage()) openStage('button')
                else setNowPlayingOpen(true)
              }}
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
