import type { ReactNode } from 'react'

export function EmptyState({
  title,
  body,
  icon,
  primary,
  secondary,
  className = '',
}: {
  title: string
  body?: string
  icon?: ReactNode
  primary?: ReactNode
  secondary?: ReactNode
  className?: string
}) {
  return (
    <div className={`empty-state ${className}`} role="status">
      {icon && <div className="empty-state-icon" aria-hidden>{icon}</div>}
      <h3 className="empty-state-title">{title}</h3>
      {body && <p className="empty-state-body">{body}</p>}
      {(primary || secondary) && (
        <div className="empty-state-actions">
          {primary}
          {secondary}
        </div>
      )}
    </div>
  )
}
