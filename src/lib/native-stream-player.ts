/**
 * In-process AVPlayer bridge for iOS Capacitor and tvOS WKWebView shells.
 * Owns all local audible playback on native (speaker, Bluetooth, CarPlay, TV).
 * HTML5 <audio> remains for web and for DLNA cast keepalive only.
 */
import { Capacitor, registerPlugin, type PluginListenerHandle } from '@capacitor/core'
import { isNativeShell } from './api-base'
import { isCasting } from './renderer-output'
import { getTvBridge, isTvShell } from './tv-shell'

export type NativePlayerStatus = {
  state:
    | 'playing'
    | 'paused'
    | 'ended'
    | 'error'
    | 'time'
    | 'stopped'
    | 'released'
    | 'seek'
    | 'next'
    | 'previous'
  songId?: string
  position?: number
  duration?: number
  playing?: boolean
  message?: string
}

type PlayOpts = {
  url: string
  headers?: Record<string, string>
  songId?: string
  title?: string
  artist?: string
  album?: string
  artworkUrl?: string
  position?: number
  /** When false, preload/seek only — used on launch so restore doesn't autoplay. */
  autoplay?: boolean
}

type ReplaceOpts = {
  url: string
  headers?: Record<string, string>
  position?: number
  artworkUrl?: string
}

type NowPlayingInfoOpts = {
  songId?: string
  title?: string
  artist?: string
  album?: string
  position: number
  duration: number
  isPlaying: boolean
  artworkUrl?: string
  headers?: Record<string, string>
}

interface NativeStreamPlayerPlugin {
  play(opts: PlayOpts): Promise<void>
  replace(opts: ReplaceOpts): Promise<void>
  pause(): Promise<void>
  resume(): Promise<void>
  seek(opts: { position: number }): Promise<void>
  stop(): Promise<void>
  releaseAudio(opts?: { keepNowPlaying?: boolean }): Promise<void>
  setNowPlayingInfo(opts: NowPlayingInfoOpts): Promise<void>
  setVolume(opts: { volume: number }): Promise<void>
  status(): Promise<{ playing: boolean; position: number; duration: number; songId: string }>
  addListener(
    event: 'status',
    cb: (e: NativePlayerStatus) => void,
  ): Promise<PluginListenerHandle>
}

const NativeStreamPlayer = registerPlugin<NativeStreamPlayerPlugin>('NativeStreamPlayer')

function tvPlayer() {
  return getTvBridge()?.player ?? null
}

export function isNativeStreamPlayerAvailable(): boolean {
  if (isTvShell() && tvPlayer()) return true
  return Capacitor.getPlatform() === 'ios'
}

/** True when AVPlayer should own local music (native shell, not casting). */
export function shouldUseNativeAudioEngine(): boolean {
  return isNativeStreamPlayerAvailable() && isNativeShell() && !isCasting()
}

export async function nativePlay(opts: PlayOpts): Promise<void> {
  const tv = tvPlayer()
  if (tv) {
    await tv.play(opts)
    return
  }
  if (!isNativeStreamPlayerAvailable()) return
  await NativeStreamPlayer.play(opts)
}

/** Force a new item at position (live→cached / stream→download / recover). */
export async function nativeReplace(opts: ReplaceOpts): Promise<void> {
  const tv = tvPlayer()
  if (tv) {
    await tv.replace(opts)
    return
  }
  if (!isNativeStreamPlayerAvailable()) return
  await NativeStreamPlayer.replace(opts)
}

export async function nativePause(): Promise<void> {
  const tv = tvPlayer()
  if (tv) {
    await tv.pause()
    return
  }
  if (!isNativeStreamPlayerAvailable()) return
  await NativeStreamPlayer.pause()
}

export async function nativeResume(): Promise<void> {
  const tv = tvPlayer()
  if (tv) {
    await tv.resume()
    return
  }
  if (!isNativeStreamPlayerAvailable()) return
  await NativeStreamPlayer.resume()
}

export async function nativeSeek(position: number): Promise<void> {
  const tv = tvPlayer()
  if (tv) {
    await tv.seek({ position })
    return
  }
  if (!isNativeStreamPlayerAvailable()) return
  await NativeStreamPlayer.seek({ position })
}

export async function nativeStop(): Promise<void> {
  const tv = tvPlayer()
  if (tv) {
    await tv.stop()
    return
  }
  if (!isNativeStreamPlayerAvailable()) return
  await NativeStreamPlayer.stop()
}

/** Tear down AVPlayer for a cast handoff without blanking lock screen Now Playing. */
export async function nativeReleaseForCast(): Promise<void> {
  if (tvPlayer()) {
    // tvOS has no phone lock screen to preserve
    await nativeStop()
    return
  }
  if (!isNativeStreamPlayerAvailable()) return
  await NativeStreamPlayer.releaseAudio({ keepNowPlaying: true })
}

/** Mirror cast / remote playback into MPNowPlayingInfoCenter. */
export async function nativeSetNowPlaying(opts: NowPlayingInfoOpts): Promise<void> {
  if (tvPlayer() || !isNativeStreamPlayerAvailable()) return
  await NativeStreamPlayer.setNowPlayingInfo(opts)
}

/** AVPlayer.volume is 0–1; native applies extra gain above unity via audio mix. */
const NATIVE_VOLUME_MAX = 4

export async function nativeSetVolume(volume: number): Promise<void> {
  const v = Math.max(0, Math.min(NATIVE_VOLUME_MAX, volume))
  const tv = tvPlayer()
  if (tv) {
    await tv.setVolume({ volume: v })
    return
  }
  if (!isNativeStreamPlayerAvailable()) return
  await NativeStreamPlayer.setVolume({ volume: v })
}

export async function nativeStatus() {
  const tv = tvPlayer()
  if (tv) return tv.status()
  if (!isNativeStreamPlayerAvailable()) {
    return { playing: false, position: 0, duration: 0, songId: '' }
  }
  return NativeStreamPlayer.status()
}

export function watchNativePlayer(cb: (e: NativePlayerStatus) => void): () => void {
  const tv = tvPlayer()
  if (tv) {
    return tv.addStatusListener((e) => cb(e as NativePlayerStatus))
  }
  if (!isNativeStreamPlayerAvailable()) return () => {}
  let handle: PluginListenerHandle | undefined
  void NativeStreamPlayer.addListener('status', cb).then((h) => {
    handle = h
  })
  return () => {
    void handle?.remove()
  }
}
