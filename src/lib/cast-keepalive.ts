/**
 * While a receiver plays, AVPlayer is released — so iOS suspends the app
 * shortly after the screen locks. That freezes the receiver poll and drops
 * lock-screen button presses.
 *
 * A silent looping track keeps the app "playing" for as long as the receiver
 * is. Lock-screen metadata itself is owned by NativeStreamPlayer
 * (`releaseAudio` + `setNowPlayingInfo`), not WebKit Media Session.
 * Skipped when the phone's own output is AirPlay: local audio would pull
 * that receiver onto AirPlay.
 *
 * The hardware volume buttons are redirected to the receiver while casting.
 */
import { Capacitor, registerPlugin, type PluginListenerHandle } from '@capacitor/core'
import { usePlayerStore } from '../stores/player'
import { useOutputStore } from './renderer-output'

export type AudioRouteSnapshot = {
  airplay: boolean
  carAudio?: boolean
  carPlayScene?: boolean
}

interface AudioRoutePlugin {
  current(): Promise<AudioRouteSnapshot>
  addListener(
    event: 'change',
    cb: (e: AudioRouteSnapshot) => void,
  ): Promise<PluginListenerHandle>
}

const AudioRoute = registerPlugin<AudioRoutePlugin>('AudioRoute')

interface VolumeButtonsPlugin {
  start(): Promise<void>
  stop(): Promise<void>
  addListener(
    event: 'press',
    cb: (e: { direction: 'up' | 'down' }) => void,
  ): Promise<PluginListenerHandle>
}

const VolumeButtons = registerPlugin<VolumeButtonsPlugin>('VolumeButtons')

/** Receiver volume change per hardware button press (0–1 scale) */
const BUTTON_STEP = 0.02

/** Long enough for WebKit to treat it as main content on the lock screen */
const SILENCE_SECONDS = 30
const SAMPLE_RATE = 8000

let el: HTMLAudioElement | null = null
let airplay = false
let routeKnown = false
let buttonsOn = false
let initialized = false

/** Over AirPlay the buttons already reach the receiver through iOS */
function syncButtons(casting: boolean) {
  const want = casting && routeKnown && !airplay
  if (want === buttonsOn) return
  buttonsOn = want
  void (want ? VolumeButtons.start() : VolumeButtons.stop()).catch(() => {})
}

function onVolumeButton({ direction }: { direction: 'up' | 'down' }) {
  if (!buttonsOn) return
  const s = usePlayerStore.getState()
  const base = s.muted ? 0 : s.volume
  const next = Math.min(1, Math.max(0, base + (direction === 'up' ? BUTTON_STEP : -BUTTON_STEP)))
  s.setVolume(Math.round(next * 100) / 100)
}

function silentWav(): string {
  const n = SILENCE_SECONDS * SAMPLE_RATE
  const buf = new ArrayBuffer(44 + n)
  const v = new DataView(buf)
  const ascii = (at: number, s: string) => {
    for (let i = 0; i < s.length; i++) v.setUint8(at + i, s.charCodeAt(i))
  }
  ascii(0, 'RIFF')
  v.setUint32(4, 36 + n, true)
  ascii(8, 'WAVE')
  ascii(12, 'fmt ')
  v.setUint32(16, 16, true)
  v.setUint16(20, 1, true)
  v.setUint16(22, 1, true)
  v.setUint32(24, SAMPLE_RATE, true)
  v.setUint32(28, SAMPLE_RATE, true)
  v.setUint16(32, 1, true)
  v.setUint16(34, 8, true)
  ascii(36, 'data')
  v.setUint32(40, n, true)
  // Unsigned 8-bit PCM: 128 is the zero line
  new Uint8Array(buf, 44).fill(128)
  let bin = ''
  const bytes = new Uint8Array(buf)
  for (let i = 0; i < bytes.length; i += 0x8000) {
    bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  }
  return `data:audio/wav;base64,${btoa(bin)}`
}

function element(): HTMLAudioElement {
  if (el) return el
  el = new Audio()
  el.loop = true
  el.preload = 'auto'
  el.setAttribute('playsinline', 'true')
  el.setAttribute('x-webkit-airplay', 'deny')
  el.src = silentWav()
  return el
}

function sync() {
  const casting = Boolean(useOutputStore.getState().renderer)
  syncButtons(casting)
  if (!casting) {
    if (el) {
      el.pause()
      el.removeAttribute('src')
      el.load()
      el = null
    }
    return
  }
  const want = routeKnown && !airplay && usePlayerStore.getState().isPlaying
  if (want) {
    const a = element()
    if (a.paused) void a.play().catch(() => {})
  } else if (el && !el.paused) {
    el.pause()
  }
}

export function initCastKeepalive() {
  if (initialized || Capacitor.getPlatform() !== 'ios') return
  initialized = true
  useOutputStore.subscribe((s, prev) => {
    if (s.renderer !== prev.renderer) sync()
  })
  usePlayerStore.subscribe((s, prev) => {
    if (s.isPlaying !== prev.isPlaying) sync()
  })
  // Autoplay can refuse a start without a gesture (re-attach on launch)
  window.addEventListener('pointerdown', sync, { capture: true })
  const onRoute = ({ airplay: a }: AudioRouteSnapshot) => {
    if (routeKnown && a === airplay) return
    routeKnown = true
    airplay = a
    sync()
  }
  void AudioRoute.current()
    .then(onRoute)
    .catch(() => onRoute({ airplay: false }))
  void AudioRoute.addListener('change', onRoute).catch(() => {})
  void VolumeButtons.addListener('press', onVolumeButton).catch(() => {})
}

/** Subscribe to iOS audio-route changes (AirPlay / CarPlay). */
export function watchAudioRoute(
  cb: (route: AudioRouteSnapshot) => void,
): () => void {
  if (Capacitor.getPlatform() !== 'ios') return () => {}
  let handle: PluginListenerHandle | undefined
  void AudioRoute.current()
    .then(cb)
    .catch(() => cb({ airplay: false, carAudio: false }))
  void AudioRoute.addListener('change', cb).then((h) => {
    handle = h
  })
  return () => {
    void handle?.remove()
  }
}
