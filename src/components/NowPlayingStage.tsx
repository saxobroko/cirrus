/**
 * Full-screen stage opened from mobile Now Playing.
 * Same chrome as /remote, but local-first: shows this session’s song
 * immediately (including when cast to a receiver). Other online devices
 * stay selectable via presence.
 */
import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
} from 'react'
import { createPortal } from 'react-dom'
import type { Song } from '../api/types'
import {
  fetchPresenceServerTime,
  listPresenceDevices,
  openPresenceSse,
  presenceSongToSong,
  sendPresenceCommand,
  type PresenceDevice,
  type PresencePlaybackState,
} from '../api/presence'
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
import { publishClock, startClock, usePlaybackTime } from '../lib/playback-clock'
import { recordServerTimeSample, serverNow } from '../lib/server-clock'
import { isExplicit } from '../lib/explicit'
import { formatTime } from '../lib/format'
import { useConfigStore } from '../stores/config'
import { useEnrichmentStore } from '../stores/enrichment'
import { usePlayerStore } from '../stores/player'
import { usePrefsStore } from '../stores/prefs'
import { getDeviceId, getDeviceName } from '../lib/presence-sync'
import { useOutputStore } from '../lib/renderer-output'
import { useIdleChrome } from '../lib/use-idle-chrome'
import { CoverArt } from './CoverArt'
import { ExplicitBadge } from './ExplicitBadge'
import { SyncedLyricText } from './SyncedLyricText'
import {
  IconChevronLeft,
  IconLyrics,
  IconPause,
  IconPlay,
  IconRepeat,
  IconShuffle,
  IconSkipBack,
  IconSkipForward,
  IconTranslate,
  IconVolume,
  IconVolumeMute,
} from './Icons'

const LOCAL = 'local' as const
const SNAP_THRESHOLD_S = 0.3
const SLEW_TAU_MS = 800

function useActiveLyricIndex(
  lines: LyricLine[],
  synced: boolean,
  offset = 0,
): number {
  const time = usePlaybackTime()
  return useMemo(() => {
    if (!synced) return -1
    const t = Math.max(0, time - 0.08 + offset)
    let idx = -1
    for (let i = 0; i < lines.length; i++) {
      const start = lines[i].start
      if (start == null) continue
      if (start > t) break
      idx = i
    }
    return idx
  }, [lines, synced, time, offset])
}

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

const StageProgress = memo(function StageProgress({
  duration,
  onSeek,
}: {
  duration: number
  onSeek: (t: number) => void
}) {
  const time = usePlaybackTime()
  const max = duration > 0 ? duration : 1
  const pct = Math.min(100, Math.max(0, (time / max) * 100))
  return (
    <div className="now-playing-progress">
      <input
        type="range"
        min={0}
        max={max}
        step={0.1}
        value={Math.min(time, max)}
        onChange={(e) => onSeek(Number(e.target.value))}
        style={{ '--progress': `${pct}%` } as CSSProperties}
        aria-label="Seek"
      />
      <div className="now-playing-times">
        <span>{formatTime(time)}</span>
        <span>{formatTime(duration)}</span>
      </div>
    </div>
  )
})

function interpolateTime(state: PresencePlaybackState | null): number {
  if (!state) return 0
  const base = state.currentTime || 0
  if (!state.isPlaying) return base
  const drift = (serverNow() - state.updatedAt) / 1000
  const max = state.duration > 0 ? state.duration : Infinity
  return Math.min(max, Math.max(0, base + Math.max(0, drift)))
}

function formatOffset(s: number): string {
  return s > 0 ? `+${s.toFixed(1)}s` : `${s.toFixed(1)}s`
}

