import { memo } from 'react'

/**
 * Compact parental-advisory mark. Renders a single “E” so song rows stay
 * tight; title/aria carry the full meaning. Styled as frosted glass in CSS.
 */
export const ExplicitBadge = memo(function ExplicitBadge({
  className = '',
  title = 'Explicit',
}: {
  className?: string
  title?: string
}) {
  return (
    <span
      className={className ? `explicit-badge ${className}` : 'explicit-badge'}
      title={title}
      aria-label={title}
    >
      E
    </span>
  )
})
