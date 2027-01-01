import { useEffect, useRef, type RefObject } from 'react'
import { Capacitor } from '@capacitor/core'
import { Haptics, ImpactStyle } from '@capacitor/haptics'
import { useActionSheetStore } from '../stores/actionSheet'
import { usePlayerStore } from '../stores/player'
import { markSwipeBackNav } from './nav-history'

const EDGE_PX = 28
const LOCK_PX = 10
/** Fraction of screen width to commit (iOS-ish). */
const COMMIT_FRAC = 0.28
const COMMIT_VELOCITY = 700
/** Follow the finger almost edge-to-edge; light rubber only past this. */
const TRACK_FRAC = 0.92
const CANCEL_MS = 280

let cachedSafeLeft: number | null = null

/** Resolve `env(safe-area-inset-left)` to px (custom props keep env() unresolved). */
function safeLeftPx(): number {
  if (cachedSafeLeft != null) return cachedSafeLeft
  if (typeof document === 'undefined') return 0
  const el = document.createElement('div')
  el.style.cssText =
    'position:fixed;left:0;top:0;padding-left:env(safe-area-inset-left,0px);visibility:hidden;pointer-events:none'
  document.documentElement.appendChild(el)
  cachedSafeLeft = Number.parseFloat(getComputedStyle(el).paddingLeft) || 0
  el.remove()
  return cachedSafeLeft
}

function hapticLight() {
  if (Capacitor.isNativePlatform()) void Haptics.impact({ style: ImpactStyle.Light }).catch(() => {})
}

function screenW(): number {
  return window.innerWidth || 390
}

function commitPx(): number {
  return screenW() * COMMIT_FRAC
}

/** 1:1 with the finger across most of the screen; soft rubber near the right edge. */
function resistedX(x: number): number {
  const w = screenW()
  const track = w * TRACK_FRAC
  if (x <= 0) return 0
  if (x <= track) return x
  const overflow = x - track
  return track + overflow * 0.2
}

function setSwipeDragging(on: boolean) {
  if (typeof document === 'undefined') return
  document.documentElement.classList.toggle('swipe-back-dragging', on)
}

/** Drop swipe styles before the browser paints the previous view (useLayoutEffect). */
export function clearSwipeBackStyles(root: HTMLElement | null) {
  setSwipeDragging(false)
  if (!root) return
  root.style.transition = 'none'
  root.style.transform = ''
  root.style.removeProperty('--swipe-back')
  root.classList.remove('swipe-back-active')
  delete root.dataset.swipeBack
  void root.offsetWidth
  root.style.transition = ''
}

/**
 * Freeze the outgoing page as a fixed ghost, then let the real pane navigate
 * underneath. Animating the ghost off reveals the previous view — no black gap.
 */
function commitWithGhost(root: HTMLElement, held: number, velocity: number, onBack: () => void) {
  const rect = root.getBoundingClientRect()
  const ghost = root.cloneNode(true) as HTMLElement
  ghost.classList.add('swipe-back-ghost')
  ghost.setAttribute('aria-hidden', 'true')

  // Preserve scroll so the snapshot matches what you were looking at
  const srcScroll = root.querySelector('.main-view') as HTMLElement | null
  const dstScroll = ghost.querySelector('.main-view') as HTMLElement | null
  if (srcScroll && dstScroll) {
    dstScroll.scrollTop = srcScroll.scrollTop
    dstScroll.style.overflow = 'hidden'
  }

  const target = Math.round(window.innerWidth + 24)
  // Prefer a longer settle over a snappy flick — reads smoother on ProMotion
  const speed = Math.max(velocity > COMMIT_VELOCITY ? velocity * 0.85 : 780, 620)
  const ms = Math.min(480, Math.max(360, ((target - held) / speed) * 1000))
  const wash = getComputedStyle(document.documentElement)
    .getPropertyValue('--app-wash')
    .trim()

  ghost.style.cssText = [
    'position:fixed',
    `left:${rect.left}px`,
    `top:${rect.top}px`,
    `width:${rect.width}px`,
    `height:${rect.height}px`,
    `transform:translate3d(${held}px,0,0)`,
    'z-index:240',
    'pointer-events:none',
    'margin:0',
    'transition:none',
    'will-change:transform',
    'backface-visibility:hidden',
    '-webkit-backface-visibility:hidden',
    'contain:strict',
    'isolation:isolate',
    'box-shadow:-14px 0 48px rgba(0,0,0,0.4)',
    'border-radius:0',
    'overflow:hidden',
    `background:${wash || 'var(--bg,#05070d)'}`,
  ].join(';')

  document.body.appendChild(ghost)

  // Reset the live pane under the ghost (still covered). Drop dragging first
  // so the previous page can restore header frost as soon as it paints.
  setSwipeDragging(false)
  clearSwipeBackStyles(root)

  // Flush layout, then start the slide on the compositor before React navigates.
  // A double-rAF here used to hitch; one forced reflow + sync transition is smoother.
  void ghost.offsetWidth
  ghost.style.transition = `transform ${ms}ms cubic-bezier(0.2, 0.8, 0.2, 1)`
  ghost.style.transform = `translate3d(${target}px,0,0)`

  // Defer the SPA swap until the transition is committed so main-thread work
  // doesn't stutter the first frames of the slide.
  queueMicrotask(() => {
    markSwipeBackNav()
    onBack()
  })

  window.setTimeout(() => {
    ghost.style.willChange = 'auto'
    ghost.remove()
  }, ms + 60)
}

