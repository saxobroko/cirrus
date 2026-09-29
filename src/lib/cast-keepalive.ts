/**
 * While a receiver plays, nothing plays locally — so iOS suspends the app
 * shortly after the screen locks. That freezes the receiver poll, leaves the
 * lock screen showing the old track and drops its button presses.
 *
 * A silent looping track keeps the app "playing" for as long as the receiver
 * is, so the Media Session keeps following it. Skipped when the phone's own
 * output is AirPlay: local audio would pull that receiver onto AirPlay.
 */
import { Capacitor, registerPlugin, type PluginListenerHandle } from '@capacitor/core'
import { usePlayerStore } from '../stores/player'
import { useOutputStore } from './renderer-output'

interface AudioRoutePlugin {
  current(): Promise<{ airplay: boolean }>
  addListener(
    event: 'change',
    cb: (e: { airplay: boolean }) => void,
  ): Promise<PluginListenerHandle>
}

const AudioRoute = registerPlugin<AudioRoutePlugin>('AudioRoute')

/** Long enough for WebKit to treat it as main content on the lock screen */
const SILENCE_SECONDS = 30
const SAMPLE_RATE = 8000

let el: HTMLAudioElement | null = null
let airplay = false
let routeKnown = false
let initialized = false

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
  const onRoute = ({ airplay: a }: { airplay: boolean }) => {
    if (routeKnown && a === airplay) return
    routeKnown = true
    airplay = a
    sync()
  }
  void AudioRoute.current()
    .then(onRoute)
    .catch(() => onRoute({ airplay: false }))
  void AudioRoute.addListener('change', onRoute).catch(() => {})
}
