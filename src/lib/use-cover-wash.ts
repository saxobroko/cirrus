import { useEffect, useState } from 'react'
import { coverArtUrl } from '../api/subsonic'
import type { ServerConfig } from '../api/types'
import { useConfigStore } from '../stores/config'
import { cachedCoverSrc, ensureCoverCached } from './cover-cache'
import { extractCoverPalette, type CoverPalette } from './cover-theme'
import { isNativeShell } from './api-base'

async function loadCoverPalette(
  coverId: string,
  server: ServerConfig,
): Promise<CoverPalette | null> {
  let url = cachedCoverSrc(coverId, 200)
  if (!url && isNativeShell()) {
    url = await ensureCoverCached(server, coverId, 200)
  }
  if (!url && !isNativeShell()) {
    url = coverArtUrl(server, coverId, 200)
  }
  if (!url) return null
  return extractCoverPalette(url)
}

/** Mid-tone tint for album/playlist detail heroes. */
export function useCoverWash(coverId: string | null | undefined): string | null {
  const server = useConfigStore((s) => s.server)
  const [wash, setWash] = useState<{ id: string; color: string } | null>(null)

  useEffect(() => {
    if (!coverId || !server) return
    let cancelled = false
    void (async () => {
      const palette = await loadCoverPalette(coverId, server)
      if (!cancelled && palette) setWash({ id: coverId, color: palette.wash })
    })()
    return () => {
      cancelled = true
    }
  }, [coverId, server])

  return wash && wash.id === coverId ? wash.color : null
}

/** Dark cover-derived base for app chrome over the blurred home/NP wash. */
export function useCoverBg(coverId: string | null | undefined): string | null {
  const server = useConfigStore((s) => s.server)
  const [bg, setBg] = useState<{ id: string; color: string } | null>(null)

  useEffect(() => {
    if (!coverId || !server) return
    let cancelled = false
    void (async () => {
      const palette = await loadCoverPalette(coverId, server)
      if (!cancelled && palette) setBg({ id: coverId, color: palette.bg })
    })()
    return () => {
      cancelled = true
    }
  }, [coverId, server])

  return bg && bg.id === coverId ? bg.color : null
}
