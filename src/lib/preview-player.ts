/**
 * Side-channel chorus preview for Rate Swipe.
 * Pauses the main player, plays a short loop, then restores play/pause +
 * position without touching queue, current song id, scrobble, or history.
 */
import type { Song } from '../api/types'
import {
  coverArtUrl,
  nativeMediaHeaders,
  prefetchStream,
  streamUrl,
} from '../api/subsonic'
import { getHostAccessHeaders, isNativeShell } from './api-base'
import { getToken } from '../api/account'
import { extractChapters } from './lyric-chapters'
import { fetchLyricsBackground, getCachedLyrics } from './lyrics'
import {
  nativePause,
  nativePlay,
  nativeSeek,
  shouldUseNativeAudioEngine,
  watchNativePlayer,
} from './native-stream-player'
import { isCasting } from './renderer-output'
import { currentStreamContext, resolveStreamOpts } from './stream-playback'
import { useConfigStore } from '../stores/config'
import { usePlayerStore } from '../stores/player'
import { usePrefsStore } from '../stores/prefs'

const LOOP_S = 22

export type PreviewSnapshot = {
  wasPlaying: boolean
  songId: string | null
  position: number
  song: Song | null
}

type PreviewListeners = Set<() => void>

let active = false
let snapshot: PreviewSnapshot | null = null
let webAudio: HTMLAudioElement | null = null
let webCleanup: (() => void) | null = null
let loopTimer: number | null = null
let unwatchNative: (() => void) | null = null
let currentPreviewId: string | null = null
let generation = 0
const listeners: PreviewListeners = new Set()

function notify() {
  listeners.forEach((fn) => fn())
}

export function isPreviewActive(): boolean {
  return active
}

export function getPreviewSnapshot(): PreviewSnapshot | null {
  return snapshot
}

export function subscribePreviewActive(fn: () => void): () => void {
  listeners.add(fn)
  return () => {
    listeners.delete(fn)
  }
}

/** Chorus / hook from synced lyrics, else ~35% into the track (sound.ts heuristic). */
export function chorusStartSeconds(song: Song): number {
  const dur = Math.max(0, song.duration ?? 0)
  const cached = getCachedLyrics(song.id)
  if (cached?.lines?.length) {
    const chapters = extractChapters(cached.lines)
    const hit = chapters.find((c) => /chorus|hook|refrain/i.test(c.label))
    if (hit && hit.start >= 0 && (dur <= 0 || hit.start < dur - 5)) {
      return Math.floor(hit.start)
    }
  }
  if (dur > 0) return Math.floor(dur * 0.35)
  return 0
}

function streamHeaders(songId?: string | null) {
  const cfg = useConfigStore.getState().server
  if (!cfg) return {}
  return {
    ...getHostAccessHeaders(),
    ...nativeMediaHeaders(cfg, songId),
    ...(getToken() ? { Authorization: `Bearer ${getToken()}` } : {}),
  }
}

function previewUrl(song: Song, timeOffset: number): string | null {
  const cfg = useConfigStore.getState().server
  if (!cfg) return null
  const quality = usePrefsStore.getState().streamQuality
  const opts = resolveStreamOpts(quality, currentStreamContext(song.id))
  return streamUrl(cfg, song.id, { ...opts, timeOffset })
}

function clearLoop() {
  if (loopTimer != null) {
    window.clearInterval(loopTimer)
    loopTimer = null
  }
}

function stopWebAudio() {
  webCleanup?.()
  webCleanup = null
  if (!webAudio) return
  try {
    webAudio.pause()
    webAudio.removeAttribute('src')
    webAudio.load()
  } catch {
    /* ignore */
  }
  webAudio = null
}

function stopPreviewAudioOnly() {
  clearLoop()
  stopWebAudio()
  if (unwatchNative) {
    unwatchNative()
    unwatchNative = null
  }
  currentPreviewId = null
}

/** Pause main playback and remember how to restore. Safe to call repeatedly. */
export function beginPreviewSession(): PreviewSnapshot {
  if (active && snapshot) return snapshot
  const player = usePlayerStore.getState()
  const song = player.queue[player.queueIndex] ?? null
  snapshot = {
    wasPlaying: player.isPlaying,
    songId: song?.id ?? null,
    position: player.currentTime,
    song,
  }
  active = true
  notify()
  if (player.isPlaying) {
    player.setPlaying(false)
  }
  return snapshot
}

async function restoreMain(snap: PreviewSnapshot) {
  const cfg = useConfigStore.getState().server
  const song = snap.song
  if (!cfg || !song) {
    usePlayerStore.getState().setPlaying(false)
    return
  }

  if (shouldUseNativeAudioEngine() && isNativeShell() && !isCasting()) {
    const quality = usePrefsStore.getState().streamQuality
    const opts = resolveStreamOpts(quality, currentStreamContext(song.id))
    const url = streamUrl(cfg, song.id, opts)
    const artId = song.coverArt || song.albumId
    await nativePlay({
      url,
      headers: streamHeaders(song.id),
      songId: song.id,
      title: song.title,
      artist: song.artist,
      album: song.album,
      artworkUrl: artId ? coverArtUrl(cfg, artId, 300) ?? undefined : undefined,
      position: Math.max(0, snap.position),
      autoplay: snap.wasPlaying,
    })
    usePlayerStore.getState().setCurrentTime(snap.position)
    usePlayerStore.getState().setPlaying(snap.wasPlaying)
    return
  }

  // Web: main <audio> was only paused — position is untouched; just resume.
  usePlayerStore.getState().setPlaying(snap.wasPlaying)
}

