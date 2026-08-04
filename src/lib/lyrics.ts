/**
 * Background lyrics lookup — never blocks the audio main path.
 *
 * Strategy:
 * 1. Server structured lyrics (OpenSubsonic)
 * 2. Server plain lyrics
 * 3. External LRCLIB via enrichment store
 *
 * Bounded by maxAttempts (default 3 — one per source) and overall timeout (~10s).
 * Empty server stubs (e.g. Cirrus local library) still count as attempts, so
 * maxAttempts must be >= number of sources or external lookup never runs.
 * Failures are cached so we don't thrash the network on every open.
 */

import type { Song, ServerConfig } from '../api/types'
import { getLyrics, getLyricsBySongId } from '../api/subsonic'
import { resolveSearchIdentity } from './metadata'
import type { EnrichedLyrics } from '../api/enrichment'

export interface LyricLine {
  start?: number
  text: string
}

export interface LyricsResult {
  lines: LyricLine[]
  synced: boolean
  source: string | null
  matchHint: string | null
  /** true when we exhausted attempts/timeout without lyrics */
  unavailable: boolean
}

export const LYRICS_UNAVAILABLE_MSG =
  'Unable to find lyrics for this track.'

const DEFAULT_MAX_ATTEMPTS = 3
const DEFAULT_TIMEOUT_MS = 10_000

/** In-flight lookups so concurrent callers share one promise */
const inflight = new Map<string, Promise<LyricsResult>>()
/** Session cache for completed lookups (including failures) */
const sessionCache = new Map<string, LyricsResult>()

function emptyResult(unavailable = false): LyricsResult {
  return {
    lines: [],
    synced: false,
    source: null,
    matchHint: null,
    unavailable,
  }
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T | 'timeout'> {
  return new Promise((resolve) => {
    const t = window.setTimeout(() => resolve('timeout'), ms)
    p.then(
      (v) => {
        clearTimeout(t)
        resolve(v)
      },
      () => {
        clearTimeout(t)
        resolve('timeout')
      },
    )
  })
}

/** Yield so audio decode / rAF can run between network hops */
function yieldToMain(): Promise<void> {
  return new Promise((resolve) => {
    if (typeof requestIdleCallback === 'function') {
      requestIdleCallback(() => resolve(), { timeout: 120 })
    } else {
      setTimeout(resolve, 0)
    }
  })
}

async function tryServerStructured(
  server: ServerConfig,
  song: Song,
): Promise<LyricsResult | null> {
  try {
    const structured = await getLyricsBySongId(server, song.id)
    if (!structured.length) return null
    const best =
      structured.find((s) => s.synced && s.line?.length) ||
      structured.find((s) => s.line?.length) ||
      structured[0]
    const lines: LyricLine[] = (best.line ?? []).map((l) => ({
      start: l.start != null ? l.start / 1000 : undefined,
      text: l.value,
    }))
    if (!lines.length) return null
    return {
      lines,
      synced: Boolean(best.synced && lines.some((l) => l.start != null)),
      source: 'Your server',
      matchHint: null,
      unavailable: false,
    }
  } catch {
    return null
  }
}

async function tryServerPlain(
  server: ServerConfig,
  song: Song,
): Promise<LyricsResult | null> {
  try {
    const identity = resolveSearchIdentity(song)
    const plain = await getLyrics(
      server,
      identity.artist || song.artist || '',
      identity.title || song.title || '',
    )
    const text = plain?.value?.trim()
    if (!text) return null
    return {
      lines: text.split(/\r?\n/).map((t) => ({ text: t || ' ' })),
      synced: false,
      source: 'Your server',
      matchHint: null,
      unavailable: false,
    }
  } catch {
    return null
  }
}

export interface FetchLyricsOptions {
  server: ServerConfig | null
  song: Song
  /** External enrichment callback (LRCLIB etc.) */
  fetchExternal?: (song: Song) => Promise<EnrichedLyrics | null>
  maxAttempts?: number
  timeoutMs?: number
  /** Skip session cache (force re-lookup) */
  force?: boolean
  signal?: AbortSignal
}

/**
 * Look up lyrics in the background. Safe to call while audio is playing —
 * yields between attempts and caps total work.
 */
export async function fetchLyricsBackground(
  opts: FetchLyricsOptions,
): Promise<LyricsResult> {
  const {
    server,
    song,
    fetchExternal,
    maxAttempts = DEFAULT_MAX_ATTEMPTS,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    force = false,
    signal,
  } = opts

  if (!force) {
    const cached = sessionCache.get(song.id)
    if (cached) return cached
    const pending = inflight.get(song.id)
    if (pending) return pending
  }

  const work = (async (): Promise<LyricsResult> => {
    const deadline = Date.now() + timeoutMs
    let attempts = 0

    const remaining = () => Math.max(0, deadline - Date.now())
    const aborted = () => signal?.aborted === true

    // Attempt pipeline: each discrete source counts toward maxAttempts
    const steps: Array<() => Promise<LyricsResult | null>> = []

    if (server) {
      steps.push(() => tryServerStructured(server, song))
      steps.push(() => tryServerPlain(server, song))
    }
    if (fetchExternal) {
      steps.push(async () => {
        const external = await fetchExternal(song)
        if (!external?.lines?.length) return null
        return {
          lines: external.lines,
          synced: external.synced,
          source:
            external.source === 'lrclib'
              ? 'LRCLIB (online)'
              : external.source,
          matchHint:
            external.matchedArtist || external.matchedTitle
              ? `Matched “${external.matchedTitle ?? ''}” — ${external.matchedArtist ?? ''}`
              : null,
          unavailable: false,
        }
      })
    }

    for (const step of steps) {
      if (aborted()) return emptyResult(true)
      if (attempts >= maxAttempts) break
      if (remaining() <= 0) break

      attempts += 1
      await yieldToMain()
      if (aborted()) return emptyResult(true)

      const result = await withTimeout(step(), remaining())
      if (result === 'timeout') {
        return emptyResult(true)
      }
      if (result && result.lines.length) {
        sessionCache.set(song.id, result)
        return result
      }
    }

    const failed = emptyResult(true)
    sessionCache.set(song.id, failed)
    return failed
  })()

  inflight.set(song.id, work)
  try {
    return await work
  } finally {
    inflight.delete(song.id)
  }
}

/** Prefetch without awaiting — call when a track starts so UI has cache ready */
export function prefetchLyrics(opts: FetchLyricsOptions): void {
  // Short defer so the stream request wins the first network slot
  const start = () => {
    void fetchLyricsBackground(opts).catch(() => {})
  }
  if (typeof requestIdleCallback === 'function') {
    requestIdleCallback(start, { timeout: 1200 })
  } else {
    setTimeout(start, 400)
  }
}

export function getCachedLyrics(songId: string): LyricsResult | undefined {
  return sessionCache.get(songId)
}

export function clearLyricsSessionCache(): void {
  sessionCache.clear()
  inflight.clear()
}
