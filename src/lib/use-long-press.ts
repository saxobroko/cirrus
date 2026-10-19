import { useEffect, useRef } from 'react'
import { Capacitor } from '@capacitor/core'
import { Haptics, ImpactStyle } from '@capacitor/haptics'

const HOLD_MS = 450
const MOVE_TOLERANCE_PX = 10
const SWIPE_TRIGGER_PX = 72
const SWIPE_MAX_PX = 112

const GHOST_CLICK_MS = 600

function haptic(style: ImpactStyle) {
  if (Capacitor.isNativePlatform()) void Haptics.impact({ style }).catch(() => {})
}

/**
 * WKWebView still synthesizes a click when a long-press is released, aimed at whatever is
 * under the finger by then — usually the action sheet's backdrop, which dismisses it.
 * Swallow mouse/click events app-wide from the gesture firing until shortly after release.
 */
let suppressUntil = 0

function swallowGhost(e: Event) {
  if (performance.now() > suppressUntil) return
  e.preventDefault()
  e.stopPropagation()
}

let holding = false

if (typeof window !== 'undefined') {
  for (const type of ['click', 'mousedown', 'mouseup'] as const) {
    window.addEventListener(type, swallowGhost, true)
  }
  // Rows can unmount mid-hold (sheet opens, list re-renders), so track release globally.
  const release = () => {
    if (!holding) return
    holding = false
    suppressUntil = performance.now() + GHOST_CLICK_MS
  }
  window.addEventListener('touchend', release, true)
  window.addEventListener('touchcancel', release, true)
  window.addEventListener(
    'touchstart',
    () => {
      if (!holding) suppressUntil = 0
    },
    true,
  )
}

function holdFired() {
  holding = true
  // Upper bound in case the release never reaches window (target detached)
  suppressUntil = performance.now() + 10_000
}

/**
 * Touch long-press (and optional swipe-left) for iOS, where WKWebView never fires
 * `contextmenu`. Spread the returned handlers onto the element alongside its `onClick`.
 * Swipe sets `data-swipe="active|armed"` on the element's parent for the reveal styling.
 */
export function useLongPress<T>(
  onLongPress: (target: T, x: number, y: number) => void,
  opts: { onSwipeLeft?: (target: T) => void } = {},
) {
  const timer = useRef<number | null>(null)
  const start = useRef<{ x: number; y: number } | null>(null)
  const mode = useRef<'pending' | 'swipe' | 'scroll' | null>(null)
  const armed = useRef(false)
  const fired = useRef(false)
  const cb = useRef(onLongPress)
  cb.current = onLongPress
  const swipe = useRef(opts.onSwipeLeft)
  swipe.current = opts.onSwipeLeft

  const clearTimer = () => {
    if (timer.current != null) window.clearTimeout(timer.current)
    timer.current = null
  }

  useEffect(() => clearTimer, [])

  const resetSwipe = (el: HTMLElement) => {
    el.style.transition = 'transform 0.36s cubic-bezier(0.2, 0.8, 0.2, 1)'
    el.style.transform = ''
    const wrap = el.parentElement
    window.setTimeout(() => {
      el.style.transition = ''
      if (wrap) delete wrap.dataset.swipe
    }, 360)
  }

  return (target: T) => ({
    onTouchStart: (e: React.TouchEvent<HTMLElement>) => {
      clearTimer()
      if (e.touches.length !== 1) {
        mode.current = null
        return
      }
      const t = e.touches[0]
      fired.current = false
      armed.current = false
      mode.current = 'pending'
      start.current = { x: t.clientX, y: t.clientY }
      timer.current = window.setTimeout(() => {
        timer.current = null
        const p = start.current
        if (mode.current !== 'pending' || !p) return
        mode.current = null
        fired.current = true
        holdFired()
        haptic(ImpactStyle.Medium)
        cb.current(target, p.x, p.y)
      }, HOLD_MS)
    },
    onTouchMove: (e: React.TouchEvent<HTMLElement>) => {
      const p = start.current
      const t = e.touches[0]
      if (!p || !t) return
      const dx = t.clientX - p.x
      const dy = t.clientY - p.y
      if (mode.current === 'pending') {
        if (Math.hypot(dx, dy) <= MOVE_TOLERANCE_PX) return
        clearTimer()
        mode.current =
          swipe.current && dx < 0 && Math.abs(dx) > Math.abs(dy) * 1.5 ? 'swipe' : 'scroll'
      }
      if (mode.current !== 'swipe') return
      const el = e.currentTarget
      const pull = Math.max(-SWIPE_MAX_PX, Math.min(0, dx))
      el.style.transition = 'none'
      el.style.transform = `translateX(${pull}px)`
      const nowArmed = pull <= -SWIPE_TRIGGER_PX
      if (nowArmed !== armed.current) {
        armed.current = nowArmed
        if (nowArmed) haptic(ImpactStyle.Light)
      }
      if (el.parentElement) el.parentElement.dataset.swipe = nowArmed ? 'armed' : 'active'
    },
    onTouchEnd: (e: React.TouchEvent<HTMLElement>) => {
      clearTimer()
      if (mode.current === 'swipe') {
        resetSwipe(e.currentTarget)
        if (armed.current) swipe.current?.(target)
        fired.current = true
        suppressUntil = performance.now() + GHOST_CLICK_MS
      }
      mode.current = null
      start.current = null
      if (fired.current) e.preventDefault()
    },
    onTouchCancel: (e: React.TouchEvent<HTMLElement>) => {
      clearTimer()
      if (mode.current === 'swipe') resetSwipe(e.currentTarget)
      mode.current = null
      start.current = null
    },
  })
}
