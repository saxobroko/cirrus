// In-app view history, layered on window.history so the browser/hardware
// back button and the in-app Back button share one stack.

let currentIdx = 0
let lastDirection: 'forward' | 'back' | null = null
/** Edge-swipe already animated the pane; skip the vertical page-rise. */
let skipPageAnim = false
let settleTimer = 0

export function historyIndex(): number {
  return currentIdx
}

export function resetHistoryIndex(): void {
  currentIdx = 0
  lastDirection = null
  skipPageAnim = false
}

export function setHistoryIndex(idx: number): void {
  lastDirection = idx < currentIdx ? 'back' : 'forward'
  currentIdx = idx
}

/** Direction of the most recent navigation; read once by the page transition. */
export function takeNavDirection(): 'forward' | 'back' | null {
  const d = lastDirection
  lastDirection = null
  return d
}

/** Call before history.back() when the edge-swipe already moved the pane. */
export function markSwipeBackNav(): void {
  skipPageAnim = true
  // Home remounts under the sliding ghost — suppress cover/card entrance flicker
  if (typeof document === 'undefined') return
  const root = document.documentElement
  root.classList.add('swipe-back-settle')
  window.clearTimeout(settleTimer)
  settleTimer = window.setTimeout(() => {
    root.classList.remove('swipe-back-settle')
  }, 700)
}

export function takeSkipPageAnim(): boolean {
  const v = skipPageAnim
  skipPageAnim = false
  return v
}

export function canGoBack(): boolean {
  return currentIdx > 0
}
