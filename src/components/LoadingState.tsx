export function LoadingState({
  variant = 'inline',
  label = 'Loading…',
  rows = 4,
}: {
  variant?: 'inline' | 'rail' | 'grid' | 'list'
  label?: string
  rows?: number
}) {
  if (variant === 'inline') {
    return (
      <div className="loading-state loading-state--inline" role="status" aria-live="polite">
        <span className="loading-spinner" aria-hidden />
        <span>{label}</span>
      </div>
    )
  }

  if (variant === 'rail') {
    return (
      <div className="loading-state loading-state--rail" role="status" aria-label={label}>
        {Array.from({ length: Math.min(rows, 8) }, (_, i) => (
          <div key={i} className="skeleton-card" />
        ))}
      </div>
    )
  }

  if (variant === 'grid') {
    return (
      <div className="loading-state loading-state--grid" role="status" aria-label={label}>
        {Array.from({ length: Math.min(rows, 12) }, (_, i) => (
          <div key={i} className="skeleton-card skeleton-card--grid" />
        ))}
      </div>
    )
  }

  return (
    <div className="loading-state loading-state--list" role="status" aria-label={label}>
      {Array.from({ length: rows }, (_, i) => (
        <div key={i} className="skeleton-row" />
      ))}
    </div>
  )
}
