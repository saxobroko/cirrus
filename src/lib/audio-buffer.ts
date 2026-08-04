/**
 * Playback readiness helpers — avoid starting before the browser has a
 * usable buffer (main cause of start-of-track stutters on mobile / FLAC).
 *
 * Balance: too long = laggy track changes; too short = start-of-track stutters.
 */

/** Seconds of buffered media ahead of playhead we want before calling play() */
export const MIN_BUFFER_AHEAD = 0.9

/** Max wait for buffer before we play anyway (ms) */
export const BUFFER_WAIT_MS = 3200

export function bufferedAhead(audio: HTMLMediaElement): number {
  try {
    const t = audio.currentTime || 0
    const buf = audio.buffered
    for (let i = 0; i < buf.length; i++) {
      if (buf.start(i) <= t + 0.05 && buf.end(i) > t) {
        return buf.end(i) - t
      }
    }
    if (buf.length > 0) {
      // Sometimes range starts slightly after 0
      return Math.max(0, buf.end(buf.length - 1) - t)
    }
  } catch {
    /* ignore */
  }
  return 0
}

export function hasEnoughBuffer(
  audio: HTMLMediaElement,
  minAhead = MIN_BUFFER_AHEAD,
): boolean {
  // HAVE_ENOUGH_DATA → browser thinks it can play through; start immediately
  if (audio.readyState >= HTMLMediaElement.HAVE_ENOUGH_DATA) return true
  if (audio.readyState >= HTMLMediaElement.HAVE_FUTURE_DATA) {
    return bufferedAhead(audio) >= minAhead * 0.45
  }
  if (audio.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA) {
    return bufferedAhead(audio) >= minAhead
  }
  return false
}

/**
 * Resolve when the element is ready to start without stutter, or after timeout.
 */
export function waitForPlaybackReady(
  audio: HTMLMediaElement,
  opts?: { minAhead?: number; timeoutMs?: number; signal?: AbortSignal },
): Promise<void> {
  const minAhead = opts?.minAhead ?? MIN_BUFFER_AHEAD
  const timeoutMs = opts?.timeoutMs ?? BUFFER_WAIT_MS

  if (hasEnoughBuffer(audio, minAhead)) return Promise.resolve()

  return new Promise((resolve) => {
    let done = false
    const finish = () => {
      if (done) return
      done = true
      cleanup()
      resolve()
    }

    const onProgress = () => {
      if (hasEnoughBuffer(audio, minAhead)) finish()
    }

    const onCanPlay = () => {
      // canplay alone is not enough for FLAC — still check buffer
      if (hasEnoughBuffer(audio, minAhead * 0.5)) finish()
    }

    const onCanPlayThrough = () => finish()

    const cleanup = () => {
      audio.removeEventListener('progress', onProgress)
      audio.removeEventListener('canplay', onCanPlay)
      audio.removeEventListener('canplaythrough', onCanPlayThrough)
      audio.removeEventListener('loadeddata', onProgress)
      if (timer) window.clearTimeout(timer)
      opts?.signal?.removeEventListener('abort', finish)
    }

    audio.addEventListener('progress', onProgress)
    audio.addEventListener('canplay', onCanPlay)
    audio.addEventListener('canplaythrough', onCanPlayThrough)
    audio.addEventListener('loadeddata', onProgress)
    opts?.signal?.addEventListener('abort', finish)

    const timer = window.setTimeout(finish, timeoutMs)

    // Immediate re-check (may already have data)
    onProgress()
  })
}
