/**
 * Publish local playback to the NAS so /remote can mirror this device.
 * Listens for remote commands via long-poll (required for iOS/Capacitor —
 * EventSource cannot stream reliably through CapacitorHttp / CF Access).
 */

import { Capacitor } from '@capacitor/core'
import {
  parseRateCommand,
  pollPresenceCommands,
  presenceSongToSong,
  publishPresenceLyrics,
  publishPresenceState,
  registerPresence,
  songToPresence,
  unregisterPresence,
  type PresenceCommand,
  type PresencePlatform,
} from '../api/presence'
import { getToken } from '../api/account'
import { getClockSample, publishClock } from './playback-clock'
import { recordServerTimeSample, serverClockOffset } from './server-clock'
import { isDirectMode } from './connection-mode'
import { getBuildApiBase, getStoredApiBase, isNativeShell } from './api-base'
import { activeHostLanBase } from './lan-route'
import { isCasting } from './renderer-output'
import { isTvShell } from './tv-shell'
import { setRestoreTime, usePlayerStore } from '../stores/player'
import { getCachedLyrics, subscribeLyricsCache } from './lyrics'

const DEVICE_ID_KEY = 'cirrus-device-id'
const DEVICE_NAME_KEY = 'cirrus-device-name'
const POLL_WAIT_MS = 25_000

let started = false
let starting: Promise<void> | null = null
let deviceId: string | null = null
let pollAbort = false
let publishTimer: ReturnType<typeof setInterval> | null = null
let lastPayload = ''
let lastForceAt = 0
let unsubStore: (() => void) | null = null
let unsubLyrics: (() => void) | null = null
let lastLyricsKey = ''
let lastLyricsAt = 0
let lyricsInFlight = false
/** Re-send unchanged lyrics this often — the server keeps them in memory only */
const LYRICS_REFRESH_MS = 60_000

