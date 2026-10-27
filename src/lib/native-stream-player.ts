/**
 * In-process AVPlayer bridge for the iOS Capacitor shell.
 * Owns all local audible playback on iOS (speaker, Bluetooth, CarPlay).
 * HTML5 <audio> remains for web and for DLNA cast keepalive only.
 */
import { Capacitor, registerPlugin, type PluginListenerHandle } from '@capacitor/core'
import { isNativeShell } from './api-base'
import { isCasting } from './renderer-output'

export type NativePlayerStatus = {
  state: 'playing' | 'paused' | 'ended' | 'error' | 'time' | 'stopped' | 'next' | 'previous'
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

interface NativeStreamPlayerPlugin {
  play(opts: PlayOpts): Promise<void>
  replace(opts: ReplaceOpts): Promise<void>
  pause(): Promise<void>
  resume(): Promise<void>
  seek(opts: { position: number }): Promise<void>
  stop(): Promise<void>
  setVolume(opts: { volume: number }): Promise<void>
  status(): Promise<{ playing: boolean; position: number; duration: number; songId: string }>
  addListener(
    event: 'status',
    cb: (e: NativePlayerStatus) => void,
  ): Promise<PluginListenerHandle>
}

const NativeStreamPlayer = registerPlugin<NativeStreamPlayerPlugin>('NativeStreamPlayer')

export function isNativeStreamPlayerAvailable(): boolean {
  return Capacitor.getPlatform() === 'ios'
}

/** True when AVPlayer should own local music (iOS shell, not casting). */
export function shouldUseNativeAudioEngine(): boolean {
  return isNativeStreamPlayerAvailable() && isNativeShell() && !isCasting()
}

export async function nativePlay(opts: PlayOpts): Promise<void> {
  if (!isNativeStreamPlayerAvailable()) return
  await NativeStreamPlayer.play(opts)
}

/** Force a new item at position (live→cached / stream→download / recover). */
export async function nativeReplace(opts: ReplaceOpts): Promise<void> {
  if (!isNativeStreamPlayerAvailable()) return
  await NativeStreamPlayer.replace(opts)
}

export async function nativePause(): Promise<void> {
  if (!isNativeStreamPlayerAvailable()) return
  await NativeStreamPlayer.pause()
}

export async function nativeResume(): Promise<void> {
  if (!isNativeStreamPlayerAvailable()) return
  await NativeStreamPlayer.resume()
}

export async function nativeSeek(position: number): Promise<void> {
  if (!isNativeStreamPlayerAvailable()) return
  await NativeStreamPlayer.seek({ position })
}

export async function nativeStop(): Promise<void> {
  if (!isNativeStreamPlayerAvailable()) return
  await NativeStreamPlayer.stop()
}

export async function nativeSetVolume(volume: number): Promise<void> {
  if (!isNativeStreamPlayerAvailable()) return
  await NativeStreamPlayer.setVolume({ volume: Math.max(0, Math.min(1, volume)) })
}

export async function nativeStatus() {
  if (!isNativeStreamPlayerAvailable()) {
    return { playing: false, position: 0, duration: 0, songId: '' }
  }
  return NativeStreamPlayer.status()
}

export function watchNativePlayer(cb: (e: NativePlayerStatus) => void): () => void {
  if (!isNativeStreamPlayerAvailable()) return () => {}
  let handle: PluginListenerHandle | undefined
  void NativeStreamPlayer.addListener('status', cb).then((h) => {
    handle = h
  })
  return () => {
    void handle?.remove()
  }
}