/**
 * Stop preview without restoring main audio — use when PlayerBar already
 * took the native engine back (user hit play on the mini player).
 */
export function abandonPreviewSession(): void {
  if (!active && !snapshot) {
    stopPreviewAudioOnly()
    return
  }
  generation += 1
  stopPreviewAudioOnly()
  snapshot = null
  active = false
  notify()
}

/** Stop preview and restore main player. No-op if session never started. */
export async function endPreviewSession(): Promise<void> {
  if (!active && !snapshot) {
    stopPreviewAudioOnly()
    return
  }
  const gen = ++generation
  stopPreviewAudioOnly()
  const snap = snapshot
  snapshot = null
  active = false
  notify()
  if (!snap) return
  try {
    await restoreMain(snap)
  } catch {
    if (gen === generation) usePlayerStore.getState().setPlaying(false)
  }
}

function armNativeLoop(startOffset: number) {
  clearLoop()
  const startedAt = Date.now()
  loopTimer = window.setInterval(() => {
    if (!active || !currentPreviewId) return
    if (Date.now() - startedAt >= LOOP_S * 1000) {
      void nativeSeek(0).catch(() => {
        /* timeOffset stream may need reload — handled below */
      })
      // Reset wall clock for next loop window
      clearLoop()
      armNativeLoop(startOffset)
    }
  }, 500)

  if (unwatchNative) unwatchNative()
  unwatchNative = watchNativePlayer((e) => {
    if (!active || !currentPreviewId) return
    if (e.songId && e.songId !== currentPreviewId) return
    if (e.state === 'ended') {
      void nativeSeek(0).catch(() => {})
    }
  })
}

/**
 * Play a ~22s chorus-style loop for `song`. Begins a session if needed.
 * Does not touch the queue or scrobble.
 */
export async function playPreview(song: Song): Promise<void> {
  beginPreviewSession()
  const gen = ++generation
  stopPreviewAudioOnly()

  const cfg = useConfigStore.getState().server
  if (!cfg || isCasting()) return

  // Best-effort lyrics for chorus markers (non-blocking if already cached)
  if (!getCachedLyrics(song.id)) {
    void fetchLyricsBackground({
      server: cfg,
      song,
      timeoutMs: 2500,
    }).catch(() => {})
  }

  const start = chorusStartSeconds(song)
  const url = previewUrl(song, start)
  if (!url) return

  currentPreviewId = song.id

  if (shouldUseNativeAudioEngine() && isNativeShell()) {
    const artId = song.coverArt || song.albumId
    await nativePlay({
      url,
      headers: streamHeaders(song.id),
      songId: song.id,
      title: song.title,
      artist: song.artist,
      album: song.album,
      artworkUrl: artId ? coverArtUrl(cfg, artId, 300) ?? undefined : undefined,
      position: 0,
      autoplay: true,
    })
    if (gen !== generation) return
    armNativeLoop(start)
    return
  }

  // Web / non-native: dedicated element — never the PlayerBar <audio>
  const audio = new Audio()
  audio.preload = 'auto'
  audio.setAttribute('playsinline', 'true')
  audio.src = url
  webAudio = audio
  const onTime = () => {
    if (!active || webAudio !== audio) return
    if (audio.currentTime >= LOOP_S) {
      try {
        audio.currentTime = 0
        void audio.play()
      } catch {
        /* ignore */
      }
    }
  }
  audio.addEventListener('timeupdate', onTime)
  webCleanup = () => audio.removeEventListener('timeupdate', onTime)
  try {
    await audio.play()
  } catch {
    /* autoplay may need a gesture — RateSwipe starts on touch */
  }
  if (gen !== generation) {
    stopWebAudio()
  }
}

export function prefetchPreview(song: Song | null | undefined) {
  const cfg = useConfigStore.getState().server
  if (!cfg || !song) return
  const quality = usePrefsStore.getState().streamQuality
  const opts = resolveStreamOpts(quality, currentStreamContext(song.id))
  const start = chorusStartSeconds(song)
  // Warm the same offset URL playPreview will request (not just the track start)
  prefetchStream(cfg, song.id, opts)
  const url = streamUrl(cfg, song.id, { ...opts, timeOffset: start })
  try {
    void fetch(url, {
      method: 'GET',
      headers: { Range: 'bytes=0-1', ...streamHeaders(song.id) },
      cache: 'no-store',
      mode: 'cors',
      credentials: 'omit',
    }).catch(() => {})
  } catch {
    /* ignore */
  }
}

/** Pause native briefly if needed when leaving without restore (tests). */
export async function pausePreviewOnly(): Promise<void> {
  stopPreviewAudioOnly()
  if (shouldUseNativeAudioEngine()) await nativePause().catch(() => {})
}
