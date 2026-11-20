/**
 * Background lyrics lookup — never blocks the audio main path.
 *
 * Strategy: walk the user's ordered provider list (prefs.lyricsProviders).
 * Default order:
 * 1. Server structured lyrics (OpenSubsonic)
 * 2. Self-hosted LRCLIB via enrichment store (when configured)
 * 3. Public LRCLIB via enrichment store
 * 4. Server plain lyrics
 *
 * With lyricsPreferSynced, the first synced result wins and plain results are
 * held as fallback; otherwise the first provider with any lyrics wins.
 * Bounded by maxAttempts (default: one per enabled provider) and overall
 * timeout (~15s). Each provider also has a per-step cap so a hung "server"
 * call cannot burn the whole budget — we move on to LRCLIB / plain. Empty
 * server stubs (e.g. Cirrus local library) still count as attempts. Confirmed
 * misses are cached so we don't thrash the network on every open; a provider
 * that errored or timed out is retried on the next look.
 */

import type { Song, ServerConfig } from '../api/types'
import { getLyrics, getLyricsBySongId } from '../api/subsonic'
import { getToken, requestLyricsGeneration } from '../api/account'
import { resolveSearchIdentity } from './metadata'
import {
  hasSelfHostedLrclib,
  type EnrichedLyrics,
  type LrclibSource,
} from '../api/enrichment'
import {
  normalizeLyricsProviders,
  usePrefsStore,
  type LyricsProviderConfig,
} from '../stores/prefs'
import { attachWordTimings, type LyricWord } from './lyric-words'
import { cleanLyricLines } from './lyrics-junk'
import { logPlayback } from './playback-log'

export interface LyricLine {
  start?: number
  text: string
  /** Secondary text shown under the primary line (translation / romanization) */
  translation?: string
  /** Karaoke word timings (Enhanced LRC or estimated from line gaps) */
  words?: LyricWord[]
}

export interface LyricsResult {
  lines: LyricLine[]
  synced: boolean
  source: string | null
  matchHint: string | null
  /** true when we exhausted attempts/timeout without lyrics */
  unavailable: boolean
  /** Ran out of time before every provider answered — not cached, worth retrying */
  timedOut?: boolean
}

type StructuredEntry = {
  lang?: string
  kind?: string
  synced?: boolean
  line?: { start?: number; value: string }[]
}

/** Split inline dual-language forms: "원문||translation" */
function splitInlineTranslation(
  text: string,
): { text: string; translation: string } | null {
  if (!text.includes('||')) return null
  const idx = text.indexOf('||')
  const primary = text.slice(0, idx).trim()
  const secondary = text.slice(idx + 2).trim()
  if (!primary || !secondary) return null
  return { text: primary, translation: secondary }
}

/**
 * Fold bilingual LRC pairs into text + translation:
 * consecutive lines with the same (or nearly same) timestamp, or "a||b" inline.
 */
export function mergePairedTranslations(lines: LyricLine[]): LyricLine[] {
  if (!lines.length) return lines
  const out: LyricLine[] = []
  for (let i = 0; i < lines.length; i++) {
    const cur = lines[i]
    const inline = !cur.translation ? splitInlineTranslation(cur.text) : null
    const base: LyricLine = inline
      ? { ...cur, text: inline.text, translation: inline.translation }
      : cur

    const next = lines[i + 1]
    if (
      next &&
      !base.translation &&
      !next.translation &&
      !splitInlineTranslation(next.text) &&
      base.start != null &&
      next.start != null &&
      Math.abs(base.start - next.start) <= 0.08 &&
      base.text.trim() &&
      next.text.trim() &&
      base.text.trim() !== next.text.trim()
    ) {
      out.push({ ...base, translation: next.text })
      i += 1
      continue
    }
    out.push(base)
  }
  return out
}

