/**
 * Smooth playback time for karaoke word fill.
 * Interpolates between coarse clock ticks with rAF so word progress is fluid
 * without re-rendering the whole Now Playing panel at 60fps.
 */

import { useEffect, useRef, useState } from 'react'
import { getClockTime, usePlaybackTime } from './playback-clock'

/**
 * When `active`, returns a smoothly interpolated playback time (seconds).
 * When inactive, returns the last clock tick (cheap).
 */
export function useSmoothPlaybackTime(active: boolean, offset = 0): number {
  const clock = usePlaybackTime()
  const [smooth, setSmooth] = useState(clock)
  const anchor = useRef({ clock, wall: performance.now() })

  useEffect(() => {
    anchor.current = { clock, wall: performance.now() }
    if (!active) setSmooth(clock)
  }, [clock, active])

  useEffect(() => {
    if (!active) return
    let raf = 0
    const loop = () => {
      const a = anchor.current
      const extrapolated = a.clock + (performance.now() - a.wall) / 1000
      const live = getClockTime()
      // Blend: follow live clock, allow slight extrapolation for smoothness
      const ahead = Math.min(0.12, Math.max(0, extrapolated - live))
      setSmooth(live + ahead)
      raf = requestAnimationFrame(loop)
    }
    raf = requestAnimationFrame(loop)
    return () => cancelAnimationFrame(raf)
  }, [active])

  return Math.max(0, (active ? smooth : clock) + offset)
}
