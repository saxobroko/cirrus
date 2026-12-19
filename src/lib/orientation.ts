import { registerPlugin } from '@capacitor/core'
import { isNativeShell } from './api-base'

interface OrientationPlugin {
  setLandscapeAllowed(opts: { allowed: boolean }): Promise<{ allowed: boolean }>
  current(): Promise<{
    landscape: boolean
    deviceLandscape?: boolean
    allowed: boolean
    mac?: boolean
  }>
}

/** iOS app window on Mac — mouse/trackpad, no phone touchscreen. */
export function isMacHost(): boolean {
  try {
    if (document.documentElement.classList.contains('cirrus-mac')) return true
  } catch {
    /* ignore */
  }
  try {
    if (isNativeShell() && navigator.maxTouchPoints === 0) return true
  } catch {
    /* ignore */
  }
  return false
}

/**
 * Phone-on-its-side stage. Mac, iPad, and desktop windows stay in browse chrome
 * even though those viewports are landscape.
 */
export function shouldUsePhoneLandscapeStage(): boolean {
  if (isMacHost()) return false
  if (!isLandscapeViewport()) return false
  const shortSide = Math.min(window.innerWidth, window.innerHeight)
  return shortSide <= 500
}

const Native = registerPlugin<OrientationPlugin>('Orientation')

/** Unlock landscape (native). No-op on web. */
export async function setLandscapeAllowed(allowed: boolean): Promise<void> {
  if (!isNativeShell()) return
  // Don't gate on isPluginAvailable — manually registered CAP plugins can
  // report unavailable even when the bridge call works.
  try {
    await Native.setLandscapeAllowed({ allowed })
  } catch {
    /* plugin not ready yet */
  }
}

export function isLandscapeViewport(): boolean {
  try {
    return window.matchMedia('(orientation: landscape)').matches
  } catch {
    return window.innerWidth > window.innerHeight
  }
}

/** True when the phone is on its side even if the UI is still portrait-locked. */
export async function isDeviceLandscape(): Promise<boolean> {
  if (!isNativeShell()) return isLandscapeViewport()
  try {
    const cur = await Native.current()
    if (typeof cur.deviceLandscape === 'boolean') return cur.deviceLandscape
    return cur.landscape
  } catch {
    return isLandscapeViewport()
  }
}

/** Subscribe to viewport orientation changes. */
export function onOrientationChange(
  cb: (landscape: boolean) => void,
): () => void {
  const mq = window.matchMedia('(orientation: landscape)')
  const fire = () => cb(mq.matches)
  fire()
  if (typeof mq.addEventListener === 'function') {
    mq.addEventListener('change', fire)
    return () => mq.removeEventListener('change', fire)
  }
  // Safari < 14
  mq.addListener(fire)
  return () => mq.removeListener(fire)
}
