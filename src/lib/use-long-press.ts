import { useEffect, useRef } from 'react'
import { Capacitor } from '@capacitor/core'
import { Haptics, ImpactStyle } from '@capacitor/haptics'

const HOLD_MS = 450
const MOVE_TOLERANCE_PX = 10
const SWIPE_TRIGGER_PX = 72
const SWIPE_MAX_PX = 112

function haptic(style: ImpactStyle) {
  if (Capacitor.isNativePlatform()) void Haptics.impact({ style }).catch(() => {})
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
    el.style.transition = 'transform 0.22s cubic-bezier(0.2, 0.8, 0.2, 1)'
    el.style.transform = ''
    const wrap = el.parentElement
    window.setTimeout(() => {
      el.style.transition = ''
      if (wrap) delete wrap.dataset.swipe
    }, 220)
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
      }
      mode.current = null
      start.current = null
      // Swallow the synthetic mousedown/click so the row doesn't play and the sheet doesn't close.
      if (fired.current) e.preventDefault()
    },
    onTouchCancel: (e: React.TouchEvent<HTMLElement>) => {
      clearTimer()
      if (mode.current === 'swipe') resetSwipe(e.currentTarget)
      mode.current = null
      start.current = null
    },
    onClickCapture: (e: React.MouseEvent) => {
      if (!fired.current) return
      fired.current = false
      e.preventDefault()
      e.stopPropagation()
    },
  })
}
