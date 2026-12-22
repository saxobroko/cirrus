import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
} from 'react'
import type { Song } from '../api/types'
import { setRating } from '../api/subsonic'
import {
  encodeRateCommand,
  fetchPresenceServerTime,
  listPresenceDevices,
  openPresenceSse,
  presenceSongToSong,
  sendPresenceCommand,
  type PresenceDevice,
  type PresenceLyrics,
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
import {
  publishClock,
  startClock,
  usePlaybackTime,
} from '../lib/playback-clock'
import { recordServerTimeSample, serverNow } from '../lib/server-clock'
import { isExplicit } from '../lib/explicit'
import { formatTime } from '../lib/format'
import { useConfigStore } from '../stores/config'
import { useEnrichmentStore } from '../stores/enrichment'
import { usePrefsStore } from '../stores/prefs'
import { useConnectionStore } from '../lib/connection-mode'
import { CoverArt } from './CoverArt'
import { ExplicitBadge } from './ExplicitBadge'
import { SyncedLyricText } from './SyncedLyricText'
import {
  IconChevronLeft,
  IconLyrics,
  IconMonitor,
  IconPause,
  IconPhone,
  IconPlay,
  IconRepeat,
  IconShuffle,
  IconSidebar,
  IconSkipBack,
  IconSkipForward,
  IconSpeaker,
  IconTranslate,
  IconVolume,
  IconVolumeMute,
  IconX,
} from './Icons'
import { useMediaQuery } from '../lib/use-media-query'
import { useIdleChrome } from '../lib/use-idle-chrome'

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
            <SyncedLyricText line={line} active offset={offset} mode="peek" />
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

const RemoteProgress = memo(function RemoteProgress({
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

function StarRow({
  rating,
  busy,
  disabled,
  onRate,
}: {
  rating: number
  busy: boolean
  disabled: boolean
  onRate: (n: number) => void
}) {
  return (
    <div
      className={`np-star-row ${busy ? 'is-busy' : ''}`}
      role="group"
      aria-label={`Rating ${rating} of 5`}
    >
      {[1, 2, 3, 4, 5].map((n) => (
        <button
          key={n}
          type="button"
          className={`np-star ${n <= rating ? 'is-on' : ''}`}
          aria-label={n === rating ? `Clear rating (${n} stars)` : `Rate ${n} stars`}
          aria-pressed={n <= rating}
          disabled={busy || disabled}
          onClick={() => onRate(n)}
        >
          ★
        </button>
      ))}
    </div>
  )
}

function platformLabel(d: PresenceDevice): string {
  if (d.platform === 'ios') return 'iOS'
  if (d.platform === 'android') return 'Android'
  if (d.platform === 'web') return 'Web'
  if (d.platform === 'renderer') return 'Receiver'
  return 'Device'
}

function PlatformIcon({ platform }: { platform: PresenceDevice['platform'] }) {
  if (platform === 'renderer') return <IconSpeaker size={20} />
  if (platform === 'web') return <IconMonitor size={20} />
  return <IconPhone size={20} />
}

const PLAYER_EXIT_MS = 450
const STREAM_READY_FALLBACK_MS = 2500

/** Keeps the last non-null value for `ms` after it clears, so the outgoing view can animate out */
function useLinger<T>(value: T | null, ms: number): { value: T | null; leaving: boolean } {
  const last = useRef<T | null>(null)
  const [, rerender] = useState(0)
  const has = value != null
  useEffect(() => {
    if (has || !last.current) return
    const t = window.setTimeout(() => {
      last.current = null
      rerender((n) => n + 1)
    }, ms)
    return () => window.clearTimeout(t)
  }, [has, ms])
  if (has) {
    last.current = value
    return { value, leaving: false }
  }
  return { value: last.current, leaving: last.current != null }
}

function useMinuteClock(): Date {
  const [now, setNow] = useState(() => new Date())
  useEffect(() => {
    let timer = 0
    const tick = () => {
      const d = new Date()
      setNow(d)
      timer = window.setTimeout(tick, 60_000 - (d.getTime() % 60_000) + 50)
    }
    timer = window.setTimeout(tick, 60_000 - (Date.now() % 60_000) + 50)
    return () => window.clearTimeout(timer)
  }, [])
  return now
}

const timeFormat = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' })
const dateFormat = new Intl.DateTimeFormat(undefined, {
  weekday: 'long',
  day: 'numeric',
  month: 'long',
})

/** Shown instead of the player when the selected device has nothing loaded */
const RemoteIdle = memo(function RemoteIdle({
  selected,
  elsewhere,
  onPick,
  leaving = false,
}: {
  selected: PresenceDevice | null
  elsewhere: PresenceDevice[]
  onPick: (deviceId: string) => void
  /** Fading out over the incoming player */
  leaving?: boolean
}) {
  const now = useMinuteClock()
  const parts = timeFormat.formatToParts(now)
  const clock = parts
    .filter((p) => p.type !== 'dayPeriod')
    .map((p) => p.value)
    .join('')
    .trim()
  const dayPeriod = parts.find((p) => p.type === 'dayPeriod')?.value

  const headline = selected ? `Nothing playing on ${selected.name}` : 'No players online'
  const hint = selected
    ? 'Start something from Cirrus on any device and it’ll show up here.'
    : 'Open Cirrus on your phone.'

  return (
    <section
      className={`remote-idle ${leaving ? 'remote-idle--leaving' : ''}`}
      aria-label="Nothing playing"
      aria-hidden={leaving || undefined}
    >
      <div className="remote-idle-glow" aria-hidden>
        <span />
        <span />
        <span />
      </div>
      <div className="remote-idle-clock">
        <time dateTime={now.toISOString()}>
          {clock}
          {dayPeriod && <small>{dayPeriod}</small>}
        </time>
        <span>{dateFormat.format(now)}</span>
      </div>
      <div className="remote-idle-copy">
        <h1>{headline}</h1>
        <p>{hint}</p>
      </div>
      {elsewhere.length > 0 && (
        <div className="remote-idle-elsewhere" data-idle-keep>
          <h2>On your other devices</h2>
          {elsewhere.map((d) => {
            const s = d.state!.song!
            return (
              <button key={d.deviceId} type="button" onClick={() => onPick(d.deviceId)}>
                <CoverArt
                  song={presenceSongToSong(s)}
                  id={s.coverArt || s.albumId}
                  size={120}
                  className="remote-idle-elsewhere-cover"
                  alt=""
                />
                <span>
                  <strong>{s.title}</strong>
                  <small>
                    {s.artist} · on {d.name}
                  </small>
                </span>
                {d.state?.isPlaying ? (
                  <span className="remote-desk-live" aria-label="Playing" />
                ) : (
                  <IconPause size={16} aria-label="Paused" />
                )}
              </button>
            )
          })}
        </div>
      )}
    </section>
  )
})

/** Corrections smaller than this ease in; larger ones (seek, stall) jump */
const SNAP_THRESHOLD_S = 0.3
const SLEW_TAU_MS = 800
const CLOCK_RESAMPLE_MS = 30_000

/** `updatedAt` is on the server clock — age it with `serverNow()`, not `Date.now()` */
function interpolateTime(state: PresencePlaybackState | null): number {
  if (!state) return 0
  const base = state.currentTime || 0
  if (!state.isPlaying) return base
  const drift = (serverNow() - state.updatedAt) / 1000
  const max = state.duration > 0 ? state.duration : Infinity
  return Math.min(max, Math.max(0, base + Math.max(0, drift)))
}

const DEVICES_HIDDEN_KEY = 'cirrus.remote.devicesHidden'
/** Per playback device — receivers and Bluetooth add their own output delay */
const DEVICE_LYRIC_OFFSETS_KEY = 'cirrus.remote.lyricOffsets'
const MAX_DEVICE_LYRIC_OFFSET_S = 3

function readDeviceLyricOffsets(): Record<string, number> {
  try {
    const parsed = JSON.parse(localStorage.getItem(DEVICE_LYRIC_OFFSETS_KEY) || '{}')
    return parsed && typeof parsed === 'object' ? parsed : {}
  } catch {
    return {}
  }
}

function formatOffset(s: number): string {
  return s > 0 ? `+${s.toFixed(1)}s` : `${s.toFixed(1)}s`
}
const LYRICS_HIDDEN_KEY = 'cirrus.remote.lyricsHidden'
const LYRICS_RETRY_DELAYS_MS = [2_000, 6_000]
const TRANSLATE_RETRY_DELAYS_MS = [5_000, 20_000]

export type RemoteNowPlayingProps = {
  /** Close handler when mounted as an overlay (e.g. from Now Playing). */
  onClose?: () => void
  /** Prefer selecting this device when it appears in the list (this phone). */
  preferDeviceId?: string
  /** Stack above Now Playing; use with onClose. */
  embedded?: boolean
}

export function RemoteNowPlaying({
  onClose,
  preferDeviceId,
  embedded = false,
}: RemoteNowPlayingProps = {}) {
  const server = useConfigStore((s) => s.server)
  const ensureLyrics = useEnrichmentStore((s) => s.ensureLyrics)
  const enrichmentEnabled = useEnrichmentStore((s) => s.enabled)
  const lyricOffset = usePrefsStore((s) => s.lyricOffset)
  const lyricsFollowPref = usePrefsStore((s) => s.lyricsFollow)
  const lyricsShowTranslation = usePrefsStore((s) => s.lyricsShowTranslation) ?? true
  const setLyricsShowTranslation = usePrefsStore((s) => s.setLyricsShowTranslation)
  const direct = useConnectionStore((s) => s.mode === 'direct')
  const wide = useMediaQuery('(min-width: 900px)')

  const [devices, setDevices] = useState<PresenceDevice[]>([])
  const [deviceId, setDeviceId] = useState<string | null>(() =>
    preferDeviceId ||
    new URLSearchParams(window.location.search).get('device'),
  )
  const preferDeviceIdRef = useRef(preferDeviceId)
  preferDeviceIdRef.current = preferDeviceId
  /** User picked a device from the UI — stop auto-preferring. */
  const userPickedRef = useRef(false)
  const [state, setState] = useState<PresencePlaybackState | null>(null)
  const [loadingDevices, setLoadingDevices] = useState(!direct)
  const [error, setError] = useState<string | null>(
    direct
      ? 'Remote now playing needs a Cirrus account (not direct Navidrome mode).'
      : null,
  )
  const [devicesHidden, setDevicesHidden] = useState(
    () => localStorage.getItem(DEVICES_HIDDEN_KEY) === '1',
  )
  const toggleDevices = useCallback(() => {
    setDevicesHidden((v) => {
      localStorage.setItem(DEVICES_HIDDEN_KEY, v ? '0' : '1')
      return !v
    })
  }, [])
  const [lyricsHidden, setLyricsHidden] = useState(
    () => localStorage.getItem(LYRICS_HIDDEN_KEY) === '1',
  )
  const toggleLyricsPanel = useCallback(() => {
    setLyricsHidden((v) => {
      localStorage.setItem(LYRICS_HIDDEN_KEY, v ? '0' : '1')
      return !v
    })
  }, [])
  const [deviceLyricOffsets, setDeviceLyricOffsets] = useState(readDeviceLyricOffsets)
  const deviceLyricOffset = (deviceId && deviceLyricOffsets[deviceId]) || 0
  const effectiveLyricOffset = lyricOffset + deviceLyricOffset
  const nudgeDeviceLyricOffset = useCallback(
    (delta: number | null) => {
      if (!deviceId) return
      setDeviceLyricOffsets((prev) => {
        const raw = delta == null ? 0 : (prev[deviceId] ?? 0) + delta
        const value = Math.round(
          Math.min(MAX_DEVICE_LYRIC_OFFSET_S, Math.max(-MAX_DEVICE_LYRIC_OFFSET_S, raw)) * 10,
        ) / 10
        const next = { ...prev }
        if (value === 0) delete next[deviceId]
        else next[deviceId] = value
        try {
          localStorage.setItem(DEVICE_LYRIC_OFFSETS_KEY, JSON.stringify(next))
        } catch {
          /* ignore */
        }
        return next
      })
    },
    [deviceId],
  )
  const [lyricsFocus, setLyricsFocus] = useState(false)
  const [followLyrics, setFollowLyrics] = useState(lyricsFollowPref === 'auto')
  const [lines, setLines] = useState<LyricLine[]>([])
  const [synced, setSynced] = useState(false)
  const [lyricsLoading, setLyricsLoading] = useState(false)
  const [lyricsError, setLyricsError] = useState<string | null>(null)
  const [translating, setTranslating] = useState(false)
  const [deviceLyrics, setDeviceLyrics] = useState<PresenceLyrics | null>(null)
  const deviceLyricsRef = useRef<PresenceLyrics | null>(null)
  deviceLyricsRef.current = deviceLyrics
  /** Bumped when the lyric set is replaced wholesale, so translation re-checks it */
  const [lyricsRev, setLyricsRev] = useState(0)
  const stateRef = useRef<PresencePlaybackState | null>(null)
  /** Gap between the previous display position and a new snapshot, decaying to 0 */
  const slewRef = useRef({ residual: 0, at: 0 })

  const displayTime = useCallback(() => {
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

  const applyState = useCallback(
    (next: PresencePlaybackState | null) => {
      const prev = stateRef.current
      if (prev && next && next.updatedAt < prev.updatedAt) return
      const before = displayTime()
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
      setState(next)
    },
    [displayTime],
  )

  // Drive the shared playback clock from remote state
  useEffect(() => startClock(displayTime), [displayTime])

  useEffect(() => {
    if (direct) return
    let cancelled = false
    const sample = async () => {
      const sentAt = Date.now()
      try {
        const now = await fetchPresenceServerTime()
        if (!cancelled) recordServerTimeSample(sentAt, Date.now(), now)
      } catch {
        /* keep the previous estimate */
      }
    }
    void (async () => {
      for (let i = 0; i < 4 && !cancelled; i++) {
        await sample()
        await new Promise((r) => setTimeout(r, 250))
      }
    })()
    const id = window.setInterval(() => void sample(), CLOCK_RESAMPLE_MS)
    return () => {
      cancelled = true
      window.clearInterval(id)
    }
  }, [direct])

  const refreshDevices = useCallback(async () => {
    if (direct) return
    try {
      const list = await listPresenceDevices()
      setDevices(list)
      setError(null)
      setDeviceId((cur) => {
        const prefer = preferDeviceIdRef.current
        const preferred = prefer
          ? list.find((d) => d.deviceId === prefer)
          : undefined
        // Embedded stage: stick to this phone until the user picks elsewhere
        if (!userPickedRef.current && preferred) return preferred.deviceId
        const playing = list.find((d) => d.state?.isPlaying && d.state.song)
        const current = cur ? list.find((d) => d.deviceId === cur) : undefined
        // Stick with the chosen device unless it went idle while another plays
        if (current && (current.state?.song || !playing)) return current.deviceId
        if (playing) return playing.deviceId
        if (preferred) return preferred.deviceId
        const withSong = list.find((d) => d.state?.song)
        return withSong?.deviceId ?? list[0]?.deviceId ?? null
      })
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not list devices')
    } finally {
      setLoadingDevices(false)
    }
  }, [direct])

  useEffect(() => {
    if (direct) return
    void refreshDevices()
    const id = window.setInterval(() => void refreshDevices(), 12_000)
    return () => window.clearInterval(id)
  }, [refreshDevices, direct])

  // Device whose first stream state has arrived — until then the idle screen
  // would flash before a playing device's song shows up
  const [streamFor, setStreamFor] = useState<string | null>(null)

  useEffect(() => {
    applyState(null)
    setDeviceLyrics(null)
    if (!deviceId || direct) return
    const ready = () => setStreamFor(deviceId)
    const fallback = window.setTimeout(ready, STREAM_READY_FALLBACK_MS)
    const stop = openPresenceSse('stream', deviceId, {
      onState: (s) => {
        ready()
        applyState(s)
      },
      onLyrics: setDeviceLyrics,
      onError: () => {
        void refreshDevices()
      },
    })
    return () => {
      window.clearTimeout(fallback)
      stop()
    }
  }, [deviceId, refreshDevices, direct, applyState])

  // Roster snapshots already include playback state. Use them so Remote
  // still shows the song if the live stream is late or blocked.
  useEffect(() => {
    if (!deviceId) return
    const snap = devices.find((d) => d.deviceId === deviceId)?.state
    if (!snap) return
    setStreamFor(deviceId)
    applyState(snap)
  }, [devices, deviceId, applyState])

  const liveSong: Song | null = state?.song
    ? (() => {
        const s = presenceSongToSong(state.song)
        return s.duration || !state.duration ? s : { ...s, duration: state.duration }
      })()
    : null
  const { value: song, leaving } = useLinger(liveSong, PLAYER_EXIT_MS)
  const songRef = useRef(song)
  songRef.current = song

  // Lyrics fetch (same cascade as NowPlaying)
  useEffect(() => {
    if (!song) {
      setLines([])
      setSynced(false)
      setLyricsError(null)
      setLyricsLoading(false)
      return
    }
    const songId = song.id
    const mirroredAtStart = deviceLyricsRef.current
    if (mirroredAtStart?.songId === songId && mirroredAtStart.lines.length) return
    let cancelled = false
    const ac = new AbortController()
    let attempt = 0
    let retryTimer = 0

    const lookup = (force = false) => {
      const s = songRef.current
      if (cancelled || !s || s.id !== songId) return
      void fetchLyricsBackground({
        server,
        song: s,
        fetchExternal: enrichmentEnabled
          ? (sg, sources) => ensureLyrics(sg, sources)
          : undefined,
        // Later attempts get longer: the server's own LRCLIB lookup is cold right
        // at track change, while the playing device is querying it too
        timeoutMs: 10_000 + attempt * 5_000,
        force,
        signal: ac.signal,
      }).then(apply)
    }

    const apply = (result: {
      lines: LyricLine[]
      synced: boolean
      unavailable: boolean
      timedOut?: boolean
    }) => {
      if (cancelled) return
      // The playing device's own lyrics already won — don't replace them
      const mirrored = deviceLyricsRef.current
      if (mirrored?.songId === songId && mirrored.lines.length) return
      if (!result.lines.length && result.timedOut && attempt < LYRICS_RETRY_DELAYS_MS.length) {
        retryTimer = window.setTimeout(() => lookup(true), LYRICS_RETRY_DELAYS_MS[attempt])
        attempt += 1
        return
      }
      if (result.lines.length) {
        const next = result.synced
          ? attachWordTimings(result.lines)
          : result.lines
        setLines(next)
        setSynced(result.synced)
        setLyricsError(null)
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

    lookup()

    return () => {
      cancelled = true
      ac.abort()
      window.clearTimeout(retryTimer)
    }
  }, [song?.id, server, enrichmentEnabled, ensureLyrics])

  // Prefer the playing device's lyrics: same timings, and its translations
  useEffect(() => {
    const songId = song?.id
    if (!songId || deviceLyrics?.songId !== songId || !deviceLyrics.lines.length) return
    const incoming = deviceLyrics.synced
      ? attachWordTimings(deviceLyrics.lines)
      : deviceLyrics.lines
    setLines((prev) =>
      incoming.map((line, i) => {
        if (line.translation?.trim()) return line
        const old = prev[i]
        return old?.translation && old.text === line.text
          ? { ...line, translation: old.translation }
          : line
      }),
    )
    setSynced(deviceLyrics.synced)
    setLyricsError(null)
    setLyricsLoading(false)
    setLyricsRev((r) => r + 1)
  }, [deviceLyrics, song?.id])

  const cmd = useCallback(
    async (
      type: Parameters<typeof sendPresenceCommand>[1],
      value?: number | boolean | string,
    ) => {
      if (!deviceId) return
      try {
        await sendPresenceCommand(deviceId, type, value)
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Command failed')
      }
    },
    [deviceId],
  )

  const seekTo = useCallback(
    (t: number) => {
      void cmd('seek', t)
      const s = stateRef.current
      if (s) {
        stateRef.current = { ...s, currentTime: t, updatedAt: serverNow() }
        slewRef.current = { residual: 0, at: 0 }
      }
      publishClock(t)
    },
    [cmd],
  )

  const seekToLine = useCallback(
    (line: LyricLine) => {
      if (line.start != null) seekTo(line.start)
    },
    [seekTo],
  )

  const releaseFollow = useCallback(() => setFollowLyrics(false), [])

  // Optimistic ratings until the device republishes the patched song
  const [ratingOverrides, setRatingOverrides] = useState<Record<string, number>>({})
  const [ratingBusy, setRatingBusy] = useState(false)
  const songRating = song?.userRating
  const userRating =
    (song && ratingOverrides[song.id]) ??
    (typeof songRating === 'number' ? songRating : 0)

  useEffect(() => {
    if (!song || !(song.id in ratingOverrides)) return
    if ((songRating ?? 0) !== ratingOverrides[song.id]) return
    setRatingOverrides(({ [song.id]: _, ...rest }) => rest)
  }, [song?.id, songRating, ratingOverrides])

  const rateSong = useCallback(
    async (value: number) => {
      if (!song || !server || ratingBusy) return
      const songId = song.id
      const next = value === userRating ? 0 : value
      setRatingBusy(true)
      setRatingOverrides((o) => ({ ...o, [songId]: next }))
      try {
        await setRating(server, songId, next)
        if (deviceId) void cmd('rate', encodeRateCommand(songId, next))
      } catch {
        setRatingOverrides(({ [songId]: _, ...rest }) => rest)
        setError('Could not save rating')
      } finally {
        setRatingBusy(false)
      }
    },
    [song, server, ratingBusy, userRating, deviceId, cmd],
  )

  const stars = song ? (
    <StarRow
      rating={userRating}
      busy={ratingBusy}
      disabled={!server}
      onRate={(n) => void rateSong(n)}
    />
  ) : null

  useEffect(() => {
    if (!wide) return
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null
      if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))) return
      if (e.metaKey || e.ctrlKey || e.altKey) return
      const s = stateRef.current
      if (e.key === 'f' || e.key === 'F') {
        e.preventDefault()
        toggleDevices()
      } else if (e.key === 'l' || e.key === 'L') {
        e.preventDefault()
        toggleLyricsPanel()
      } else if (e.code === 'Space') {
        e.preventDefault()
        void cmd('toggle')
      } else if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
        if (!s?.song) return
        e.preventDefault()
        const delta = e.key === 'ArrowLeft' ? -10 : 10
        seekTo(Math.max(0, displayTime() + delta))
      } else if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
        if (!s) return
        e.preventDefault()
        const v = (s.muted ? 0 : s.volume ?? 0.8) + (e.key === 'ArrowUp' ? 0.05 : -0.05)
        void cmd('volume', Math.min(1, Math.max(0, Math.round(v * 100) / 100)))
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [wide, cmd, seekTo, displayTime, toggleDevices, toggleLyricsPanel])

  const songId = song?.id ?? null
  const linesRef = useRef(lines)
  linesRef.current = lines
  const translateGenRef = useRef(0)
  const translateRetryRef = useRef(0)

  const runTranslate = useCallback(
    async (opts?: { force?: boolean }) => {
      const current = linesRef.current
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
        if (!result.translations.some((t) => t.trim())) {
          const delay = TRANSLATE_RETRY_DELAYS_MS[translateRetryRef.current]
          if (delay != null) {
            translateRetryRef.current += 1
            window.setTimeout(() => {
              if (gen === translateGenRef.current) void runTranslate()
            }, delay)
          }
          return
        }
        setLines((prev) => {
          // Lyrics were swapped (e.g. for the device's copy) while translating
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
    [songId],
  )

  useEffect(() => {
    translateGenRef.current++
    translateRetryRef.current = 0
    setTranslating(false)
  }, [songId])

  useEffect(() => {
    if (!lyricsShowTranslation) return
    if (lyricsLoading || !lines.length) return
    const needsWork = lines.some(
      (l) => Boolean(l.text.trim()) && !l.translation?.trim(),
    )
    if (!needsWork) return
    void runTranslate()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [songId, lyricsShowTranslation, lyricsLoading, lines.length, synced, lyricsRev, runTranslate])

  const toggleTranslate = useCallback(() => {
    const next = !lyricsShowTranslation
    setLyricsShowTranslation(next)
    if (next) void runTranslate({ force: true })
  }, [lyricsShowTranslation, setLyricsShowTranslation, runTranslate])

  const selected = devices.find((d) => d.deviceId === deviceId) ?? null
  const isPlaying = Boolean(state?.isPlaying)
  const rootRef = useRef<HTMLDivElement>(null)
  const idle = useIdleChrome(rootRef, song ? isPlaying : devices.length > 0)
  const elsewhere = devices.filter((d) => d.deviceId !== deviceId && d.state?.song)
  const duration =
    state?.duration && state.duration > 0
      ? state.duration
      : song?.duration && song.duration > 0
        ? song.duration
        : 0
  const volume = state?.volume ?? 0.8
  const muted = Boolean(state?.muted)
  const shuffle = Boolean(state?.shuffle)
  const repeat = state?.repeat ?? 'all'
  const displayTitle = song?.title || 'Nothing playing'
  const displayArtist = song?.artist || '—'
  const albumLine = song?.album
    ? song.year
      ? `${song.album} · ${song.year}`
      : song.album
    : null

  const lyricsTools = (
    <div className="remote-np-lyrics-tools">
      {synced && lines.length > 0 && deviceId && (
        <div
          className="lyric-offset-stepper"
          title={`Lyric timing for ${selected?.name ?? 'this device'}`}
        >
          <button
            type="button"
            className="btn btn-ghost btn-xs"
            aria-label="Lyrics later"
            onClick={() => nudgeDeviceLyricOffset(-0.1)}
          >
            −
          </button>
          <button
            type="button"
            className="btn btn-ghost btn-xs lyric-offset-val"
            aria-label="Reset lyric timing"
            disabled={deviceLyricOffset === 0}
            onClick={() => nudgeDeviceLyricOffset(null)}
          >
            {formatOffset(deviceLyricOffset)}
          </button>
          <button
            type="button"
            className="btn btn-ghost btn-xs"
            aria-label="Lyrics earlier"
            onClick={() => nudgeDeviceLyricOffset(0.1)}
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
          title={lyricsShowTranslation ? 'Hide translation' : 'Show translation'}
        >
          <IconTranslate size={15} />
        </button>
      )}
    </div>
  )

  const lyricsBody = (
    <>
      {lyricsLoading && <div className="np-lyrics-focus-status">Looking up lyrics…</div>}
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
          offset={effectiveLyricOffset}
          follow={followLyrics}
          showTranslation={lyricsShowTranslation}
          onReleaseFollow={releaseFollow}
          onSeekLine={seekToLine}
        />
      )}
    </>
  )

  const transport = (
    <div className="now-playing-controls">
      <button
        type="button"
        className={`icon-btn touch-44 ${shuffle ? 'on' : ''}`}
        aria-label="Shuffle"
        aria-pressed={shuffle}
        disabled={!deviceId}
        onClick={() => void cmd('shuffle', !shuffle)}
      >
        <IconShuffle size={22} />
      </button>
      <button
        type="button"
        className="icon-btn touch-44"
        aria-label="Previous"
        disabled={!deviceId}
        onClick={() => void cmd('prev')}
      >
        <IconSkipBack size={28} />
      </button>
      <button
        type="button"
        className="np-play-btn touch-44"
        aria-label={isPlaying ? 'Pause' : 'Play'}
        disabled={!deviceId || !song}
        onClick={() => void cmd('toggle')}
      >
        {isPlaying ? <IconPause size={32} /> : <IconPlay size={32} />}
      </button>
      <button
        type="button"
        className="icon-btn touch-44"
        aria-label="Next"
        disabled={!deviceId}
        onClick={() => void cmd('next')}
      >
        <IconSkipForward size={28} />
      </button>
      <button
        type="button"
        className={`icon-btn touch-44 ${repeat !== 'off' ? 'on' : ''}`}
        aria-label={`Repeat ${repeat}`}
        disabled={!deviceId}
        onClick={() => {
          const next = repeat === 'off' ? 'all' : repeat === 'all' ? 'one' : 'off'
          void cmd('repeat', next)
        }}
      >
        <IconRepeat size={22} />
      </button>
    </div>
  )

  const volumeRow = (
    <div className="np-lyrics-vol">
      <button
        type="button"
        className="icon-btn touch-44"
        aria-label={muted ? 'Unmute' : 'Mute'}
        disabled={!deviceId}
        onClick={() => void cmd('mute', !muted)}
      >
        {muted || volume === 0 ? <IconVolumeMute size={15} /> : <IconVolume size={15} />}
      </button>
      <input
        type="range"
        className="np-lyrics-vol-slider"
        min={0}
        max={1}
        step={0.01}
        value={muted ? 0 : volume}
        disabled={!deviceId}
        onChange={(e) => void cmd('volume', Number(e.target.value))}
        style={{ '--progress': `${(muted ? 0 : volume) * 100}%` } as CSSProperties}
        aria-label="Volume"
      />
      <IconVolume size={16} className="np-lyrics-vol-end" aria-hidden />
    </div>
  )

  const status = error && (
    <div className="remote-np-status" role="status">
      <p className="remote-np-status-error">{error}</p>
    </div>
  )

  // Only gate on the stream when the roster already says this device has a
  // song — otherwise we'd blank the picker for up to STREAM_READY_FALLBACK_MS
  // after auto-selecting an idle phone/laptop.
  const expectStream = Boolean(selected?.state?.song)
  const pending =
    loadingDevices ||
    (Boolean(deviceId) && expectStream && streamFor !== deviceId)
  const pickDevice = useCallback((id: string) => {
    userPickedRef.current = true
    setDeviceId(id)
  }, [])

  const idleScreen =
    !song &&
    (pending ? (
      <div className="remote-idle" aria-hidden />
    ) : (
      <RemoteIdle selected={selected} elsewhere={elsewhere} onPick={pickDevice} />
    ))
  const { leaving: idleLeaving } = useLinger(song || pending ? null : true, PLAYER_EXIT_MS)
  const idleExit = idleLeaving && song && (
    <RemoteIdle selected={selected} elsewhere={elsewhere} onPick={pickDevice} leaving />
  )

  if (wide) {
    const upNext = state?.queuePreview ?? []
    return (
      <div
        ref={rootRef}
        className={`remote-desk ${devicesHidden ? 'remote-desk--no-devices' : ''} ${
          lyricsHidden ? 'remote-desk--no-lyrics' : ''
        } ${song ? '' : 'remote-desk--empty'} ${leaving ? 'is-leaving' : ''} ${
          idle ? 'is-idle' : ''
        } ${embedded ? 'remote-np--overlay' : ''}`}
        role="main"
        aria-label="Remote now playing"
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

        {devicesHidden ? (
          <button
            type="button"
            className="remote-desk-reveal"
            data-idle-keep
            onClick={toggleDevices}
            title="Show devices (F)"
            aria-label="Show devices"
          >
            <IconSidebar size={18} />
          </button>
        ) : (
          <aside className="remote-desk-devices" data-idle-keep>
            <div className="remote-desk-devices-top">
              {onClose ? (
                <button
                  type="button"
                  className="remote-desk-back"
                  onClick={onClose}
                >
                  <IconChevronLeft size={18} /> Close
                </button>
              ) : (
                <a href="/" className="remote-desk-back">
                  <IconChevronLeft size={18} /> Library
                </a>
              )}
              <button
                type="button"
                className="remote-desk-collapse"
                onClick={toggleDevices}
                title="Hide devices (F)"
                aria-label="Hide devices"
              >
                <IconSidebar size={18} />
              </button>
            </div>
            <h2 className="remote-desk-heading">Devices</h2>
            <div className="remote-desk-device-list">
              {devices.map((d) => {
                const on = d.deviceId === deviceId
                const devSong = d.state?.song
                return (
                  <button
                    key={d.deviceId}
                    type="button"
                    className={`remote-desk-device ${on ? 'is-on' : ''}`}
                    onClick={() => {
                      userPickedRef.current = true
                      setDeviceId(d.deviceId)
                    }}
                  >
                    <span className="remote-desk-device-icon" aria-hidden>
                      <PlatformIcon platform={d.platform} />
                    </span>
                    <span className="remote-desk-device-text">
                      <strong>{d.name}</strong>
                      <small>
                        {devSong
                          ? `${d.state?.isPlaying ? 'Playing' : 'Paused'} · ${devSong.title}`
                          : `${platformLabel(d)} · idle`}
                      </small>
                    </span>
                    {d.state?.isPlaying && <span className="remote-desk-live" aria-label="Playing" />}
                  </button>
                )
              })}
            </div>
            <p className="remote-desk-keys kb-only">
              <kbd>Space</kbd> play/pause · <kbd>←</kbd>
              <kbd>→</kbd> seek · <kbd>↑</kbd>
              <kbd>↓</kbd> volume · <kbd>F</kbd> devices · <kbd>L</kbd> lyrics
            </p>
          </aside>
        )}

        {idleScreen || (
        <>
        <main className="remote-desk-player">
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
                <IconLyrics size={48} />
              </div>
            )}
          </div>
          <div className="remote-desk-meta">
            <span className="remote-desk-kicker">
              {selected ? `Playing on ${selected.name}` : 'No device'}
            </span>
            <h1>
              {song && isExplicit(song) && <ExplicitBadge className="explicit-badge--sm" />}
              {displayTitle}
            </h1>
            <p className="remote-desk-artist">{displayArtist}</p>
            {albumLine && <p className="remote-desk-album">{albumLine}</p>}
            {stars}
          </div>
          <div className="remote-desk-dock" data-idle-keep>
            <RemoteProgress duration={duration} onSeek={seekTo} />
            {transport}
            {volumeRow}
          </div>
          {upNext.length > 0 && (
            <section className="remote-desk-next">
              <h3>Up next</h3>
              <ol>
                {upNext.map((s, i) => (
                  <li key={`${s.id}-${i}`}>
                    <CoverArt
                      song={presenceSongToSong(s)}
                      id={s.coverArt || s.albumId}
                      size={80}
                      className="remote-desk-next-cover"
                      alt=""
                    />
                    <span>
                      <strong>{s.title}</strong>
                      <small>{s.artist}</small>
                    </span>
                  </li>
                ))}
              </ol>
            </section>
          )}
        </main>

        {lyricsHidden ? (
          <button
            type="button"
            className="remote-desk-reveal remote-desk-reveal--lyrics"
            data-idle-keep
            onClick={toggleLyricsPanel}
            title="Show lyrics (L)"
            aria-label="Show lyrics"
          >
            <IconLyrics size={18} />
          </button>
        ) : (
          <section className="remote-desk-lyrics" aria-label="Lyrics">
            <header data-idle-keep>
              <h2 className="remote-desk-heading">Lyrics</h2>
              <div className="remote-desk-lyrics-actions">
                {lyricsTools}
                <button
                  type="button"
                  className="remote-desk-collapse"
                  onClick={toggleLyricsPanel}
                  title="Hide lyrics (L)"
                  aria-label="Hide lyrics"
                >
                  <IconX size={16} />
                </button>
              </div>
            </header>
            <div className="remote-desk-lyrics-body">{lyricsBody}</div>
          </section>
        )}
        </>
        )}
        {idleExit}

        {status}
      </div>
    )
  }

  return (
    <div
      ref={rootRef}
      className={`now-playing now-playing--open now-playing--settled remote-np ${
        lyricsFocus && song ? 'now-playing--lyrics-focus' : ''
      } ${song ? '' : 'remote-np--empty'} ${leaving ? 'is-leaving' : ''} ${
        idle ? 'is-idle' : ''
      } ${embedded ? 'remote-np--overlay' : ''}`}
      role="main"
      aria-label="Remote now playing"
    >
      <div className="np-backdrop" aria-hidden>
        {song && (
          <CoverArt
            song={song}
            id={song.coverArt || song.albumId}
            size={400}
            priority
            className="np-backdrop-img"
            alt=""
          />
        )}
        <div className="np-backdrop-tint" />
        <div className="np-backdrop-veil" />
      </div>

      <div className="now-playing-panel np-stage">
        <header className="np-stage-top remote-np-top" data-idle-keep>
          {onClose ? (
            <button
              type="button"
              className="now-playing-close"
              title="Close"
              aria-label="Close"
              onClick={onClose}
            >
              <IconChevronLeft size={20} />
            </button>
          ) : (
            <a href="/" className="now-playing-close" title="Back to library">
              <IconChevronLeft size={20} />
            </a>
          )}
          <div className="now-playing-heading remote-np-heading">
            <span className="remote-np-kicker">Remote</span>
            {devices.length > 1 ? (
              <select
                className="remote-np-device-select"
                value={deviceId ?? ''}
                onChange={(e) => {
                  userPickedRef.current = true
                  setDeviceId(e.target.value || null)
                }}
                aria-label="Device"
              >
                {devices.map((d) => (
                  <option key={d.deviceId} value={d.deviceId}>
                    {d.name} · {platformLabel(d)}
                    {d.state?.isPlaying ? ' · playing' : ''}
                  </option>
                ))}
              </select>
            ) : (
              <span>
                {selected
                  ? `${selected.name} · ${platformLabel(selected)}`
                  : 'No devices online'}
              </span>
            )}
          </div>
          <button
            type="button"
            className={`np-lyrics-btn ${lyricsFocus ? 'on' : ''}`}
            aria-label="Lyrics"
            aria-pressed={lyricsFocus}
            onClick={() => setLyricsFocus((v) => !v)}
            disabled={!song}
          >
            <IconLyrics size={18} />
          </button>
        </header>

        {idleScreen || (
        <div className="now-playing-body now-playing-body--room">
          <div
            className={`now-playing-art-col np-stage-art ${
              lyricsFocus ? 'is-lyrics' : ''
            }`}
          >
            {lyricsFocus ? (
              <div className="np-stage-lyrics">
                {lyricsTools}
                {lyricsBody}
              </div>
            ) : (
              <div className="np-stage-main">
                <div className="np-cover-frame">
                  {song ? (
                    <div className="now-playing-cover-btn">
                      <CoverArt
                        song={song}
                        id={song.coverArt || song.albumId}
                        size={800}
                        priority
                        className="now-playing-cover"
                        alt={song.album || displayTitle}
                      />
                    </div>
                  ) : (
                    <div className="remote-np-empty-cover" aria-hidden>
                      <IconLyrics size={48} />
                    </div>
                  )}
                </div>

                <div className="np-stage-info">
                  <div className="np-meta-row">
                    <div className="np-meta-text">
                      <h2 className="np-meta-title">
                        {song && isExplicit(song) && (
                          <ExplicitBadge className="explicit-badge--sm" />
                        )}
                        <span>{displayTitle}</span>
                      </h2>
                      <p className="np-meta-artist">{displayArtist}</p>
                      {albumLine ? (
                        <p className="np-meta-album">{albumLine}</p>
                      ) : null}
                    </div>
                  </div>

                  {song && (
                    <LyricPeek
                      lines={lines}
                      synced={synced}
                      offset={effectiveLyricOffset}
                      showTranslation={lyricsShowTranslation}
                    />
                  )}

                  {stars}
                </div>
              </div>
            )}

            <footer className="np-stage-dock" data-idle-keep>
              <RemoteProgress
                duration={duration}
                onSeek={seekTo}
              />

              {transport}

              {volumeRow}
            </footer>
          </div>
        </div>
        )}
        {idleExit}

        {status}
      </div>
    </div>
  )
}