/** Attach a secondary lyric track as per-line translations. */
export function attachTranslationTrack(
  primary: LyricLine[],
  secondary: LyricLine[],
): LyricLine[] {
  if (!primary.length || !secondary.length) return primary

  if (primary.length === secondary.length) {
    return primary.map((line, i) => {
      if (line.translation) return line
      const t = secondary[i]?.text?.trim()
      return t && t !== line.text.trim() ? { ...line, translation: t } : line
    })
  }

  const timedSec = secondary.filter(
    (l): l is LyricLine & { start: number } =>
      typeof l.start === 'number' && Number.isFinite(l.start),
  )
  if (timedSec.length && primary.some((l) => l.start != null)) {
    return primary.map((line) => {
      if (line.translation || line.start == null) return line
      let best: (LyricLine & { start: number }) | null = null
      let bestDist = Infinity
      for (const s of timedSec) {
        const d = Math.abs(s.start - line.start!)
        if (d < bestDist) {
          bestDist = d
          best = s
        }
      }
      if (!best || bestDist > 0.75) return line
      const t = best.text.trim()
      return t && t !== line.text.trim() ? { ...line, translation: t } : line
    })
  }

  const n = Math.min(primary.length, secondary.length)
  return primary.map((line, i) => {
    if (i >= n || line.translation) return line
    const t = secondary[i]?.text?.trim()
    return t && t !== line.text.trim() ? { ...line, translation: t } : line
  })
}

function scoreStructuredEntry(entry: StructuredEntry): number {
  const lines = entry.line ?? []
  if (!lines.length) return -1
  let score = lines.length
  if (entry.synced && lines.some((l) => l.start != null)) score += 1000
  else if (lines.some((l) => l.start != null)) score += 500
  const kind = (entry.kind || 'main').toLowerCase()
  if (kind === 'main' || !entry.kind) score += 50
  if (kind === 'translation' || kind === 'pronunciation') score -= 200
  return score
}

function pickPrimaryEntry(entries: StructuredEntry[]): StructuredEntry | null {
  const withLines = entries.filter((s) => s.line?.length)
  if (!withLines.length) return null
  let best = withLines[0]
  let bestScore = scoreStructuredEntry(best)
  for (let i = 1; i < withLines.length; i++) {
    const s = scoreStructuredEntry(withLines[i])
    if (s > bestScore) {
      best = withLines[i]
      bestScore = s
    }
  }
  return best
}

function pickTranslationEntry(
  entries: StructuredEntry[],
  primary: StructuredEntry,
): StructuredEntry | null {
  const others = entries.filter((s) => s !== primary && s.line?.length)
  if (!others.length) return null

  const byKind = (kind: string) =>
    others.find((s) => (s.kind || '').toLowerCase() === kind)

  const translation = byKind('translation')
  if (translation) return translation

  const pronunciation = byKind('pronunciation')
  if (pronunciation) return pronunciation

  const primaryLang = (primary.lang || '').toLowerCase()
  const otherLang = others.find((s) => {
    const lang = (s.lang || '').toLowerCase()
    if (!lang || lang === 'xxx' || lang === 'und') return false
    if (!primaryLang || primaryLang === 'xxx' || primaryLang === 'und') {
      return true
    }
    return lang !== primaryLang
  })
  return otherLang ?? null
}

function mapStructuredLines(entry: StructuredEntry): LyricLine[] {
  return (entry.line ?? []).map((l) => ({
    start: l.start != null ? Number(l.start) : undefined,
    text: l.value,
  }))
}

export const LYRICS_UNAVAILABLE_MSG =
  'Unable to find lyrics for this track.'

const DEFAULT_TIMEOUT_MS = 15_000
/** Cap any single provider so a slow server still leaves time for LRCLIB. */
const PER_PROVIDER_TIMEOUT_MS = 5_000

/** In-flight lookups so concurrent callers share one promise */
const inflight = new Map<string, Promise<LyricsResult>>()
/** Session cache for completed lookups (including failures) */
const sessionCache = new Map<string, LyricsResult>()
/** Bumped on clear so lookups started under old settings don't repopulate */
let cacheGeneration = 0

