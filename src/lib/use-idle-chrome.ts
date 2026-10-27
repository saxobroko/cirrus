import { useEffect, useRef, useState, type RefObject } from 'react'

const SWALLOW_TAP_MS = 600
const DOUBLE_TAP_MS = 340

/**
 * "Display mode" for full-screen players: true after `delayMs` with no pointer,
 * touch, wheel or key input while `enabled`. Any input clears it immediately.
 *
 * While idle, the tap that wakes the controls is swallowed so it can't land on
 * whatever sits under the hidden chrome (e.g. a lyric line, which would seek).
 * A mouse resting over an element marked `data-idle-keep` keeps the chrome up.
 *
 * With `doubleTapHide`, a second tap (outside buttons/inputs/lyrics) while
 * chrome is visible hides it again; the inactivity timer still applies.
 */
export function useIdleChrome(
  rootRef: RefObject<HTMLElement | null>,
  enabled: boolean,
  delayMs = 4000,
  /** When true, chrome starts hidden until the first interaction. */
  startIdle = false,
  /** Double-tap empty areas to hide chrome while it is visible. */
  doubleTapHide = false,
): boolean {
  const [idle, setIdle] = useState(startIdle)
  const idleRef = useRef(idle)
  idleRef.current = idle

  useEffect(() => {
    if (!enabled) {
      setIdle(false)
      return
    }
    if (startIdle) setIdle(true)
    let timer = 0
    let lastX = -1
    let lastY = -1
    let mouse = false
    let swallowUntil = 0
    let lastTapAt = 0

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
    const hide = () => {
      window.clearTimeout(timer)
      setIdle(true)
      lastTapAt = 0
    }
    const isControlTarget = (t: EventTarget | null) => {
      const el = t as HTMLElement | null
      return Boolean(
        el?.closest?.(
          'button, a, input, select, textarea, label, .np-lyric, [data-no-idle-toggle]',
        ),
      )
    }
    const isDismissTarget = (t: EventTarget | null) => {
      const el = t as HTMLElement | null
      return Boolean(el?.closest?.('[data-idle-dismiss]'))
    }

    const onMove = (e: PointerEvent) => {
      // Browsers fire pointermove without movement when content scrolls under a
      // still cursor (the lyrics rail does this constantly)
      if (e.screenX === lastX && e.screenY === lastY) return
      lastX = e.screenX
      lastY = e.screenY
      mouse = e.pointerType === 'mouse'
      // Pure mouse rest shouldn't count as activity for double-tap; still wake
      wake()
    }
    const onDown = (e: PointerEvent) => {
      mouse = e.pointerType === 'mouse'
      const root = rootRef.current
      if (root && !root.contains(e.target as Node)) {
        wake()
        return
      }

      if (idleRef.current) {
        // Close / dismiss controls must work even while chrome is hidden
        if (isDismissTarget(e.target)) {
          lastTapAt = 0
          return
        }
        swallowUntil = performance.now() + SWALLOW_TAP_MS
        e.preventDefault()
        e.stopPropagation()
        lastTapAt = 0
        wake()
        return
      }

      if (doubleTapHide && !isControlTarget(e.target)) {
        const now = performance.now()
        if (now - lastTapAt < DOUBLE_TAP_MS) {
          swallowUntil = now + SWALLOW_TAP_MS
          e.preventDefault()
          e.stopPropagation()
          hide()
          return
        }
        lastTapAt = now
      }

      wake()
    }
    const onClick = (e: MouseEvent) => {
      if (performance.now() > swallowUntil) return
      // Never eat real controls — wake-from-idle swallow must not block Close
      if (isDismissTarget(e.target) || isControlTarget(e.target)) {
        swallowUntil = 0
        return
      }
      swallowUntil = 0
      e.preventDefault()
      e.stopPropagation()
    }

    window.addEventListener('pointermove', onMove, { passive: true })
    window.addEventListener('pointerdown', onDown, { capture: true })
    window.addEventListener('click', onClick, { capture: true })
    window.addEventListener('wheel', wake, { passive: true })
    window.addEventListener('keydown', wake)
    if (!startIdle) arm()
    return () => {
      window.clearTimeout(timer)
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerdown', onDown, { capture: true })
      window.removeEventListener('click', onClick, { capture: true })
      window.removeEventListener('wheel', wake)
      window.removeEventListener('keydown', wake)
    }
  }, [enabled, delayMs, rootRef, startIdle, doubleTapHide])

  return enabled && idle
}
