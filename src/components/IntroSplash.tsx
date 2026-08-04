import { useEffect, useState } from 'react'
import { IconCirrusMark } from './Icons'

interface IntroSplashProps {
  /** When true, begin exit animation (after minimum brand time) */
  ready: boolean
  onDone: () => void
}

/**
 * Brand intro — longer, stable logo (no broken SVG paths).
 * Minimum ~1.6s on screen so the mark reads clearly on PWA cold start.
 */
export function IntroSplash({ ready, onDone }: IntroSplashProps) {
  const [phase, setPhase] = useState<'enter' | 'hold' | 'exit'>('enter')
  const [enteredAt] = useState(() => Date.now())

  useEffect(() => {
    const enter = window.setTimeout(() => setPhase('hold'), 720)
    return () => window.clearTimeout(enter)
  }, [])

  useEffect(() => {
    if (!ready || phase === 'exit') return
    // Stay visible at least 1.65s total even if boot is instant
    const elapsed = Date.now() - enteredAt
    const wait = Math.max(0, 1650 - elapsed)
    const t = window.setTimeout(() => setPhase('exit'), wait)
    return () => window.clearTimeout(t)
  }, [ready, phase, enteredAt])

  useEffect(() => {
    if (phase !== 'exit') return
    const t = window.setTimeout(onDone, 560)
    return () => window.clearTimeout(t)
  }, [phase, onDone])

  return (
    <div
      className={`intro-splash intro-splash--${phase}`}
      aria-hidden={phase === 'exit'}
      role="presentation"
    >
      <div className="intro-splash-glow" />
      <div className="intro-splash-mark" aria-hidden>
        <IconCirrusMark size={48} className="intro-splash-icon" />
      </div>
      <div className="intro-splash-wordmark">Cirrus</div>
      <div className="intro-splash-tag">Your music. Your cloud.</div>
      <div className="intro-splash-bar" aria-hidden>
        <span />
      </div>
    </div>
  )
}