function emptyResult(unavailable = false, timedOut = false): LyricsResult {
  return {
    lines: [],
    synced: false,
    source: null,
    matchHint: null,
    unavailable,
    ...(timedOut ? { timedOut } : {}),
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

function finalizeLines(lines: LyricLine[]): LyricLine[] {
  return attachWordTimings(lines)
}

/**
 * Time-order lines (stable). Some LRC writers put an end-of-track marker or
 * repeated choruses out of order, and the active-line lookup stops at the
 * first future start. Untimed lines stay attached to the line before them.
 */
export function orderByTime(lines: LyricLine[]): LyricLine[] {
  let prev = -Infinity
  let sorted = true
  for (const l of lines) {
    if (l.start == null) continue
    if (l.start < prev) {
      sorted = false
      break
    }
    prev = l.start
  }
  if (sorted) return lines
  let key = -Infinity
  return lines
    .map((line, i) => {
      if (line.start != null) key = line.start
      return { line, key, i }
    })
    .sort((a, b) => (a.key === b.key ? a.i - b.i : a.key - b.key))
    .map((x) => x.line)
}

function dropJunk(lines: LyricLine[], song: Song): LyricLine[] {
  return (
    cleanLyricLines(lines, (l) => l.text, {
      title: song.title,
      artist: song.artist,
    }) ?? []
  )
}

async function tryServerStructured(
  server: ServerConfig,
  song: Song,
): Promise<LyricsResult | null> {
  try {
    const structured = await getLyricsBySongId(server, song.id)
    if (!structured.length) return null
    const best = pickPrimaryEntry(structured)
    if (!best) return null

    // OpenSubsonic: start is milliseconds. Some servers send seconds —
    // normalizeLineStarts() corrects that using track duration.
    let lines = dropJunk(
      mergePairedTranslations(
        orderByTime(normalizeLineStarts(mapStructuredLines(best), song.duration)),
      ),
      song,
    )
    if (!lines.length) return null

    const secondary = pickTranslationEntry(structured, best)
    if (secondary) {
      const secondaryLines = mergePairedTranslations(
        orderByTime(normalizeLineStarts(mapStructuredLines(secondary), song.duration)),
      )
      lines = attachTranslationTrack(lines, secondaryLines)
    }

    if (!lines.length) return null
    const timed = lines.some((l) => l.start != null)
    return {
      lines: timed ? finalizeLines(lines) : lines,
      synced: timed,
      source: 'Your server',
      matchHint: null,
      unavailable: false,
    }
  } catch {
    return null
  }
}

/**
 * Convert OpenSubsonic line starts to seconds.
 * Spec says milliseconds; a few servers hand back seconds already.
 */
function normalizeLineStarts(
  lines: LyricLine[],
  durationSec?: number,
): LyricLine[] {
  const starts = lines
    .map((l) => l.start)
    .filter((s): s is number => typeof s === 'number' && Number.isFinite(s))
  if (!starts.length) return lines
  const max = Math.max(...starts)
  const dur = durationSec && durationSec > 0 ? durationSec : 0
  // Already seconds (e.g. 12.34, 185.0) — leave alone
  const looksLikeSeconds =
    max <= 600 && (dur <= 0 || max <= dur * 1.35)
  if (looksLikeSeconds && max < 1000) {
    // Ambiguous mid-range: if values are integers >> duration, treat as ms
    if (dur > 0 && max > dur * 2) {
      return lines.map((l) =>
        l.start != null ? { ...l, start: l.start / 1000 } : l,
      )
    }
    return lines
  }
  // Milliseconds (15000, 182340, …)
  return lines.map((l) =>
    l.start != null ? { ...l, start: l.start / 1000 } : l,
  )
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
    const lines = dropJunk(
      mergePairedTranslations(
        text.split(/\r?\n/).map((t) => ({ text: t || ' ' })),
      ),
      song,
    )
    if (!lines.length) return null
    return {
      lines,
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
  /** External enrichment callback (LRCLIB), limited to the given sources */
  fetchExternal?: (
    song: Song,
    sources: LrclibSource[],
  ) => Promise<EnrichedLyrics | null>
  /** Defaults to prefs.lyricsProviders */
  providers?: LyricsProviderConfig[]
  /** Defaults to prefs.lyricsPreferSynced */
  preferSynced?: boolean
  maxAttempts?: number
  timeoutMs?: number
  /** Skip session cache (force re-lookup) */
  force?: boolean
  signal?: AbortSignal
}

function externalResult(
  external: EnrichedLyrics | null,
  song: Song,
): LyricsResult | null {
  if (!external?.lines?.length) return null
  const lines = dropJunk(
    mergePairedTranslations(
      orderByTime(
        external.lines.map((l) => ({
          start: l.start,
          text: l.text,
          translation: l.translation,
        })),
      ),
    ),
    song,
  )
  if (!lines.length) return null
  const synced = external.synced || lines.some((l) => l.start != null)
  return {
    lines: synced ? finalizeLines(lines) : lines,
    synced,
    source:
      external.source === 'lrclib-self'
        ? 'LRCLIB (your server)'
        : external.source === 'lrclib'
          ? 'LRCLIB (online)'
          : external.source,
    matchHint:
      external.matchedArtist || external.matchedTitle
        ? `Matched “${external.matchedTitle ?? ''}” — ${external.matchedArtist ?? ''}`
        : null,
    unavailable: false,
  }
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
    timeoutMs = DEFAULT_TIMEOUT_MS,
    force = false,
    signal,
  } = opts
  const prefs = usePrefsStore.getState()
  const providers = normalizeLyricsProviders(
    opts.providers ?? prefs.lyricsProviders,
  )
  const preferSynced = opts.preferSynced ?? prefs.lyricsPreferSynced !== false
  const generation = cacheGeneration

  if (!force) {
    const cached = sessionCache.get(song.id)
    if (cached) return cached
    const pending = inflight.get(song.id)
    if (pending) return pending
  }

  const work = (async (): Promise<LyricsResult> => {
    const deadline = Date.now() + timeoutMs
    let attempts = 0
    let bestUnsynced: LyricsResult | null = null

    const remaining = () => Math.max(0, deadline - Date.now())
    const aborted = () => signal?.aborted === true

    const remember = (result: LyricsResult) => {
      if (generation === cacheGeneration) setCachedLyrics(song.id, result)
      return result
    }

    const steps: Array<{ id: string; run: () => Promise<LyricsResult | null> }> = []
    for (const p of providers) {
      if (!p.enabled) continue
      switch (p.id) {
        case 'server':
          if (server) steps.push({ id: p.id, run: () => tryServerStructured(server, song) })
          break
        case 'server-plain':
          if (server) steps.push({ id: p.id, run: () => tryServerPlain(server, song) })
          break
        case 'lrclib-self':
          if (fetchExternal && hasSelfHostedLrclib(prefs.lrclibBaseUrl)) {
            steps.push({
              id: p.id,
              run: async () => externalResult(await fetchExternal(song, ['lrclib-self']), song),
            })
          }
          break
        case 'lrclib':
          if (fetchExternal) {
            steps.push({
              id: p.id,
              run: async () => externalResult(await fetchExternal(song, ['lrclib']), song),
            })
          }
          break
      }
    }
    const maxAttempts = opts.maxAttempts ?? steps.length
    /** Providers that errored rather than answering — don't settle on the fallback */
    const failed: string[] = []

    let anyTimedOut = false

    for (const step of steps) {
      if (aborted()) return bestUnsynced ?? emptyResult(true)
      if (attempts >= maxAttempts) break
      if (remaining() <= 0) {
        anyTimedOut = true
        break
      }

      attempts += 1
      await yieldToMain()
      if (aborted()) return bestUnsynced ?? emptyResult(true)

      const stepMs = Math.min(remaining(), PER_PROVIDER_TIMEOUT_MS)
      const result = await withTimeout(
        step.run().catch((err: unknown) => {
          const why = err instanceof Error ? err.message : String(err)
          failed.push(`${step.id}: ${why.slice(0, 120)}`)
          return 'failed' as const
        }),
        stepMs,
      )
      if (result === 'timeout') {
        // Don't abort the whole chain — try the next provider with leftover time.
        anyTimedOut = true
        failed.push(`${step.id}: timed out`)
        continue
      }
      if (result === 'failed') continue
      if (result && result.lines.length) {
        if (result.synced || !preferSynced) {
          logLyricsOutcome(song, result, 'found')
          return remember(result)
        }
        if (!bestUnsynced) bestUnsynced = result
      }
    }

    if (bestUnsynced) {
      logLyricsOutcome(
        song,
        bestUnsynced,
        anyTimedOut && failed.length ? 'timeout' : 'found',
        failed.length ? failed : undefined,
      )
      return remember(
        anyTimedOut ? { ...bestUnsynced, timedOut: true } : bestUnsynced,
      )
    }
    if (failed.length) {
      logLyricsOutcome(
        song,
        null,
        anyTimedOut ? 'timeout' : 'provider-failed',
        failed,
      )
      return emptyResult(true, true)
    }
    logLyricsOutcome(song, null, 'no-synced')
    if (generation === cacheGeneration) requestGeneration(song)
    return remember(emptyResult(true))
  })()

  inflight.set(song.id, work)
  try {
    return await work
  } finally {
    if (inflight.get(song.id) === work) inflight.delete(song.id)
  }
}

function logLyricsOutcome(
  song: Song,
  result: LyricsResult | null,
  outcome: 'found' | 'no-synced' | 'timeout' | 'provider-failed',
  failures?: string[],
) {
  logPlayback('lyrics', {
    songId: song.id,
    title: song.title,
    outcome,
    synced: Boolean(result?.synced),
    provider: result?.source ?? null,
    failures,
  })
}

const generationRequested = new Set<string>()

/**
 * Every provider answered and none had synced lyrics: ask the Cirrus server to
 * queue the track for lrcsmith so the next play has them.
 */
function requestGeneration(song: Song) {
  if (!getToken() || !song.title || generationRequested.has(song.id)) return
  generationRequested.add(song.id)
  void requestLyricsGeneration({
    title: song.title,
    artist: song.artist || undefined,
    duration: song.duration || undefined,
  }).catch(() => {
    generationRequested.delete(song.id)
  })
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

type LyricsCacheListener = (songId: string, result: LyricsResult) => void
const cacheListeners = new Set<LyricsCacheListener>()

/** Notified whenever a song's cached lyrics are stored or patched. */
export function subscribeLyricsCache(fn: LyricsCacheListener): () => void {
  cacheListeners.add(fn)
  return () => {
    cacheListeners.delete(fn)
  }
}

function setCachedLyrics(songId: string, result: LyricsResult) {
  sessionCache.set(songId, result)
  for (const fn of cacheListeners) {
    try {
      fn(songId, result)
    } catch {
      /* ignore */
    }
  }
}

/** Patch cached lyric lines (e.g. after attaching translations). */
export function updateCachedLyricsLines(
  songId: string,
  lines: LyricLine[],
): void {
  const cached = sessionCache.get(songId)
  if (!cached) return
  setCachedLyrics(songId, { ...cached, lines })
}

export function clearLyricsSessionCache(): void {
  cacheGeneration += 1
  sessionCache.clear()
  inflight.clear()
}

usePrefsStore.subscribe((s, prev) => {
  if (
    s.lyricsProviders !== prev.lyricsProviders ||
    s.lyricsPreferSynced !== prev.lyricsPreferSynced ||
    s.lrclibBaseUrl !== prev.lrclibBaseUrl
  ) {
    clearLyricsSessionCache()
  }
})