function uuid(): string {
  if (typeof crypto !== 'undefined' && 'randomUUID' in crypto) {
    return crypto.randomUUID()
  }
  return `d-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
}

export function getDeviceId(): string {
  try {
    const existing = localStorage.getItem(DEVICE_ID_KEY)
    if (existing && existing.length >= 8) {
      deviceId = existing
      return existing
    }
  } catch {
    /* ignore */
  }
  const id = uuid()
  try {
    localStorage.setItem(DEVICE_ID_KEY, id)
  } catch {
    /* ignore */
  }
  deviceId = id
  return id
}

export function getDeviceName(): string {
  try {
    const custom = localStorage.getItem(DEVICE_NAME_KEY)?.trim()
    if (custom) return custom.slice(0, 64)
  } catch {
    /* ignore */
  }
  if (isTvShell()) return 'Apple TV'
  if (Capacitor.isNativePlatform()) {
    const p = Capacitor.getPlatform()
    if (p === 'ios') {
      try {
        if (navigator.maxTouchPoints === 0) return 'Mac'
      } catch {
        /* ignore */
      }
      return 'iPhone'
    }
    if (p === 'android') return 'Android'
    return 'Cirrus App'
  }
  try {
    const ua = navigator.userAgent
    if (/AppleTV|tvOS|TV/i.test(ua)) return 'Apple TV'
    if (/iPad|Macintosh/i.test(ua) && navigator.maxTouchPoints > 1) return 'iPad'
    if (/Mac/i.test(ua)) return 'Mac'
    if (/Windows/i.test(ua)) return 'Windows'
    if (/Android/i.test(ua)) return 'Android'
    if (/iPhone/i.test(ua)) return 'iPhone'
  } catch {
    /* ignore */
  }
  return 'Browser'
}

export function setDeviceName(name: string) {
  const cleaned = name.trim().slice(0, 64)
  try {
    if (cleaned) localStorage.setItem(DEVICE_NAME_KEY, cleaned)
    else localStorage.removeItem(DEVICE_NAME_KEY)
  } catch {
    /* ignore */
  }
}

function platform(): PresencePlatform {
  if (isTvShell()) return 'tvos'
  if (Capacitor.isNativePlatform()) {
    const p = Capacitor.getPlatform()
    if (p === 'ios') return 'ios'
    if (p === 'android') return 'android'
  }
  return 'web'
}

/** When playback last (re)started — clock reads from before then predate the resume */
let playingSince = 0
let lastPlaying = false
let lastSongId: string | null = null

function buildPayload() {
  const s = usePlayerStore.getState()
  const song = s.queue[s.queueIndex] ?? null
  const clock = getClockSample()
  const now = Date.now()
  if ((s.isPlaying && !lastPlaying) || (song?.id ?? null) !== lastSongId) {
    playingSince = now
  }
  lastPlaying = s.isPlaying
  lastSongId = song?.id ?? null
  const currentTime = clock.time || s.currentTime
  // Background throttling spaces clock reads out, but each read is still
  // paired with its own timestamp, so the remote can extrapolate from it
  const sampledLocal =
    s.isPlaying && clock.time && clock.at >= playingSince ? clock.at : now
  const offset = serverClockOffset()
  const duration =
    s.duration > 0
      ? s.duration
      : song?.duration && song.duration > 0
        ? song.duration
        : 0
  const queuePreview = s.queue
    .slice(s.queueIndex + 1, s.queueIndex + 6)
    .map((track) => songToPresence(track)!)
    .filter(Boolean)

  return {
    song: songToPresence(song),
    isPlaying: s.isPlaying,
    currentTime,
    duration,
    volume: s.volume,
    muted: s.muted,
    shuffle: s.shuffle,
    repeat: s.repeat,
    queuePreview,
    sampledAt: offset == null ? undefined : Math.round(sampledLocal + offset),
  }
}

async function publish(force = false) {
  if (!deviceId || !getToken() || isDirectMode()) return
  // /remote display never publishes; tvOS player always does
  if (isRemotePath() && !isTvShell()) return
  // The receiver publishes the real state while this device is its remote —
  // show this device idle rather than frozen on the song it handed off
  const payload = isCasting()
    ? { ...buildPayload(), song: null, isPlaying: false, queuePreview: [] }
    : buildPayload()
  const fingerprint = JSON.stringify({
    id: payload.song?.id ?? null,
    isPlaying: payload.isPlaying,
    currentTime: Math.floor(payload.currentTime),
    volume: Math.round(payload.volume * 100),
    muted: payload.muted,
    shuffle: payload.shuffle,
    repeat: payload.repeat,
  })
  const now = Date.now()
  if (!force && fingerprint === lastPayload && now - lastForceAt < 8_000) return
  lastPayload = fingerprint
  lastForceAt = now
  try {
    const sentAt = Date.now()
    const res = await publishPresenceState(deviceId, payload)
    if (typeof res.now === 'number') {
      recordServerTimeSample(sentAt, Date.now(), res.now)
    }
  } catch (err) {
    console.warn('[cirrus] presence publish failed', err)
  }
}

/** Mirror this device's lyrics (timings + translations) so remotes show the same thing. */
async function publishLyrics() {
  if (!deviceId || !getToken() || isDirectMode() || isCasting()) return
  if (isRemotePath() && !isTvShell()) return
  if (lyricsInFlight) return
  const s = usePlayerStore.getState()
  const song = s.queue[s.queueIndex]
  if (!song) return
  const hit = getCachedLyrics(song.id)
  if (!hit?.lines.length) return

  const lines = hit.lines.slice(0, 800).map((l) => ({
    start: typeof l.start === 'number' && Number.isFinite(l.start) ? l.start : undefined,
    text: l.text.slice(0, 2000),
    translation: l.translation?.trim() ? l.translation.slice(0, 2000) : undefined,
    words: l.words?.length ? l.words.slice(0, 200) : undefined,
  }))
  const key = [
    song.id,
    hit.synced,
    lines.length,
    lines.filter((l) => l.translation).length,
    lines.filter((l) => l.words).length,
  ].join('|')
  const now = Date.now()
  if (key === lastLyricsKey && now - lastLyricsAt < LYRICS_REFRESH_MS) return

  lyricsInFlight = true
  try {
    await publishPresenceLyrics(deviceId, { songId: song.id, synced: hit.synced, lines })
    lastLyricsKey = key
    lastLyricsAt = now
  } catch (err) {
    console.warn('[cirrus] presence lyrics publish failed', err)
  } finally {
    lyricsInFlight = false
  }
}

function applyCast(cmd: PresenceCommand) {
  const payload = cmd.cast
  if (!payload?.songs?.length) return
  const songs = payload.songs.map(presenceSongToSong)
  const index = Math.min(Math.max(0, payload.index || 0), songs.length - 1)
  const startTime = Math.max(0, Number(payload.startTime) || 0)
  const wantRepeat =
    payload.repeat === 'off' || payload.repeat === 'one' || payload.repeat === 'all'
      ? payload.repeat
      : 'all'
  const song = songs[index]
  // Apply queue directly — don't toggleShuffle (that would reshuffle the cast order)
  usePlayerStore.setState({
    queue: songs,
    originalQueue: songs,
    queueIndex: index,
    isPlaying: payload.playing !== false,
    currentTime: startTime > 0.5 ? startTime : 0,
    duration: song?.duration ?? 0,
    shuffle: Boolean(payload.shuffle),
    repeat: wantRepeat,
    scrobbled: false,
    autoplay: false,
    queueSource: 'manual',
    queueSourceLabel: 'Cast',
    queueSourceId: null,
    seekToken: usePlayerStore.getState().seekToken + 1,
  })
  if (startTime > 0.5 && song) {
    setRestoreTime(song.id, startTime)
    publishClock(startTime)
  }
}

function applyCommand(cmd: PresenceCommand) {
  const player = usePlayerStore.getState()
  switch (cmd.type) {
    case 'cast':
      applyCast(cmd)
      break
    case 'play':
      player.setPlaying(true)
      break
    case 'pause':
      player.setPlaying(false)
      break
    case 'toggle':
      player.togglePlay()
      break
    case 'next':
      player.next()
      break
    case 'prev':
      player.prev()
      break
    case 'seek':
      if (typeof cmd.value === 'number') player.seek(cmd.value)
      break
    case 'volume':
      if (typeof cmd.value === 'number') player.setVolume(cmd.value)
      break
    case 'mute':
      if (player.muted !== Boolean(cmd.value)) player.toggleMute()
      break
    case 'shuffle':
      if (player.shuffle !== Boolean(cmd.value)) player.toggleShuffle()
      break
    case 'repeat': {
      const want =
        cmd.value === 'one' || cmd.value === 'off' || cmd.value === 'all'
          ? cmd.value
          : null
      if (want) {
        let guard = 0
        while (usePlayerStore.getState().repeat !== want && guard++ < 4) {
          usePlayerStore.getState().cycleRepeat()
        }
      } else {
        player.cycleRepeat()
      }
      break
    }
    case 'rate': {
      const rate = parseRateCommand(cmd.value)
      if (rate) player.patchSongInQueue(rate.songId, { userRating: rate.rating })
      break
    }
    default:
      break
  }
  void publish(true)
}

async function commandPollLoop(id: string) {
  while (!pollAbort && started && deviceId === id) {
    try {
      const cmds = await pollPresenceCommands(id, POLL_WAIT_MS)
      if (pollAbort || deviceId !== id) break
      for (const cmd of cmds) applyCommand(cmd)
    } catch (err) {
      if (pollAbort) break
      console.warn('[cirrus] presence command poll failed', err)
      // Brief backoff so we don't spin on auth/network failures
      await new Promise((r) => setTimeout(r, 2000))
    }
  }
}

export function isRemotePath(): boolean {
  try {
    const path = window.location.pathname.replace(/\/+$/, '') || '/'
    return path === '/remote' || path.startsWith('/remote/')
  } catch {
    return false
  }
}

/** Shareable /remote link — the native shell's own origin is capacitor://localhost */
export function remotePageUrl(deviceId?: string): string {
  const base = isNativeShell()
    ? getStoredApiBase() || getBuildApiBase() || activeHostLanBase()
    : window.location.origin
  const query = deviceId ? `?device=${encodeURIComponent(deviceId)}` : ''
  return `${base}/remote${query}`
}

export async function startPresenceSync(): Promise<void> {
  // /remote is a mirror-only display; tvOS is a real player that publishes.
  if ((isRemotePath() && !isTvShell()) || isDirectMode()) return
  if (!getToken()) return
  if (started) return
  if (starting) return starting

  starting = (async () => {
    const id = getDeviceId()
    deviceId = id
    pollAbort = false

    try {
      await registerPresence({
        deviceId: id,
        name: getDeviceName(),
        platform: platform(),
      })
    } catch (err) {
      console.warn('[cirrus] presence register failed', err)
      starting = null
      return
    }

    started = true
    void commandPollLoop(id)
    void publish(true)
    publishTimer = setInterval(() => {
      void publish(false)
      void publishLyrics()
    }, 1000)

    unsubStore = usePlayerStore.subscribe(() => {
      void publish(false)
    })
    unsubLyrics = subscribeLyricsCache(() => void publishLyrics())

    const onUnload = () => {
      if (deviceId) void unregisterPresence(deviceId)
    }
    window.addEventListener('beforeunload', onUnload)
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') {
        void publish(true)
        // Kick a fresh poll cycle if the previous one stalled in background
        if (started && deviceId && isNativeShell()) {
          // publish is enough; poll loop resumes when Capacitor unblocks
        }
      }
    })
  })()

  try {
    await starting
  } finally {
    starting = null
  }
}

export function stopPresenceSync() {
  pollAbort = true
  started = false
  starting = null
  if (publishTimer) {
    clearInterval(publishTimer)
    publishTimer = null
  }
  unsubStore?.()
  unsubStore = null
  unsubLyrics?.()
  unsubLyrics = null
  lastLyricsKey = ''
  if (deviceId) void unregisterPresence(deviceId)
}
