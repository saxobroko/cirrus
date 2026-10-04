import type { Song } from '../api/types'

export type ReplayGainMode = 'off' | 'track' | 'album' | 'auto'

export interface ReplayGainSettings {
  mode: ReplayGainMode
  preampDb: number
  fallbackDb: number
}

export interface ReplayGainContext {
  queue: Song[]
  queueIndex: number
  shuffle: boolean
  queueSource: string | null
}

const MIN_DB = -24
const MAX_DB = 24

function finite(n: unknown): n is number {
  return typeof n === 'number' && Number.isFinite(n)
}

function playingAlbumInOrder(ctx: ReplayGainContext): boolean {
  if (ctx.shuffle) return false
  const cur = ctx.queue[ctx.queueIndex]
  if (!cur?.albumId) return false
  if (ctx.queueSource === 'album') return true
  const prev = ctx.queue[ctx.queueIndex - 1]
  const next = ctx.queue[ctx.queueIndex + 1]
  return prev?.albumId === cur.albumId || next?.albumId === cur.albumId
}

/** Linear gain multiplier for the song (may exceed 1 for quiet tracks). */
export function replayGainLinear(
  song: Song | null | undefined,
  settings: ReplayGainSettings,
  ctx: ReplayGainContext,
): number {
  if (!song || settings.mode === 'off') return 1
  const rg = song.replayGain
  const preferAlbum =
    settings.mode === 'album' || (settings.mode === 'auto' && playingAlbumInOrder(ctx))

  const albumGain = finite(rg?.albumGain) ? rg.albumGain : null
  const trackGain = finite(rg?.trackGain) ? rg.trackGain : null
  const albumPeak = finite(rg?.albumPeak) && rg.albumPeak > 0 ? rg.albumPeak : null
  const trackPeak = finite(rg?.trackPeak) && rg.trackPeak > 0 ? rg.trackPeak : null

  let gainDb: number | null
  let peak: number | null
  if (preferAlbum && albumGain != null) {
    gainDb = albumGain
    peak = albumPeak ?? trackPeak
  } else if (trackGain != null) {
    gainDb = trackGain
    peak = trackPeak ?? albumPeak
  } else {
    gainDb = albumGain
    peak = albumPeak ?? trackPeak
  }

  if (gainDb == null) {
    gainDb = finite(rg?.fallbackGain) ? rg.fallbackGain : settings.fallbackDb
    peak = null
  } else if (finite(rg?.baseGain)) {
    gainDb += rg.baseGain
  }

  const db = Math.max(MIN_DB, Math.min(MAX_DB, gainDb + settings.preampDb))
  const linear = Math.pow(10, db / 20)
  return peak ? Math.min(linear, 1 / peak) : linear
}
