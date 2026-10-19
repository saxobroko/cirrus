import { useEffect, useState } from 'react'
import { coverArtUrl } from '../api/subsonic'
import { useConfigStore } from '../stores/config'
import { cachedCoverSrc, ensureCoverCached } from './cover-cache'
import { extractCoverPalette } from './cover-theme'
import { isNativeShell } from './api-base'

/** Matte mid-tone colour from a cover — the same wash Now Playing sits on. */
export function useCoverWash(coverId: string | null | undefined): string | null {
  const server = useConfigStore((s) => s.server)
  const [wash, setWash] = useState<{ id: string; color: string } | null>(null)

  useEffect(() => {
    if (!coverId || !server) return
    let cancelled = false
    void (async () => {
      let url = cachedCoverSrc(coverId, 200)
      if (!url && isNativeShell()) {
        url = await ensureCoverCached(server, coverId, 200)
      }
      if (!url && !isNativeShell()) {
        url = coverArtUrl(server, coverId, 200)
      }
      if (!url || cancelled) return
      const palette = await extractCoverPalette(url)
      if (!cancelled && palette) setWash({ id: coverId, color: palette.wash })
    })()
    return () => {
      cancelled = true
    }
  }, [coverId, server])

  return wash && wash.id === coverId ? wash.color : null
}
