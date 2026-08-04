import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type CSSProperties,
} from 'react'
import { useConfigStore } from '../stores/config'
import { consumeRestoredTime, usePlayerStore } from '../stores/player'
import { useEnrichmentStore } from '../stores/enrichment'
import { prefetchStream, preloadTrackAudio, streamUrl } from '../api/subsonic'
import { CoverArt } from './CoverArt'
import { formatTime } from '../lib/format'
import { prefetchLyrics } from '../lib/lyrics'
import {
  bufferedAhead,
  waitForPlaybackReady,
} from '../lib/audio-buffer'
import { useLikedStore } from '../stores/liked'
import { streamMaxBitRate, usePrefsStore } from '../stores/prefs'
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
} from './Icons'
import { QueuePanel } from './QueuePanel'
import { NowPlaying } from './NowPlaying'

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
  const playLockRef = useRef(false)
  const recoverCountRef = useRef(0)
  /** When true, ignore the next audio 'pause' event (intentional stop / track change) */
  const intentionalPauseRef = useRef(false)
  /** Last known good position — restored if iOS resets currentTime on lock-screen play */
  const savedPosRef = useRef(0)
  const mediaHandlersBoundRef = useRef(false)
  const [uiTime, setUiTime] = useState(0)
  const [uiDuration, setUiDuration] = useState(0)
  const streamQuality = usePrefsStore((s) => s.streamQuality)
  const keepAwake = usePrefsStore((s) => s.keepAwake)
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

  const togglePlay = usePlayerStore((s) => s.togglePlay)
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

  const streamOpts = useCallback(() => {
    const maxBitRate = streamMaxBitRate(streamQuality)
    return {
      maxBitRate,
      format: (maxBitRate ? 'mp3' : 'raw') as 'mp3' | 'raw',
    }
  }, [streamQuality])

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
        fetchExternal: (sg) => useEnrichmentStore.getState().ensureLyrics(sg),
        // Must include external LRCLIB after empty local-library lyrics stubs
        maxAttempts: 3,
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
  useEffect(() => {
    if (!server) return
    const iv = window.setInterval(() => {
      const audio = audioRef.current
      if (!audio) return
      const st = usePlayerStore.getState()
      if (!st.isPlaying) return
      const dur = Number.isFinite(audio.duration) ? audio.duration : 0
      if (dur <= 0) return
      const ahead = bufferedAhead(audio)
      const remaining = dur - audio.currentTime
      // Need a solid buffer on the current track first; prefer late warm-up
      // so we don't compete mid-track on slow links
      const healthy =
        (ahead >= 12 && remaining <= 60) || remaining <= 35
      if (!healthy) return
      const nextSong = st.queue[st.queueIndex + 1]
      if (!nextSong || warmedNextRef.current === nextSong.id) return
      warmedNextRef.current = nextSong.id
      const opts = streamOpts()
      prefetchStream(server, nextSong.id, opts)
      preloadTrackAudio(server, nextSong.id, opts)
    }, 2500)
    return () => window.clearInterval(iv)
  }, [server, streamOpts])

  useEffect(() => {
    if (!server || !autoplay) return
    void refillAutoplay(server)
  }, [server, autoplay, queueIndex, queue.length, refillAutoplay])

  const safePlay = useCallback(
    async (audio: HTMLAudioElement, generation: number) => {
      if (playLockRef.current) return false
      playLockRef.current = true
      try {
        // Avoid stacking play() promises on the same element
        if (!audio.paused && !audio.ended) {
          return generation === playGenerationRef.current
        }
        await audio.play()
        if (generation !== playGenerationRef.current) {
          intentionalPauseRef.current = true
          audio.pause()
          intentionalPauseRef.current = false
          return false
        }
        if (!usePlayerStore.getState().isPlaying) {
          intentionalPauseRef.current = true
          audio.pause()
          queueMicrotask(() => {
            intentionalPauseRef.current = false
          })
          return false
        }
        return true
      } catch (err) {
        const name = err instanceof DOMException ? err.name : ''
        if (name === 'AbortError') return false
        if (generation === playGenerationRef.current) {
          // Don't flip to paused on transient errors — let recover handle it
          console.warn('[cirrus] play() failed', err)
        }
        return false
      } finally {
        playLockRef.current = false
      }
    },
    [],
  )

  // UI clock from element — throttled to ~5Hz. The old loop called
  // setUiTime with a fresh float every animation frame, re-rendering the
  // whole player bar at 60fps for the lifetime of the app.
  const lastUiTimeRef = useRef(-1)
  useEffect(() => {
    let raf = 0
    const tick = () => {
      const audio = audioRef.current
      if (audio && !draggingRef.current) {
        const t = audio.currentTime || 0
        const d = Number.isFinite(audio.duration) ? audio.duration : 0
        if (Math.abs(t - lastUiTimeRef.current) >= 0.2) {
          lastUiTimeRef.current = t
          setUiTime(t)
        }
        if (d > 0) setUiDuration(d)
        const storeT = usePlayerStore.getState().currentTime
        if (Math.abs(t - storeT) >= 0.75) {
          setCurrentTime(t)
        }
      }
      raf = requestAnimationFrame(tick)
    }
    raf = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(raf)
  }, [setCurrentTime])

  // Load track ONLY when song id changes (never on play/pause)
  useEffect(() => {
    const audio = audioRef.current
    const cfg = useConfigStore.getState().server
    if (!audio) return

    if (!cfg || !songId) {
      loadedSongIdRef.current = null
      streamUrlRef.current = null
      intentionalPauseRef.current = true
      audio.pause()
      audio.removeAttribute('src')
      audio.load()
      intentionalPauseRef.current = false
      setUiTime(0)
      savedPosRef.current = 0
      return
    }

    // Already loaded this track — do not touch src (prevents mid-song restarts)
    if (loadedSongIdRef.current === songId && streamUrlRef.current) {
      return
    }

    const generation = ++playGenerationRef.current
    loadedSongIdRef.current = songId
    lastSeekTokenRef.current = usePlayerStore.getState().seekToken
    recoverCountRef.current = 0
    savedPosRef.current = 0

    const opts = streamOpts()
    const src = streamUrl(cfg, songId, opts)
    streamUrlRef.current = src
    warmedNextRef.current = null

    // NOTE: no prefetchStream here — the <audio> element is about to request
    // this exact URL itself. A parallel range fetch doubled server load
    // (a second transcode/read of the same track) at the worst moment.

    intentionalPauseRef.current = true
    audio.pause()
    audio.preload = 'auto'
    // Avoid double-load thrash: set src then load once
    if (audio.src !== src) {
      audio.src = src
    }
    audio.load()
    intentionalPauseRef.current = false

    // Reload restore: put the needle back where the last session left off
    const resumeAt = consumeRestoredTime(songId)
    if (resumeAt && resumeAt > 3) {
      savedPosRef.current = resumeAt
      setUiTime(resumeAt)
      setCurrentTime(resumeAt)
      audio.addEventListener(
        'loadedmetadata',
        () => {
          try {
            audio.currentTime = resumeAt
          } catch {
            /* ignore */
          }
        },
        { once: true },
      )
    } else {
      setUiTime(0)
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
        void safePlay(audio, generation).then((ok) => {
          if (ok) onPlayStart(cfg)
        })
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
    // Intentionally only songId — quality changes apply on next track
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [songId, safePlay, setCurrentTime, onPlayStart, streamOpts])

  // Hard restart only when seekToken bumps (user prev / re-tap same song)
  useEffect(() => {
    const audio = audioRef.current
    if (!audio || !songId) return
    if (seekToken === lastSeekTokenRef.current) return
    if (loadedSongIdRef.current !== songId) return
    lastSeekTokenRef.current = seekToken

    try {
      audio.currentTime = 0
    } catch {
      /* ignore */
    }
    setUiTime(0)
    setCurrentTime(0)
    if (usePlayerStore.getState().isPlaying) {
      void safePlay(audio, playGenerationRef.current)
    }
  }, [seekToken, songId, safePlay, setCurrentTime])

  // Play / pause intent
  useEffect(() => {
    const audio = audioRef.current
    if (!audio || !songId) return
    if (loadedSongIdRef.current !== songId) return
    const generation = playGenerationRef.current
    if (isPlaying) {
      if (audio.paused) void safePlay(audio, generation)
    } else if (!audio.paused) {
      intentionalPauseRef.current = true
      audio.pause()
      // Clear on next tick so accidental pause events after user pause still respect isPlaying
      queueMicrotask(() => {
        intentionalPauseRef.current = false
      })
    }
  }, [isPlaying, songId, safePlay])

  // Volume + iOS background-friendly attributes
  useEffect(() => {
    const audio = audioRef.current
    if (!audio) return
    audio.volume = muted ? 0 : volume
    audio.setAttribute('playsinline', 'true')
    audio.setAttribute('webkit-playsinline', 'true')
    audio.setAttribute('x-webkit-airplay', 'allow')
  }, [volume, muted])

  // Track position continuously for lock-screen restore
  useEffect(() => {
    if (uiTime > 0.5) savedPosRef.current = uiTime
  }, [uiTime])

  // Global keyboard bridge: arrow seek + queue toggle come from App shortcuts
  useEffect(() => {
    const onSeekBy = (e: Event) => {
      const audio = audioRef.current
      const delta = Number((e as CustomEvent).detail) || 0
      if (!audio || !delta) return
      const max = Number.isFinite(audio.duration) ? audio.duration : Infinity
      const t = Math.max(0, Math.min(audio.currentTime + delta, max))
      try {
        audio.currentTime = t
      } catch {
        /* ignore */
      }
      savedPosRef.current = t
      setUiTime(t)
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

  // Per-track ambient tint — deterministic hue from the song id drives the
  // aurora background (CSS transitions the hue-rotate smoothly).
  useEffect(() => {
    const root = document.documentElement
    if (!songId) {
      root.style.setProperty('--tint-rot', '0deg')
      return
    }
    let h = 0
    for (let i = 0; i < songId.length; i++) {
      h = (h * 31 + songId.charCodeAt(i)) >>> 0
    }
    root.style.setProperty('--tint-rot', `${h % 360}deg`)
  }, [songId])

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
      if (saved > 1.5 && audio.currentTime < 0.75) {
        try {
          audio.currentTime = saved
        } catch {
          /* ignore */
        }
      }
    }

    const resumeIfNeeded = () => {
      const audio = audioRef.current
      if (!audio) return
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
      if (intentionalPauseRef.current) return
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

    // Gentle watchdog — only when foreground so lock-screen pause stays paused
    const watchdog = window.setInterval(() => {
      if (document.visibilityState === 'hidden') return
      const a = audioRef.current
      if (!a) return
      if (!usePlayerStore.getState().isPlaying) return
      if (a.paused && !a.ended && a.readyState >= 2) {
        restorePositionIfReset(a)
        void a.play().catch(() => {})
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
        if (!a) return
        // Restore position if iOS reset the element to 0
        const saved = savedPosRef.current
        if (saved > 1.5 && a.currentTime < 0.75) {
          try {
            a.currentTime = saved
          } catch {
            /* ignore */
          }
        }
        void a.play().catch(() => {})
      })

      navigator.mediaSession.setActionHandler('pause', () => {
        intentionalPauseRef.current = true
        setPlaying(false)
        const a = audioRef.current
        if (a) {
          savedPosRef.current = a.currentTime || savedPosRef.current
          a.pause()
        }
        queueMicrotask(() => {
          intentionalPauseRef.current = false
        })
      })

      navigator.mediaSession.setActionHandler('previoustrack', () => {
        usePlayerStore.getState().prev()
      })
      navigator.mediaSession.setActionHandler('nexttrack', () => {
        usePlayerStore.getState().next()
      })

      try {
        navigator.mediaSession.setActionHandler('seekto', (details) => {
          const a = audioRef.current
          if (!a || details.seekTime == null) return
          a.currentTime = details.seekTime
          savedPosRef.current = details.seekTime
          setCurrentTime(details.seekTime)
          setUiTime(details.seekTime)
        })
      } catch {
        /* older browsers */
      }

      // Explicit seek ± — prevents iOS from mapping these to track restart
      try {
        navigator.mediaSession.setActionHandler('seekbackward', (d) => {
          const a = audioRef.current
          if (!a) return
          const nextT = Math.max(0, a.currentTime - (d.seekOffset || 10))
          a.currentTime = nextT
          savedPosRef.current = nextT
          setCurrentTime(nextT)
        })
        navigator.mediaSession.setActionHandler('seekforward', (d) => {
          const a = audioRef.current
          if (!a) return
          const nextT = Math.min(a.duration || 1e9, a.currentTime + (d.seekOffset || 10))
          a.currentTime = nextT
          savedPosRef.current = nextT
          setCurrentTime(nextT)
        })
      } catch {
        /* ignore */
      }
    }

    return () => {
      /* keep handlers for app lifetime — do not null them on re-render */
    }
  }, [setPlaying, setCurrentTime])

  // Metadata + playbackState only (no handler rebind)
  useEffect(() => {
    if (!('mediaSession' in navigator) || !song) return
    navigator.mediaSession.metadata = new MediaMetadata({
      title: song.title,
      artist: song.artist || 'Unknown artist',
      album: song.album || '',
    })
    navigator.mediaSession.playbackState = isPlaying ? 'playing' : 'paused'
  }, [song, isPlaying])

  const recoverStream = useCallback(() => {
    const audio = audioRef.current
    const cfg = useConfigStore.getState().server
    if (!audio || !cfg || !songId) return
    if (loadedSongIdRef.current !== songId) return
    if (recoverCountRef.current >= 2) {
      setPlaying(false)
      return
    }
    recoverCountRef.current += 1
    const t = audio.currentTime || usePlayerStore.getState().currentTime || 0
    // Re-use same stable stream URL (do not regenerate auth mid-play)
    const src = streamUrlRef.current || streamUrl(cfg, songId, streamOpts())
    streamUrlRef.current = src
    const generation = playGenerationRef.current
    audio.src = src
    audio.load()
    const onMeta = () => {
      try {
        if (t > 1) audio.currentTime = t
      } catch {
        /* ignore */
      }
      if (usePlayerStore.getState().isPlaying) {
        void safePlay(audio, generation)
      }
    }
    audio.addEventListener('loadedmetadata', onMeta, { once: true })
  }, [songId, safePlay, setPlaying, streamOpts])

  const handleEnded = () => {
    const audio = audioRef.current
    const expected =
      (song?.duration && song.duration > 0 ? song.duration : uiDuration) || 0
    const pos = audio?.currentTime ?? uiTime

    // Early "ended" (proxy drop / network) — resume instead of restarting queue
    if (expected > 20 && pos > 2 && pos < expected * 0.88) {
      console.warn('[cirrus] early ended at', pos, 'of', expected, '— recovering')
      recoverStream()
      return
    }

    if (usePlayerStore.getState().repeat === 'one' && audio) {
      try {
        audio.currentTime = 0
      } catch {
        /* ignore */
      }
      setUiTime(0)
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
    // Keep trying while backgrounded — iOS often errors mid-buffer then recovers
    if (usePlayerStore.getState().isPlaying) {
      // Defer slightly so we don't fight a transient network blip
      window.setTimeout(() => {
        if (!usePlayerStore.getState().isPlaying) return
        if (loadedSongIdRef.current !== songId) return
        recoverStream()
      }, document.visibilityState === 'hidden' ? 400 : 150)
      return
    }
    setPlaying(false)
  }

  const displayDuration = uiDuration || song?.duration || 0
  const progress = displayDuration > 0 ? (uiTime / displayDuration) * 100 : 0

  // Publish playback position for lock-screen scrubber
  useEffect(() => {
    if (!('mediaSession' in navigator) || !('setPositionState' in navigator.mediaSession))
      return
    if (!displayDuration || !Number.isFinite(displayDuration) || displayDuration <= 0) return
    try {
      navigator.mediaSession.setPositionState({
        duration: displayDuration,
        playbackRate: 1,
        position: Math.max(0, Math.min(uiTime, displayDuration)),
      })
    } catch {
      /* ignore invalid state */
    }
  }, [uiTime, displayDuration, isPlaying])

  const scrub = (t: number) => {
    const audio = audioRef.current
    if (!audio) return
    const clamped = Math.max(0, Math.min(t, displayDuration || t))
    try {
      audio.currentTime = clamped
    } catch {
      /* ignore */
    }
    setUiTime(clamped)
    setCurrentTime(clamped)
  }

  return (
    <>
      <audio
        ref={audioRef}
        preload="auto"
        playsInline
        onDurationChange={(e) => {
          const d = e.currentTarget.duration
          if (Number.isFinite(d) && d > 0) {
            setUiDuration(d)
            setDuration(d)
          }
        }}
        onLoadedMetadata={(e) => {
          const d = e.currentTarget.duration
          if (Number.isFinite(d) && d > 0) {
            setUiDuration(d)
            setDuration(d)
          }
        }}
        onEnded={handleEnded}
        onError={handleError}
        onStalled={() => {
          /* browser will retry; avoid tearing down src */
        }}
      />

      {queueOpen && <QueuePanel onClose={() => setQueueOpen(false)} />}
      {nowPlayingOpen && song && (
        <NowPlaying
          song={song}
          isPlaying={isPlaying}
          currentTime={uiTime}
          duration={displayDuration}
          onClose={() => setNowPlayingOpen(false)}
          onTogglePlay={togglePlay}
          onSeek={scrub}
        />
      )}

      <footer className="player-bar">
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
                  <span className="player-title-text">{song.title}</span>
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

        <div className="player-controls">
          <div className="player-buttons">
            <button
              type="button"
              className={`icon-btn player-btn-secondary ${shuffle ? 'active' : ''}`}
              onClick={toggleShuffle}
              title="Shuffle"
            >
              <IconShuffle size={16} />
            </button>
            <button
              type="button"
              className="icon-btn player-btn-secondary"
              onClick={prev}
              title="Previous"
            >
              <IconSkipBack size={18} />
            </button>
            <button
              type="button"
              className="icon-btn play-btn"
              onClick={togglePlay}
              disabled={!song}
              title={isPlaying ? 'Pause' : 'Play'}
            >
              {isPlaying ? <IconPause size={20} /> : <IconPlay size={20} />}
            </button>
            <button
              type="button"
              className="icon-btn player-btn-secondary"
              onClick={next}
              title="Next"
            >
              <IconSkipForward size={18} />
            </button>
            <button
              type="button"
              className={`icon-btn player-btn-secondary ${repeat !== 'off' ? 'active' : ''}`}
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
          <div className="player-progress">
            <span className="time">{formatTime(uiTime)}</span>
            <input
              type="range"
              min={0}
              max={displayDuration || 0}
              step={0.1}
              value={Number.isFinite(uiTime) ? uiTime : 0}
              disabled={!song}
              onPointerDown={() => {
                draggingRef.current = true
              }}
              onPointerUp={() => {
                draggingRef.current = false
              }}
              onChange={(e) => scrub(Number(e.target.value))}
              style={{ '--progress': `${progress}%` } as CSSProperties}
            />
            <span className="time">{formatTime(displayDuration)}</span>
          </div>
        </div>

        <div className="player-extra">
          {song && (
            <button
              type="button"
              className={`icon-btn ${songLiked ? 'liked' : ''}`}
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
            className={`icon-btn ${autoplay ? 'active' : ''}`}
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
            className={`icon-btn ${queueOpen ? 'active' : ''}`}
            onClick={() => toggleQueueOpen()}
            title="Queue"
            aria-label={queueOpen ? 'Close queue' : 'Open queue'}
            aria-pressed={queueOpen}
          >
            <IconQueue size={18} />
          </button>
          <button type="button" className="icon-btn" onClick={toggleMute} title="Mute">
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