function overlaysBlock(): boolean {
  if (usePlayerStore.getState().nowPlayingOpen) return true
  if (useActionSheetStore.getState().target) return true
  if (document.documentElement.classList.contains('overlay-open')) return true
  if (document.querySelector('.bottom-sheet-root--open, .palette-backdrop')) return true
  return false
}

/**
 * iOS-style edge swipe from the left to go back. Attaches to `ref` (usually `.main-pane`).
 * Only starts inside the left safe-edge strip so horizontal rails keep scrolling.
 */
export function useSwipeBack(
  ref: RefObject<HTMLElement | null>,
  onBack: () => void,
  enabled: boolean,
) {
  const onBackRef = useRef(onBack)
  onBackRef.current = onBack
  const enabledRef = useRef(enabled)
  enabledRef.current = enabled

  useEffect(() => {
    const root = ref.current
    if (!root) return

    if (!window.matchMedia('(hover: none)').matches) return

    const onOrient = () => {
      cachedSafeLeft = null
    }
    window.addEventListener('orientationchange', onOrient)

    type Drag = {
      startX: number
      startY: number
      x: number
      active: boolean
      pulling: boolean
      lastX: number
      lastT: number
      velocity: number
      progress: number
    }
    let drag: Drag | null = null
    let committing = false

    const clearTransform = () => {
      setSwipeDragging(false)
      root.style.transition = ''
      root.style.transform = ''
      root.style.removeProperty('--swipe-back')
      root.classList.remove('swipe-back-active')
      delete root.dataset.swipeBack
    }

    const paint = (x: number) => {
      const resisted = resistedX(x)
      root.style.transform = `translate3d(${resisted}px, 0, 0)`
      // Progress for shadow/scrim — full by ~half the screen, not the old 88px cap
      const next = Math.min(1, resisted / Math.max(commitPx(), screenW() * 0.45))
      if (Math.abs(next - (drag?.progress ?? 0)) >= 0.03 || next === 0 || next === 1) {
        if (drag) drag.progress = next
        root.style.setProperty('--swipe-back', String(next))
      }
    }

    const onStart = (e: TouchEvent) => {
      if (!enabledRef.current || drag || committing) return
      if (e.touches.length !== 1) return
      if (overlaysBlock()) return
      const t = e.touches[0]
      if (!t) return

      if (t.clientX > EDGE_PX + safeLeftPx()) return

      const el = e.target as HTMLElement | null
      if (el?.closest?.('input, textarea, select, [contenteditable="true"]')) return

      drag = {
        startX: t.clientX,
        startY: t.clientY,
        x: 0,
        active: true,
        pulling: false,
        lastX: t.clientX,
        lastT: performance.now(),
        velocity: 0,
        progress: 0,
      }
    }

    const onMove = (e: TouchEvent) => {
      const d = drag
      if (!d?.active) return
      const t = e.touches[0]
      if (!t) return

      const dx = t.clientX - d.startX
      const dy = t.clientY - d.startY
      const now = performance.now()
      const dt = Math.max(1, now - d.lastT)
      d.velocity = ((t.clientX - d.lastX) / dt) * 1000
      d.lastX = t.clientX
      d.lastT = now

      if (!d.pulling) {
        if (Math.abs(dx) < LOCK_PX && Math.abs(dy) < LOCK_PX) return
        if (Math.abs(dy) > Math.abs(dx) * 0.85) {
          d.active = false
          drag = null
          return
        }
        if (dx < 0) {
          d.active = false
          drag = null
          return
        }
        d.pulling = true
        root.classList.add('swipe-back-active')
        root.dataset.swipeBack = 'active'
        root.style.transition = 'none'
        setSwipeDragging(true)
      }

      d.x = dx
      paint(dx)
      e.preventDefault()
    }

    const onEnd = () => {
      const d = drag
      drag = null
      if (!d?.pulling || committing) return

      const fling = d.velocity > COMMIT_VELOCITY
      const far = d.x >= commitPx()
      const shouldGo = fling || far

      if (shouldGo) {
        hapticLight()
        committing = true
        const held = resistedX(d.x)
        try {
          commitWithGhost(root, held, d.velocity, () => onBackRef.current())
        } finally {
          // Allow a new gesture after the ghost has likely finished
          window.setTimeout(() => {
            committing = false
          }, 520)
        }
        return
      }

      root.style.transition = `transform ${CANCEL_MS}ms cubic-bezier(0.32, 0.72, 0, 1)`
      root.style.transform = 'translate3d(0, 0, 0)'
      root.style.setProperty('--swipe-back', '0')
      window.setTimeout(clearTransform, CANCEL_MS)
    }

    root.addEventListener('touchstart', onStart, { passive: true, capture: true })
    root.addEventListener('touchmove', onMove, { passive: false, capture: true })
    root.addEventListener('touchend', onEnd, { capture: true })
    root.addEventListener('touchcancel', onEnd, { capture: true })
    return () => {
      clearTransform()
      setSwipeDragging(false)
      document.querySelectorAll('.swipe-back-ghost').forEach((n) => n.remove())
      window.removeEventListener('orientationchange', onOrient)
      root.removeEventListener('touchstart', onStart, true)
      root.removeEventListener('touchmove', onMove, true)
      root.removeEventListener('touchend', onEnd, true)
      root.removeEventListener('touchcancel', onEnd, true)
    }
  }, [ref])
}
