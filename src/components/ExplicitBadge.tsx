/** Small red EXPLICIT tag for titles / rows */
export function ExplicitBadge({
  className = '',
  title = 'Explicit content',
}: {
  className?: string
  title?: string
}) {
  return (
    <span className={`explicit-badge ${className}`.trim()} title={title}>
      EXPLICIT
    </span>
  )
}
