/**
 * Apple TV (tvOS) shell detection.
 * Native injects `window.CirrusTV` + `html[data-platform=tvos]` before React boots.
 */

export type CirrusTvBridge = {
  platform: 'tvos'
  player?: {
    play: (opts: Record<string, unknown>) => Promise<void>
    replace: (opts: Record<string, unknown>) => Promise<void>
    pause: () => Promise<void>
    resume: () => Promise<void>
    seek: (opts: { position: number }) => Promise<void>
    stop: () => Promise<void>
    setVolume: (opts: { volume: number }) => Promise<void>
    status: () => Promise<{
      playing: boolean
      position: number
      duration: number
      songId: string
    }>
    addStatusListener: (cb: (e: Record<string, unknown>) => void) => () => void
  }
}

declare global {
  interface Window {
    CirrusTV?: CirrusTvBridge
  }
}

export function isTvShell(): boolean {
  try {
    if (typeof document !== 'undefined' && document.documentElement.dataset.platform === 'tvos') {
      return true
    }
  } catch {
    /* ignore */
  }
  try {
    return window.CirrusTV?.platform === 'tvos'
  } catch {
    return false
  }
}

export function getTvBridge(): CirrusTvBridge | null {
  try {
    return window.CirrusTV?.platform === 'tvos' ? window.CirrusTV : null
  } catch {
    return null
  }
}
