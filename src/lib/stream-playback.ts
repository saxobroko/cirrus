/**
 * Resolve what the player is actually requesting from Subsonic/Navidrome,
 * and a human label for the Now Playing quality badge.
 */

import { Capacitor } from '@capacitor/core'
import type { Song } from '../api/types'
import { streamMaxBitRate, type StreamQuality } from '../stores/prefs'

export type StreamPlaybackOpts = {
  maxBitRate?: number
  format: 'raw' | 'mp3' | 'aac'
}

type SongFormat = Pick<Song, 'bitRate' | 'suffix' | 'contentType'>

/** Same rules PlayerBar uses when building stream.view URLs. */
export function resolveStreamOpts(quality: StreamQuality): StreamPlaybackOpts {
  const maxBitRate = streamMaxBitRate(quality)
  // iOS <audio> is unreliable with FLAC/Opus — always ask for MP3 there
  try {
    if (Capacitor.getPlatform() === 'ios' && !maxBitRate) {
      return { maxBitRate: 320, format: 'mp3' }
    }
  } catch {
    /* web / no Capacitor */
  }
  return {
    maxBitRate,
    format: maxBitRate ? 'mp3' : 'raw',
  }
}

function formatToken(song: SongFormat): string {
  return `${song.suffix || ''} ${song.contentType || ''}`.toLowerCase()
}

function isMp3(song: SongFormat): boolean {
  const t = formatToken(song)
  return t.includes('mp3') || t.includes('mpeg')
}

function isLossless(song: SongFormat): boolean {
  const t = formatToken(song)
  return (
    t.includes('flac') ||
    t.includes('alac') ||
    t.includes('aiff') ||
    t.includes('wav') ||
    t.includes('dsd') ||
    t.includes('ape')
  )
}

/** Library / source-file badge (not necessarily what audio is decoding). */
export function sourceFormatLabel(song: SongFormat): string {
  const br = song.bitRate
  const suf = (song.suffix || song.contentType || '').toLowerCase()
  if (suf.includes('flac') || song.contentType?.includes('flac')) {
    return br ? `${br} kbps · FLAC` : 'FLAC'
  }
  if (
    suf.includes('alac') ||
    suf.includes('aiff') ||
    suf.includes('wav') ||
    suf.includes('dsd')
  ) {
    return br
      ? `${br} kbps · ${(song.suffix || 'Lossless').toUpperCase()}`
      : (song.suffix || 'Lossless').toUpperCase()
  }
  if (br) return `${br} kbps · ${(song.suffix || 'MP3').toUpperCase()}`
  return song.suffix?.toUpperCase() || 'Stream'
}

export type PlaybackQuality = {
  /** What the stream request is delivering / aiming for */
  label: string
  /** True when the server is asked to convert away from the source file */
  transcoded: boolean
  /** Original library file label */
  sourceLabel: string
}

/**
 * Badge for "what you're hearing" based on stream prefs + platform,
 * not just the tagged source file.
 */
export function playbackQuality(
  song: SongFormat,
  quality: StreamQuality,
): PlaybackQuality {
  const sourceLabel = sourceFormatLabel(song)
  const opts = resolveStreamOpts(quality)

  if (opts.format === 'raw' || opts.maxBitRate == null || opts.maxBitRate <= 0) {
    return { label: sourceLabel, transcoded: false, sourceLabel }
  }

  const cap = opts.maxBitRate
  const playingLabel = `${cap} kbps · MP3`
  const tooHigh = song.bitRate != null && song.bitRate > cap
  // Pass-through: already MP3 at/under the cap — server usually won't re-encode
  const passThrough = isMp3(song) && !tooHigh && !isLossless(song)

  if (passThrough) {
    return { label: sourceLabel, transcoded: false, sourceLabel }
  }

  return {
    label: playingLabel,
    transcoded: true,
    sourceLabel,
  }
}
