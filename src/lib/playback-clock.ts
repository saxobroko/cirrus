import { useSyncExternalStore } from 'react'

/**
 * The playback position, published straight from the <audio> element.
 *
 * This is deliberately NOT React state on PlayerBar. Position used to flow
 * down as a `currentTime` prop, so every tick re-rendered the player bar,
 * the queue dock and the whole 2k-line now-playing panel — lyrics, up next,
 * album tracks and all — several times a second. Two things went wrong:
 * the re-render itself was most of the frame budget, and the old clock ran
 * on requestAnimationFrame, so once frames started dropping the clock
 * dropped with them and the highlighted lyric drifted behind the audio.
 *
 * Now only the leaves that actually show time subscribe here, and the tick
 * is a plain interval that keeps time whatever the renderer is doing.
 *
 * Duration is not published here — it changes about once per track, so it
 * stays ordinary React state on PlayerBar.
 */

const TICK_MS = 100
/** Sub-frame jitter is not worth a render pass. */
const EPSILON = 0.05

let time = 0
let timeAt = 0
/** Bumped on every published tick; the snapshot React compares against. */
let version = 0
const listeners = new Set<() => void>()

let intervalId: number | null = null
let readPosition: (() => number | null) | null = null

function emit() {
  version++
  for (const l of listeners) l()
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

function getVersion(): number {
  return version
}

/** Current position in seconds, without subscribing. For event handlers. */
export function getClockTime(): number {
  return time
}

/** Current position plus the `Date.now()` it was read at. */
export function getClockSample(): { time: number; at: number } {
  return { time, at: timeAt }
}

/**
 * Publish a position immediately — used after a seek so the UI and the
 * lyric highlight snap to the new spot instead of waiting for the next tick.
 */
export function publishClock(t: number) {
  time = Number.isFinite(t) ? Math.max(0, t) : 0
  timeAt = Date.now()
  emit()
}

/**
 * Point the clock at the element that owns playback. Only PlayerBar calls
 * this; `read` returns the current position, or null to skip the tick (for
 * example while the user has hold of the seek bar). Returns a teardown.
 */
export function startClock(read: () => number | null): () => void {
  readPosition = read
  intervalId ??= window.setInterval(() => {
    const next = readPosition?.()
    if (next == null) return
    if (Math.abs(next - time) < EPSILON) {
      timeAt = Date.now()
      return
    }
    time = next
    timeAt = Date.now()
    emit()
  }, TICK_MS)
  return () => {
    readPosition = null
    if (intervalId != null) {
      window.clearInterval(intervalId)
      intervalId = null
    }
  }
}

/** Subscribe to the playback position. Use in leaf components only. */
export function usePlaybackTime(): number {
  useSyncExternalStore(subscribe, getVersion, getVersion)
  return time
}
