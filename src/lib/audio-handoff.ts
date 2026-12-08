/**
 * Seamless mid-song URL upgrade: load a better source on a muted standby
 * <audio>, sync to the primary playhead, then cut over without reloading the
 * playing element (which always gaps on iOS WKWebView).
 */

import { bufferedAhead } from './audio-buffer'
import { prepareMediaElementCors } from './media-cors'

export type HandoffResult = 'swapped' | 'aborted' | 'timeout' | 'failed'

export type HandoffOptions = {
  primary: HTMLAudioElement
  standby: HTMLAudioElement
  url: string
  /** Absolute track time to land on (not element-relative) */
  trackTime: () => number
  signal: AbortSignal
  /** Pause the outgoing element without triggering auto-resume */
  pausePrimary: (el: HTMLAudioElement) => void
  minAhead?: number
  maxDriftSec?: number
  timeoutMs?: number
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new DOMException('Aborted', 'AbortError'))
      return
    }
    const t = window.setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      window.clearTimeout(t)
      reject(new DOMException('Aborted', 'AbortError'))
    }
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

function waitMetadata(el: HTMLAudioElement, signal: AbortSignal): Promise<void> {
  if (el.readyState >= HTMLMediaElement.HAVE_METADATA) return Promise.resolve()
  return new Promise((resolve, reject) => {
    const onMeta = () => {
      cleanup()
      resolve()
    }
    const onErr = () => {
      cleanup()
      reject(new Error('standby load failed'))
    }
    const onAbort = () => {
      cleanup()
      reject(new DOMException('Aborted', 'AbortError'))
    }
    const cleanup = () => {
      el.removeEventListener('loadedmetadata', onMeta)
      el.removeEventListener('error', onErr)
      signal.removeEventListener('abort', onAbort)
    }
    el.addEventListener('loadedmetadata', onMeta, { once: true })
    el.addEventListener('error', onErr, { once: true })
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

/**
 * Prepare standby at `url`, sync to primary, play standby, pause primary.
 * Caller swaps which element is treated as primary after a successful return.
 */
export async function handoffToUrl(
  opts: HandoffOptions,
): Promise<{ result: HandoffResult; driftMs?: number; at?: number }> {
  const {
    primary,
    standby,
    url,
    trackTime,
    signal,
    pausePrimary,
    minAhead = 1.5,
    maxDriftSec = 0.08,
    timeoutMs = 4_000,
  } = opts

  if (signal.aborted) return { result: 'aborted' }
  if (!url || primary === standby) return { result: 'failed' }

  const deadline = Date.now() + timeoutMs
  const atStart = trackTime()

  try {
    standby.muted = true
    standby.preload = 'auto'
    ;(standby as HTMLAudioElement & { playsInline?: boolean }).playsInline = true
    // crossOrigin before src — required for Web Audio after the slot swap
    prepareMediaElementCors(standby, url)
    if (standby.src !== url) {
      standby.src = url
    }
    standby.load()
    await waitMetadata(standby, signal)
    if (signal.aborted) return { result: 'aborted' }

    // Seek standby to the current track time (full file / cached = offset 0)
    const seekTo = Math.max(0, trackTime())
    try {
      if (typeof standby.fastSeek === 'function') standby.fastSeek(seekTo)
      else standby.currentTime = seekTo
    } catch {
      try {
        standby.currentTime = seekTo
      } catch {
        return { result: 'failed', at: seekTo }
      }
    }

    // Wait until standby has enough buffer at the playhead and is close in time
    while (Date.now() < deadline) {
      if (signal.aborted) return { result: 'aborted' }
      if (primary.paused) return { result: 'aborted' }

      const target = trackTime()
      const drift = Math.abs(standby.currentTime - target)
      const ahead = bufferedAhead(standby)
      const near =
        standby.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA &&
        ahead >= minAhead &&
        drift <= maxDriftSec

      if (near) break

      // Nudge seek if we drifted while buffering
      if (
        standby.readyState >= HTMLMediaElement.HAVE_METADATA &&
        Math.abs(standby.currentTime - target) > maxDriftSec * 2
      ) {
        try {
          standby.currentTime = target
        } catch {
          /* ignore */
        }
      }
      await sleep(50, signal)
    }

    if (Date.now() >= deadline) {
      return { result: 'timeout', at: trackTime() }
    }
    if (signal.aborted || primary.paused) return { result: 'aborted' }

    // Final sync then cut
    const cutAt = trackTime()
    try {
      standby.currentTime = cutAt
    } catch {
      /* ignore */
    }
    const driftMs = Math.round(Math.abs(standby.currentTime - cutAt) * 1000)

    try {
      await standby.play()
    } catch {
      return { result: 'failed', at: cutAt, driftMs }
    }
    if (signal.aborted) {
      standby.pause()
      return { result: 'aborted' }
    }

    // Unmute standby only after it's actually playing, then stop primary.
    // Do NOT clear primary.src here — removeAttribute+load fires `ended` on the
    // still-active element (swap happens in the caller), which skips the queue.
    standby.muted = false
    pausePrimary(primary)

    return { result: 'swapped', at: cutAt, driftMs }
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') {
      return { result: 'aborted', at: atStart }
    }
    return { result: 'failed', at: trackTime() }
  }
}

/** Clear standby so it isn't holding a stream open */
export function clearStandby(standby: HTMLAudioElement | null) {
  if (!standby) return
  try {
    standby.pause()
    standby.muted = true
    standby.removeAttribute('src')
    standby.load()
  } catch {
    /* ignore */
  }
}