export function NowPlayingStage({
  onClose,
  embedded = false,
}: {
  onClose: () => void
  /** Apple TV: no close chrome, stay mounted as the only surface */
  embedded?: boolean
}) {
  const server = useConfigStore((s) => s.server)
  const ensureLyrics = useEnrichmentStore((s) => s.ensureLyrics)
  const enrichmentEnabled = useEnrichmentStore((s) => s.enabled)
  const lyricOffset = usePrefsStore((s) => s.lyricOffset)
  const setLyricOffset = usePrefsStore((s) => s.setLyricOffset)
  const lyricsFollowPref = usePrefsStore((s) => s.lyricsFollow)
  const lyricsShowTranslation = usePrefsStore((s) => s.lyricsShowTranslation) ?? true
  const setLyricsShowTranslation = usePrefsStore((s) => s.setLyricsShowTranslation)

  const localSong = usePlayerStore((s) => s.queue[s.queueIndex] ?? null)
  const isPlayingLocal = usePlayerStore((s) => s.isPlaying)
  const durationLocal = usePlayerStore((s) => s.duration)
  const volume = usePlayerStore((s) => s.volume)
  const muted = usePlayerStore((s) => s.muted)
  const shuffle = usePlayerStore((s) => s.shuffle)
  const repeat = usePlayerStore((s) => s.repeat)
  const togglePlay = usePlayerStore((s) => s.togglePlay)
  const seek = usePlayerStore((s) => s.seek)
  const next = usePlayerStore((s) => s.next)
  const prev = usePlayerStore((s) => s.prev)
  const toggleShuffle = usePlayerStore((s) => s.toggleShuffle)
  const cycleRepeat = usePlayerStore((s) => s.cycleRepeat)
  const setVolume = usePlayerStore((s) => s.setVolume)
  const toggleMute = usePlayerStore((s) => s.toggleMute)

  const cast = useOutputStore((s) => s.renderer)
  const selfId = useMemo(() => getDeviceId(), [])
  const localName = cast?.name || getDeviceName()

  const [target, setTarget] = useState<string>(LOCAL)
  const remote = target !== LOCAL
  const [devices, setDevices] = useState<PresenceDevice[]>([])
  const [remoteState, setRemoteState] = useState<PresencePlaybackState | null>(null)
  const [remoteError, setRemoteError] = useState<string | null>(null)

  const others = useMemo(
    () => devices.filter((d) => d.deviceId !== selfId),
    [devices, selfId],
  )

  useEffect(() => {
    let cancelled = false
    const refresh = async () => {
      try {
        const list = await listPresenceDevices()
        if (!cancelled) setDevices(list)
      } catch {
        /* optional — local stage still works */
      }
    }
    void refresh()
    const id = window.setInterval(() => void refresh(), 12_000)
    return () => {
      cancelled = true
      window.clearInterval(id)
    }
  }, [])

  const stateRef = useRef<PresencePlaybackState | null>(null)
  const slewRef = useRef({ residual: 0, at: 0 })

  const displayRemoteTime = useCallback(() => {
    const raw = interpolateTime(stateRef.current)
    const { residual, at } = slewRef.current
    if (!residual) return raw
    const left = residual * Math.exp(-(Date.now() - at) / SLEW_TAU_MS)
    if (Math.abs(left) < 0.005) {
      slewRef.current = { residual: 0, at: 0 }
      return raw
    }
    return Math.max(0, raw - left)
  }, [])

  const applyRemoteState = useCallback(
    (next: PresencePlaybackState | null) => {
      const prev = stateRef.current
      if (prev && next && next.updatedAt < prev.updatedAt) return
      const before = displayRemoteTime()
      stateRef.current = next
      const after = interpolateTime(next)
      const snap =
        !prev ||
        !next ||
        !next.isPlaying ||
        prev.isPlaying !== next.isPlaying ||
        prev.song?.id !== next.song?.id ||
        Math.abs(after - before) > SNAP_THRESHOLD_S
      if (snap) {
        slewRef.current = { residual: 0, at: 0 }
        publishClock(after)
      } else {
        slewRef.current = { residual: after - before, at: Date.now() }
      }
      setRemoteState(next)
    },
    [displayRemoteTime],
  )

  // Only take over the clock while mirroring another device
  useEffect(() => {
    if (!remote) return
    return startClock(displayRemoteTime)
  }, [remote, displayRemoteTime])

  useEffect(() => {
    if (!remote) return
    let cancelled = false
    const sample = async () => {
      const sentAt = Date.now()
      try {
        const now = await fetchPresenceServerTime()
        if (!cancelled) recordServerTimeSample(sentAt, Date.now(), now)
      } catch {
        /* keep estimate */
      }
    }
    void sample()
    const id = window.setInterval(() => void sample(), 30_000)
    return () => {
      cancelled = true
      window.clearInterval(id)
    }
  }, [remote])

  useEffect(() => {
    applyRemoteState(null)
    if (!remote || target === LOCAL) return
    const stop = openPresenceSse('stream', target, {
      onState: applyRemoteState,
      onError: () => setRemoteError('Lost connection to device'),
    })
    return () => {
      stop()
      applyRemoteState(null)
    }
  }, [remote, target, applyRemoteState])

  const remoteSong: Song | null = remoteState?.song
    ? (() => {
        const s = presenceSongToSong(remoteState.song)
        return s.duration || !remoteState.duration
          ? s
          : { ...s, duration: remoteState.duration }
      })()
    : null

  const song = remote ? remoteSong : localSong
  const isPlaying = remote ? Boolean(remoteState?.isPlaying) : isPlayingLocal
  const duration = remote
    ? remoteState?.duration && remoteState.duration > 0
      ? remoteState.duration
      : song?.duration || 0
    : durationLocal > 0
      ? durationLocal
      : song?.duration || 0
  const shuffleOn = remote ? Boolean(remoteState?.shuffle) : shuffle
  const repeatMode = remote ? remoteState?.repeat ?? 'all' : repeat
  const vol = remote ? remoteState?.volume ?? 0.8 : volume
  const isMuted = remote ? Boolean(remoteState?.muted) : muted

  const cmd = useCallback(
    async (
      type: Parameters<typeof sendPresenceCommand>[1],
      value?: number | boolean | string,
    ) => {
      if (!remote || target === LOCAL) return
      try {
        await sendPresenceCommand(target, type, value)
        setRemoteError(null)
      } catch (err) {
        setRemoteError(err instanceof Error ? err.message : 'Command failed')
      }
    },
    [remote, target],
  )

  const seekTo = useCallback(
    (t: number) => {
      if (remote) {
        void cmd('seek', t)
        const s = stateRef.current
        if (s) {
          stateRef.current = { ...s, currentTime: t, updatedAt: serverNow() }
          slewRef.current = { residual: 0, at: 0 }
        }
        publishClock(t)
      } else {
        seek(t)
      }
    },
    [remote, cmd, seek],
  )

  const [followLyrics, setFollowLyrics] = useState(lyricsFollowPref === 'auto')
  const [lines, setLines] = useState<LyricLine[]>([])
  const [synced, setSynced] = useState(false)
  const [lyricsLoading, setLyricsLoading] = useState(false)
  const [lyricsError, setLyricsError] = useState<string | null>(null)
  const [translating, setTranslating] = useState(false)
  const [lyricsRev, setLyricsRev] = useState(0)
  const songRef = useRef(song)
  songRef.current = song

  useEffect(() => {
    if (!song) {
      setLines([])
      setSynced(false)
      setLyricsError(null)
      setLyricsLoading(false)
      return
    }
    const songId = song.id
    let cancelled = false
    const ac = new AbortController()

    const apply = (result: {
      lines: LyricLine[]
      synced: boolean
      unavailable: boolean
    }) => {
      if (cancelled) return
      if (result.lines.length) {
        const next = result.synced
          ? attachWordTimings(result.lines)
          : result.lines
        setLines(next)
        setSynced(result.synced)
        setLyricsError(null)
        setLyricsRev((r) => r + 1)
        if (result.synced) updateCachedLyricsLines(songId, next)
      } else if (result.unavailable) {
        setLines([])
        setSynced(false)
        setLyricsError(LYRICS_UNAVAILABLE_MSG)
      }
      setLyricsLoading(false)
    }

    const hit = getCachedLyrics(songId)
    if (hit) {
      apply(hit)
      return () => {
        cancelled = true
        ac.abort()
      }
    }

    setLyricsLoading(true)
    setLyricsError(null)
    setLines([])
    setSynced(false)

    void fetchLyricsBackground({
      server,
      song,
      fetchExternal: enrichmentEnabled
        ? (sg, sources) => ensureLyrics(sg, sources)
        : undefined,
      timeoutMs: 12_000,
      signal: ac.signal,
    }).then(apply)

    return () => {
      cancelled = true
      ac.abort()
    }
  }, [song?.id, server, enrichmentEnabled, ensureLyrics])

  const linesRef = useRef(lines)
  linesRef.current = lines
  const translateGenRef = useRef(0)

  const runTranslate = useCallback(
    async (opts?: { force?: boolean }) => {
      const current = linesRef.current
      const songId = songRef.current?.id
      if (!songId || !current.length) return
      const gen = ++translateGenRef.current
      setTranslating(true)
      try {
        let result = await translateLyricTexts(
          songId,
          current.map((l) => l.text),
          preferredLyricsLang(),
          opts,
        )
        if (
          result.provider === 'passthrough' &&
          result.targetLang !== 'en' &&
          gen === translateGenRef.current
        ) {
          result = await translateLyricTexts(
            songId,
            current.map((l) => l.text),
            'en',
            { force: true },
          )
        }
        if (gen !== translateGenRef.current) return
        if (result.provider === 'passthrough') return
        if (!result.translations.some((t) => t.trim())) return
        setLines((prev) => {
          if (
            prev.length !== current.length ||
            prev.some((l, i) => l.text !== current[i]!.text)
          ) {
            return prev
          }
          const next = applyTranslations(prev, result.translations, {
            overwrite: opts?.force,
          })
          updateCachedLyricsLines(songId, next)
          return next
        })
      } catch {
        /* ignore */
      } finally {
        if (gen === translateGenRef.current) setTranslating(false)
      }
    },
    [],
  )

  useEffect(() => {
    translateGenRef.current++
    setTranslating(false)
  }, [song?.id])

  useEffect(() => {
    if (!lyricsShowTranslation) return
    if (lyricsLoading || !lines.length) return
    if (lines.some((l) => Boolean(l.text.trim()) && !l.translation?.trim())) {
      void runTranslate()
    }
  }, [song?.id, lyricsShowTranslation, lyricsLoading, lines.length, synced, lyricsRev, runTranslate])

  const toggleTranslate = useCallback(() => {
    const nextOn = !lyricsShowTranslation
    setLyricsShowTranslation(nextOn)
    if (nextOn) void runTranslate({ force: true })
  }, [lyricsShowTranslation, setLyricsShowTranslation, runTranslate])

  const rootRef = useRef<HTMLDivElement>(null)
  // Hidden until tap; double-tap empty area to hide; inactivity still auto-hides
  const idle = useIdleChrome(rootRef, Boolean(song), 3500, true, true)

  const displayTitle = song?.title || 'Nothing playing'
  const displayArtist = song?.artist || '—'
  const albumLine = song?.album
    ? song.year
      ? `${song.album} · ${song.year}`
      : song.album
    : null

  const playingOn = remote
    ? others.find((d) => d.deviceId === target)?.name || 'Device'
    : localName

  const seekToLine = useCallback(
    (line: LyricLine) => {
      if (line.start != null) {
        setFollowLyrics(true)
        seekTo(line.start)
      }
    },
    [seekTo],
  )

  const ui = (
    <div
      ref={rootRef}
      className={`remote-stage remote-np--overlay ${idle ? 'is-idle' : ''} ${
        song ? '' : 'remote-stage--empty'
      } ${embedded ? 'remote-stage--embedded' : ''}`}
      role={embedded ? 'main' : 'dialog'}
      aria-modal={embedded ? undefined : true}
      aria-label="Stage"
    >
      <div className="remote-desk-bg" aria-hidden>
        {song && (
          <CoverArt
            song={song}
            id={song.coverArt || song.albumId}
            size={300}
            className="remote-desk-bg-img"
            alt=""
          />
        )}
      </div>

      {!embedded && (
        <button
          type="button"
          className="remote-stage-close"
          data-idle-keep
          data-idle-dismiss
          title="Close"
          aria-label="Close"
          onPointerDown={(e) => {
            // Dismiss on pointerdown — idle-chrome can swallow the follow-up click
            if (e.button != null && e.button !== 0) return
            e.preventDefault()
            e.stopPropagation()
            onClose()
          }}
        >
          <IconChevronLeft size={20} />
        </button>
      )}

      <main className="remote-stage-player">
        <div className="remote-desk-cover">
          {song ? (
            <CoverArt
              song={song}
              id={song.coverArt || song.albumId}
              size={800}
              priority
              className="remote-desk-cover-img"
              alt={song.album || displayTitle}
            />
          ) : (
            <div className="remote-np-empty-cover" aria-hidden>
              <IconLyrics size={40} />
            </div>
          )}
        </div>

        <div className="remote-desk-meta">
          {!embedded && others.length > 0 ? (
            <label className="remote-desk-kicker remote-stage-kicker-select">
              Playing on{' '}
              <select
                value={target}
                onChange={(e) => setTarget(e.target.value || LOCAL)}
                aria-label="Playing on"
              >
                <option value={LOCAL}>{localName}</option>
                {others.map((d) => (
                  <option key={d.deviceId} value={d.deviceId}>
                    {d.name}
                  </option>
                ))}
              </select>
            </label>
          ) : (
            <span className="remote-desk-kicker">Playing on {playingOn}</span>
          )}
          <h1>
            {song && isExplicit(song) && (
              <ExplicitBadge className="explicit-badge--sm explicit-badge--frost" />
            )}
            {displayTitle}
          </h1>
          <p className="remote-desk-artist">{displayArtist}</p>
          {albumLine && <p className="remote-desk-album">{albumLine}</p>}
        </div>

        <div className="remote-desk-dock" data-idle-keep>
          <StageProgress duration={duration} onSeek={seekTo} />
          <div className="now-playing-controls">
            <button
              type="button"
              className={`icon-btn touch-44 ${shuffleOn ? 'on' : ''}`}
              aria-label="Shuffle"
              aria-pressed={shuffleOn}
              onClick={() =>
                remote ? void cmd('shuffle', !shuffleOn) : toggleShuffle()
              }
            >
              <IconShuffle size={22} />
            </button>
            <button
              type="button"
              className="icon-btn touch-44"
              aria-label="Previous"
              onClick={() => (remote ? void cmd('prev') : prev())}
            >
              <IconSkipBack size={28} />
            </button>
            <button
              type="button"
              className="np-play-btn touch-44"
              aria-label={isPlaying ? 'Pause' : 'Play'}
              disabled={!song}
              onClick={() => (remote ? void cmd('toggle') : togglePlay())}
            >
              {isPlaying ? <IconPause size={32} /> : <IconPlay size={32} />}
            </button>
            <button
              type="button"
              className="icon-btn touch-44"
              aria-label="Next"
              onClick={() => (remote ? void cmd('next') : next())}
            >
              <IconSkipForward size={28} />
            </button>
            <button
              type="button"
              className={`icon-btn touch-44 ${repeatMode !== 'off' ? 'on' : ''}`}
              aria-label={`Repeat ${repeatMode}`}
              onClick={() => {
                if (remote) {
                  const nextR =
                    repeatMode === 'off'
                      ? 'all'
                      : repeatMode === 'all'
                        ? 'one'
                        : 'off'
                  void cmd('repeat', nextR)
                } else {
                  cycleRepeat()
                }
              }}
            >
              <IconRepeat size={22} />
            </button>
          </div>
          <div className="np-lyrics-vol">
            <button
              type="button"
              className="icon-btn touch-44"
              aria-label={isMuted ? 'Unmute' : 'Mute'}
              onClick={() =>
                remote ? void cmd('mute', !isMuted) : toggleMute()
              }
            >
              {isMuted || vol === 0 ? (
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
              value={isMuted ? 0 : vol}
              onChange={(e) => {
                const v = Number(e.target.value)
                if (remote) void cmd('volume', v)
                else setVolume(v)
              }}
              style={
                {
                  '--progress': `${(isMuted ? 0 : vol) * 100}%`,
                } as CSSProperties
              }
              aria-label="Volume"
            />
            <IconVolume size={16} className="np-lyrics-vol-end" aria-hidden />
          </div>
        </div>
      </main>

      <section className="remote-stage-lyrics" aria-label="Lyrics">
        <header className="remote-stage-lyrics-tools" data-idle-keep>
          {synced && lines.length > 0 && (
            <div className="lyric-offset-stepper" title="Lyric timing">
              <button
                type="button"
                className="btn btn-ghost btn-xs"
                aria-label="Lyrics later"
                onClick={() =>
                  setLyricOffset(Number((lyricOffset - 0.1).toFixed(1)))
                }
              >
                −
              </button>
              <button
                type="button"
                className="btn btn-ghost btn-xs lyric-offset-val"
                aria-label="Reset lyric timing"
                disabled={lyricOffset === 0}
                onClick={() => setLyricOffset(0)}
              >
                {formatOffset(lyricOffset)}
              </button>
              <button
                type="button"
                className="btn btn-ghost btn-xs"
                aria-label="Lyrics earlier"
                onClick={() =>
                  setLyricOffset(Number((lyricOffset + 0.1).toFixed(1)))
                }
              >
                +
              </button>
            </div>
          )}
          {synced && lines.length > 0 && (
            <button
              type="button"
              className={`lyrics-follow-chip ${followLyrics ? 'on' : ''}`}
              onClick={() => setFollowLyrics((v) => !v)}
            >
              {followLyrics ? 'Following' : 'Follow'}
            </button>
          )}
          {lines.length > 0 && (
            <button
              type="button"
              className={`lyrics-translate-btn ${
                lyricsShowTranslation ? 'on' : ''
              } ${translating ? 'is-loading' : ''}`}
              onClick={() => void toggleTranslate()}
              title={
                lyricsShowTranslation ? 'Hide translation' : 'Show translation'
              }
            >
              <IconTranslate size={15} />
            </button>
          )}
        </header>
        <div className="remote-stage-lyrics-body">
          {lyricsLoading && (
            <div className="np-lyrics-focus-status">Looking up lyrics…</div>
          )}
          {lyricsError && !lyricsLoading && (
            <div className="np-lyrics-focus-status is-error">{lyricsError}</div>
          )}
          {!lyricsLoading && !lyricsError && lines.length === 0 && (
            <div className="np-lyrics-focus-status">
              {song ? 'No lyrics for this track' : 'Nothing playing'}
            </div>
          )}
          {!lyricsLoading && !lyricsError && lines.length > 0 && (
            <FocusLyricsList
              lines={lines}
              synced={synced}
              offset={lyricOffset}
              follow={followLyrics}
              showTranslation={lyricsShowTranslation}
              onReleaseFollow={() => setFollowLyrics(false)}
              onSeekLine={seekToLine}
            />
          )}
        </div>
      </section>

      {remoteError && (
        <div className="remote-np-status" role="status">
          <p className="remote-np-status-error">{remoteError}</p>
        </div>
      )}
    </div>
  )

  return createPortal(ui, document.body)
}
