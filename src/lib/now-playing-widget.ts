/**
 * iOS home / lock screen widget bridge.
 *
 * Pushes the current track + play state to the native NowPlayingWidget plugin
 * (App Group storage read by the WidgetKit extension) and runs the widget's
 * play / skip buttons, which arrive as `command` events.
 */
import { Capacitor, registerPlugin } from '@capacitor/core'
import { usePlayerStore } from '../stores/player'
import { getClockTime } from './playback-clock'

type WidgetAction = 'toggle' | 'next' | 'previous'

interface NowPlayingWidgetPlugin {
  update(opts: {
    songId: string
    title: string
    artist: string
    album: string
    isPlaying: boolean
    position: number
    duration: number
  }): Promise<void>
  setArtwork(opts: { songId: string; dataUrl: string }): Promise<void>
  clear(): Promise<void>
  addListener(
    event: 'command',
    cb: (e: { action: WidgetAction }) => void,
  ): Promise<{ remove: () => Promise<void> }>
}

const NowPlayingWidget = registerPlugin<NowPlayingWidgetPlugin>('NowPlayingWidget')

/** A position jump this far from where playback should be counts as a seek. */
const SEEK_THRESHOLD_S = 3
const PUSH_DEBOUNCE_MS = 250

function supported(): boolean {
  return Capacitor.getPlatform() === 'ios'
}

let lastArtworkSongId: string | null = null

/** Hand the widget the same data-URL cover the Media Session uses. */
export function pushWidgetArtwork(songId: string, dataUrl: string) {
  if (!supported() || songId === lastArtworkSongId) return
  lastArtworkSongId = songId
  NowPlayingWidget.setArtwork({ songId, dataUrl }).catch(() => {
    lastArtworkSongId = null
  })
}

export function startNowPlayingWidgetSync(): () => void {
  if (!supported()) return () => {}

  let timer: number | null = null
  let pushed: {
    key: string
    position: number
    at: number
    playing: boolean
  } | null = null

  const push = () => {
    timer = null
    const s = usePlayerStore.getState()
    const song = s.queue[s.queueIndex]
    if (!song) {
      if (pushed) void NowPlayingWidget.clear().catch(() => {})
      pushed = null
      lastArtworkSongId = null
      return
    }
    const duration = s.duration > 0 ? s.duration : song.duration || 0
    const position = getClockTime() || s.currentTime
    pushed = {
      key: `${song.id}|${s.isPlaying}|${Math.round(duration)}`,
      position,
      at: Date.now(),
      playing: s.isPlaying,
    }
    void NowPlayingWidget.update({
      songId: song.id,
      title: song.title,
      artist: song.artist || 'Unknown artist',
      album: song.album || '',
      isPlaying: s.isPlaying,
      position,
      duration,
    }).catch(() => {})
  }

  const schedule = () => {
    if (timer != null) window.clearTimeout(timer)
    timer = window.setTimeout(push, PUSH_DEBOUNCE_MS)
  }

  const unsubscribe = usePlayerStore.subscribe((s) => {
    const song = s.queue[s.queueIndex]
    if (!song) {
      if (pushed) schedule()
      return
    }
    const duration = s.duration > 0 ? s.duration : song.duration || 0
    const key = `${song.id}|${s.isPlaying}|${Math.round(duration)}`
    if (!pushed || pushed.key !== key) {
      schedule()
      return
    }
    const expected = pushed.playing
      ? pushed.position + (Date.now() - pushed.at) / 1000
      : pushed.position
    if (Math.abs(s.currentTime - expected) > SEEK_THRESHOLD_S) schedule()
  })

  schedule()

  const listener = NowPlayingWidget.addListener('command', ({ action }) => {
    const player = usePlayerStore.getState()
    if (action === 'toggle') player.togglePlay()
    else if (action === 'next') player.next()
    else if (action === 'previous') player.prev()
  })

  return () => {
    unsubscribe()
    if (timer != null) window.clearTimeout(timer)
    void listener.then((l) => l.remove())
  }
}
