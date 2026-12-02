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

function useCoverPaletteState(coverId: string | null | undefined) {
  const server = useConfigStore((s) => s.server)
  const [palette, setPalette] = useState<{ id: string; value: CoverPalette } | null>(
    null,
  )

  useEffect(() => {
    if (!coverId || !server) return
    let cancelled = false
    void (async () => {
      const next = await loadCoverPalette(coverId, server)
      if (!cancelled && next) setPalette({ id: coverId, value: next })
    })()
    return () => {
      cancelled = true
    }
  }, [coverId, server])

  return palette && palette.id === coverId ? palette.value : null
}

/** Mid-tone tint for album/playlist detail heroes. */
export function useCoverWash(coverId: string | null | undefined): string | null {
  return useCoverPaletteState(coverId)?.wash ?? null
}

/** Full cover palette (wash + accent) for backdrop tinting. */
export function useCoverPalette(
  coverId: string | null | undefined,
): CoverPalette | null {
  return useCoverPaletteState(coverId)
}

/** Dark cover-derived base for app chrome over the blurred home/NP wash. */
export function useCoverBg(coverId: string | null | undefined): string | null {
  return useCoverPaletteState(coverId)?.bg ?? null
}
