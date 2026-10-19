import { useEffect, useRef, useState, type RefObject } from 'react'

const SWALLOW_TAP_MS = 600

/**
 * "Display mode" for full-screen players: true after `delayMs` with no pointer,
 * touch, wheel or key input while `enabled`. Any input clears it immediately.
 *
 * While idle, the tap that wakes the controls is swallowed so it can't land on
 * whatever sits under the hidden chrome (e.g. a lyric line, which would seek).
 * A mouse resting over an element marked `data-idle-keep` keeps the chrome up.
 */
export function useIdleChrome(
  rootRef: RefObject<HTMLElement | null>,
  enabled: boolean,
  delayMs = 4000,
): boolean {
  const [idle, setIdle] = useState(false)
  const idleRef = useRef(false)
  idleRef.current = idle

  useEffect(() => {
    if (!enabled) {
      setIdle(false)
      return
    }
    let timer = 0
    let lastX = -1
    let lastY = -1
    let mouse = false
    let swallowUntil = 0

    const arm = () => {
      window.clearTimeout(timer)
      timer = window.setTimeout(() => {
        const root = rootRef.current
        // :hover sticks to the last tapped element on touch screens, so only trust it for mice
        if (mouse && root?.querySelector('[data-idle-keep]:hover')) {
          arm()
          return
        }
        setIdle(true)
      }, delayMs)
    }
    const wake = () => {
      if (idleRef.current) setIdle(false)
      arm()
    }

    const onMove = (e: PointerEvent) => {
      // Browsers fire pointermove without movement when content scrolls under a
      // still cursor (the lyrics rail does this constantly)
      if (e.screenX === lastX && e.screenY === lastY) return
      lastX = e.screenX
      lastY = e.screenY
      mouse = e.pointerType === 'mouse'
      wake()
    }
    const onDown = (e: PointerEvent) => {
      mouse = e.pointerType === 'mouse'
      if (idleRef.current) {
        swallowUntil = performance.now() + SWALLOW_TAP_MS
        e.preventDefault()
        e.stopPropagation()
      }
      wake()
    }
    const onClick = (e: MouseEvent) => {
      if (performance.now() > swallowUntil) return
      swallowUntil = 0
      e.preventDefault()
      e.stopPropagation()
    }

    window.addEventListener('pointermove', onMove, { passive: true })
    window.addEventListener('pointerdown', onDown, { capture: true })
    window.addEventListener('click', onClick, { capture: true })
    window.addEventListener('wheel', wake, { passive: true })
    window.addEventListener('keydown', wake)
    arm()
    return () => {
      window.clearTimeout(timer)
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerdown', onDown, { capture: true })
      window.removeEventListener('click', onClick, { capture: true })
      window.removeEventListener('wheel', wake)
      window.removeEventListener('keydown', wake)
    }
  }, [enabled, delayMs, rootRef])

  return enabled && idle
}
