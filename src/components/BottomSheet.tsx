import { useEffect, useRef, useState, type ReactNode } from 'react'
import { IconX } from './Icons'

/**
 * Mobile bottom sheet — half or full snap, drag-down handle to dismiss.
 * Keeps mounted briefly on close so the exit animation can finish.
 */
export function BottomSheet({
  open,
  onClose,
  title,
  children,
  expanded = false,
  onToggleExpand,
  fit = false,
  header,
}: {
  open: boolean
  onClose: () => void
  title?: string
  children: ReactNode
  /** full-height snap */
  expanded?: boolean
  onToggleExpand?: () => void
  /** Size to content (action sheets) instead of half/full snap */
  fit?: boolean
  /** Replaces the default title row */
  header?: ReactNode
}) {
  const startY = useRef<number | null>(null)
  const sheetRef = useRef<HTMLDivElement>(null)
  const [rendered, setRendered] = useState(open)
  const [closing, setClosing] = useState(false)

  useEffect(() => {
    if (open) {
      setRendered(true)
      setClosing(false)
      return
    }
    if (!rendered) return
    setClosing(true)
    const t = window.setTimeout(() => {
      setRendered(false)
      setClosing(false)
    }, 380)
    return () => window.clearTimeout(t)
  }, [open, rendered])

  useEffect(() => {
    if (!rendered) return
    const prev = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    return () => {
      document.body.style.overflow = prev
    }
  }, [rendered])

  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open, onClose])

  if (!rendered) return null

  return (
    <div
      className={`bottom-sheet-root ${closing ? 'bottom-sheet-root--closing' : 'bottom-sheet-root--open'}`}
      role="presentation"
    >
      <button
        type="button"
        className="bottom-sheet-backdrop"
        aria-label="Dismiss"
        onClick={onClose}
      />
      <div
        ref={sheetRef}
        className={`bottom-sheet ${
          fit ? 'bottom-sheet--fit' : expanded ? 'bottom-sheet--full' : 'bottom-sheet--half'
        }`}
        role="dialog"
        aria-modal="true"
        aria-label={title || 'Sheet'}
        onTouchStart={(e) => {
          startY.current = e.touches[0]?.clientY ?? null
        }}
        onTouchEnd={(e) => {
          const start = startY.current
          startY.current = null
          if (start == null || closing) return
          const end = e.changedTouches[0]?.clientY ?? start
          const dy = end - start
          // Pull down on handle area to close
          if (dy > 80) onClose()
          else if (dy < -60 && onToggleExpand && !expanded) onToggleExpand()
        }}
      >
        <div className="bottom-sheet-grab">
          <button
            type="button"
            className="bottom-sheet-handle"
            aria-label={expanded ? 'Collapse sheet' : 'Expand sheet'}
            onClick={() => onToggleExpand?.()}
          />
        </div>
        {header ?? (
          <div className="bottom-sheet-head">
            <h3 className="bottom-sheet-title">{title}</h3>
            <button
              type="button"
              className="icon-btn touch-44"
              onClick={onClose}
              aria-label="Close"
            >
              <IconX size={20} />
            </button>
          </div>
        )}
        <div className="bottom-sheet-body">{children}</div>
      </div>
    </div>
  )
}
