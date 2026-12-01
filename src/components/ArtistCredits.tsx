import { useMemo, type MouseEvent } from 'react'
import type { ArtistRef, ServerConfig } from '../api/types'
import { resolveArtistCredits, type CreditPart } from '../lib/artist-credits'
import { goToArtist } from '../lib/media-actions'
import { matchArtist } from '../lib/listenbrainz-match'
import { useConfigStore } from '../stores/config'
import { useLibraryStore } from '../stores/library'
import { useToastStore } from '../stores/toast'

type Props = {
  display?: string | null
  artists?: ArtistRef[] | null
  primaryId?: string | null
  primaryName?: string | null
  className?: string
  linkClassName?: string
  /** Called after a successful navigation (e.g. close Now Playing). */
  onNavigated?: () => void
}

async function openCredit(
  server: ServerConfig,
  part: Extract<CreditPart, { kind: 'name' }>,
): Promise<boolean> {
  if (part.id) {
    goToArtist(server, part.id)
    return true
  }
  const hit = await matchArtist(server, part.text).catch(() => null)
  if (hit?.id) {
    goToArtist(server, hit.id)
    return true
  }
  await useLibraryStore.getState().search(server, part.text)
  useToastStore.getState().show(`Searching for ${part.text}`)
  return true
}

export function ArtistCredits({
  display,
  artists,
  primaryId,
  primaryName,
  className,
  linkClassName = 'linkish',
  onNavigated,
}: Props) {
  const server = useConfigStore((s) => s.server)
  const parts = useMemo(
    () =>
      resolveArtistCredits({
        display,
        artists,
        primaryId,
        primaryName,
      }),
    [display, artists, primaryId, primaryName],
  )

  if (!parts.length) return null

  const onClick = (e: MouseEvent, part: Extract<CreditPart, { kind: 'name' }>) => {
    e.preventDefault()
    e.stopPropagation()
    if (!server) return
    void openCredit(server, part).then((ok) => {
      if (ok) onNavigated?.()
    })
  }

  return (
    <span className={['artist-credits', className].filter(Boolean).join(' ')}>
      {parts.map((p, i) =>
        p.kind === 'sep' ? (
          <span key={`s-${i}`} className="artist-credits-sep">
            {p.text}
          </span>
        ) : (
          <button
            key={`n-${i}-${p.text}`}
            type="button"
            className={linkClassName}
            onClick={(e) => onClick(e, p)}
            aria-label={`View artist ${p.text}`}
          >
            {p.text}
          </button>
        ),
      )}
    </span>
  )
}
