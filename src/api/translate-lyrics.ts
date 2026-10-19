/**
 * Client-side lyric translation (works without a Cirrus server).
 *
 * Google gtx first (CapacitorHttp on native — no CORS). Chunks Google refuses
 * (it rate-limits free use with an HTML "unusual traffic" page) fall back to
 * the Cirrus server when signed in, then the Chrome Translator API, then MyMemory.
 */

import { CapacitorHttp } from '@capacitor/core'
import { getToken, translateLyricsOnServer } from './account'
import { isNativeShell } from '../lib/api-base'
import type { LyricLine } from '../lib/lyrics'

export type TranslateLyricsResult = {
  translations: string[]
  sourceLang: string | null
  targetLang: string
  provider: string
}

const sessionCache = new Map<string, TranslateLyricsResult>()
const inflight = new Map<string, Promise<TranslateLyricsResult>>()
const GTX_CHUNK = 20

export function preferredLyricsLang(): string {
  try {
    const raw = (navigator.language || 'en').trim()
    const m = /^([a-z]{2,3})(?:-([a-z]{2,4}))?/i.exec(raw)
    if (!m) return 'en'
    const base = m[1].toLowerCase()
    const region = m[2]?.toUpperCase()
    if (base === 'zh' && region) return `zh-${region}`
    return base
  } catch {
    return 'en'
  }
}

function cacheKey(songId: string, targetLang: string, lines: string[]): string {
  let h = 0
  for (const line of lines) {
    for (let i = 0; i < line.length; i++) {
      h = (h * 31 + line.charCodeAt(i)) | 0
    }
    h = (h * 31 + 10) | 0
  }
  return `${songId}|${targetLang}|${lines.length}|${h}`
}

function isBlankLyric(text: string): boolean {
  const t = text.trim()
  return !t || t === '♪' || /^♪+$/.test(t)
}

function parseGtxPayload(
  data: unknown,
  expectedLines: number,
): { translations: string[]; sourceLang: string | null } | null {
  // CapacitorHttp may already parse JSON into an object/array
  let parsed: unknown = data
  if (typeof data === 'string') {
    try {
      parsed = JSON.parse(data)
    } catch {
      return null
    }
  }
  if (!Array.isArray(parsed) || !Array.isArray(parsed[0])) return null

  const parts: string[] = []
  for (const seg of parsed[0]) {
    if (!Array.isArray(seg) || typeof seg[0] !== 'string') continue
    parts.push(seg[0])
  }
  if (!parts.length) return null

  const joined = parts.join('')
  let lines = joined.split('\n')
  if (lines.length > expectedLines && lines[lines.length - 1] === '') {
    lines = lines.slice(0, -1)
  }
  if (lines.length !== expectedLines) {
    if (parts.length === expectedLines) {
      lines = parts.map((p) => p.replace(/\n$/, ''))
    } else {
      return null
    }
  }

  const sourceLang =
    typeof parsed[2] === 'string' && parsed[2].length >= 2 ? parsed[2] : null
  return { translations: lines, sourceLang }
}

/**
 * Translate one chunk via Google’s public gtx endpoint.
 * On iOS/Android CapacitorHttp, pass a plain object for x-www-form-urlencoded
 * (a raw string body is rejected by the native plugin).
 */
async function gtxChunk(
  lines: string[],
  targetLang: string,
): Promise<{ translations: string[]; sourceLang: string | null } | null> {
  const q = lines.join('\n')
  const url = `https://translate.googleapis.com/translate_a/single?${new URLSearchParams({
    client: 'gtx',
    sl: 'auto',
    tl: targetLang,
    dt: 't',
    q,
  })}`

  try {
    // On native, capacitor.config enables CapacitorHttp so fetch() bypasses CORS.
    const res = await fetch(url, {
      headers: { Accept: 'application/json' },
      mode: 'cors',
    })
    if (res.ok) {
      return parseGtxPayload(await res.json(), lines.length)
    }
  } catch {
    /* fall through */
  }

  // Explicit native plugin call if patched fetch failed
  if (isNativeShell()) {
    try {
      const res = await CapacitorHttp.get({
        url: 'https://translate.googleapis.com/translate_a/single',
        params: {
          client: 'gtx',
          sl: 'auto',
          tl: targetLang,
          dt: 't',
          q,
        },
        headers: { Accept: 'application/json' },
        connectTimeout: 20_000,
        readTimeout: 45_000,
      })
      if (res.status >= 200 && res.status < 300) {
        return parseGtxPayload(res.data, lines.length)
      }
    } catch {
      return null
    }
  }

  return null
}

const GTX_RETRY_DELAY_MS = 800

/**
 * Translate via gtx chunk by chunk. A refused chunk is retried once; lines in
 * chunks that still fail are reported in `missing` so another provider can
 * fill them without discarding the chunks that worked. Null when nothing did.
 */
async function translateViaGtx(
  lines: string[],
  workIdx: number[],
  targetLang: string,
): Promise<(TranslateLyricsResult & { missing: number[] }) | null> {
  const out: string[] = new Array(lines.length).fill('')
  const missing: number[] = []
  let sourceLang: string | null = null

  for (let start = 0; start < workIdx.length; start += GTX_CHUNK) {
    const idx = workIdx.slice(start, start + GTX_CHUNK)
    const chunk = idx.map((i) => lines[i]!)
    let hit = await gtxChunk(chunk, targetLang)
    if (!hit || hit.translations.length !== chunk.length) {
      await new Promise((r) => setTimeout(r, GTX_RETRY_DELAY_MS))
      hit = await gtxChunk(chunk, targetLang)
    }
    if (!hit || hit.translations.length !== chunk.length) {
      missing.push(...idx)
      continue
    }
    if (!sourceLang) sourceLang = hit.sourceLang
    for (let j = 0; j < chunk.length; j++) {
      const tr = hit.translations[j]!.replace(/\n$/, '').trim()
      const original = chunk[j]!.trim()
      out[idx[j]!] = tr && tr.toLowerCase() !== original.toLowerCase() ? tr : ''
    }
  }

  if (missing.length === workIdx.length) return null

  if (
    sourceLang &&
    sourceLang.toLowerCase().startsWith(targetLang.toLowerCase())
  ) {
    return {
      translations: new Array(lines.length).fill(''),
      sourceLang,
      targetLang,
      provider: 'passthrough',
      missing: [],
    }
  }

  return {
    translations: out,
    sourceLang,
    targetLang,
    provider: 'gtx',
    missing,
  }
}

async function translateViaServer(
  lines: string[],
  targetLang: string,
): Promise<TranslateLyricsResult | null> {
  if (!getToken()) return null
  try {
    const res = await translateLyricsOnServer(lines, targetLang)
    if (!Array.isArray(res.translations) || res.translations.length !== lines.length) {
      return null
    }
    // The server reports "passthrough" whenever nothing came back, even on
    // upstream failure — only trust it when it saw the source language.
    if (!res.translations.some((t) => t?.trim())) {
      const sameLang =
        res.sourceLang &&
        res.sourceLang.toLowerCase().startsWith(targetLang.toLowerCase())
      return sameLang ? { ...res, provider: 'passthrough' } : null
    }
    return { ...res, provider: `server-${res.provider}` }
  } catch {
    return null
  }
}

const BROWSER_TRANSLATE_TIMEOUT_MS = 15_000

type BrowserTranslator = {
  translate: (input: string) => Promise<string>
  destroy?: () => void
}

async function translateViaBrowserApi(
  lines: string[],
  targetLang: string,
): Promise<TranslateLyricsResult | null> {
  const g = globalThis as typeof globalThis & {
    Translator?: {
      availability: (opts: {
        sourceLanguage: string
        targetLanguage: string
      }) => Promise<string>
      create: (opts: {
        sourceLanguage: string
        targetLanguage: string
      }) => Promise<BrowserTranslator>
    }
    LanguageDetector?: {
      availability: () => Promise<string>
      create: () => Promise<{
        detect: (
          input: string,
        ) => Promise<{ detectedLanguage: string; confidence: number }[]>
        destroy?: () => void
      }>
    }
  }
  if (!g.Translator) return null
  const Translator = g.Translator
  const LanguageDetector = g.LanguageDetector

  // Model downloads need a user gesture; outside one, create() can reject or
  // hang — so only use models already on disk, and never wait forever.
  const run = async (): Promise<TranslateLyricsResult | null> => {
    let sourceLanguage: string | null = null
    if (LanguageDetector) {
      const detAvail = await LanguageDetector.availability()
      if (detAvail === 'available') {
        const detector = await LanguageDetector.create()
        const sample = lines.find((l) => !isBlankLyric(l)) || ''
        if (sample) {
          const detected = await detector.detect(sample.slice(0, 200))
          const top = detected[0]?.detectedLanguage
          if (top && top !== 'und') sourceLanguage = top
        }
        detector.destroy?.()
      }
    }
    if (!sourceLanguage) return null

    if (sourceLanguage.toLowerCase().startsWith(targetLang.toLowerCase())) {
      return {
        translations: new Array(lines.length).fill(''),
        sourceLang: sourceLanguage,
        targetLang,
        provider: 'passthrough',
      }
    }

    const avail = await Translator.availability({
      sourceLanguage,
      targetLanguage: targetLang,
    })
    if (avail !== 'available') return null

    const translator = await Translator.create({
      sourceLanguage,
      targetLanguage: targetLang,
    })
    const translations: string[] = new Array(lines.length).fill('')
    for (let i = 0; i < lines.length; i++) {
      const text = lines[i] ?? ''
      if (isBlankLyric(text)) continue
      const tr = (await translator.translate(text)).trim()
      if (tr && tr.toLowerCase() !== text.trim().toLowerCase()) {
        translations[i] = tr
      }
    }
    translator.destroy?.()
    return {
      translations,
      sourceLang: sourceLanguage,
      targetLang,
      provider: 'browser',
    }
  }

  try {
    return await Promise.race([
      run(),
      new Promise<null>((r) => setTimeout(() => r(null), BROWSER_TRANSLATE_TIMEOUT_MS)),
    ])
  } catch {
    return null
  }
}

async function translateViaMyMemory(
  lines: string[],
  targetLang: string,
): Promise<TranslateLyricsResult> {
  const translations: string[] = new Array(lines.length).fill('')
  let sourceLang: string | null = null
  const CONCURRENCY = 5
  let cursor = 0

  async function worker() {
    while (cursor < lines.length) {
      const i = cursor++
      const text = (lines[i] || '').trim()
      if (!text || isBlankLyric(text)) continue
      const url = `https://api.mymemory.translated.net/get?${new URLSearchParams({
        q: text.slice(0, 450),
        langpair: `autodetect|${targetLang}`,
      })}`
      try {
        const res = await fetch(url, { headers: { Accept: 'application/json' } })
        if (!res.ok) continue
        const data = (await res.json()) as {
          responseStatus?: number
          responseData?: { translatedText?: string }
          matches?: { source?: string }[]
        }
        if (data.responseStatus !== 200) continue
        const tr = data.responseData?.translatedText?.trim() || ''
        if (tr && tr.toLowerCase() !== text.toLowerCase()) {
          translations[i] = tr
        }
        if (!sourceLang && data.matches?.[0]?.source) {
          sourceLang = data.matches[0].source.slice(0, 2).toLowerCase()
        }
      } catch {
        /* skip */
      }
    }
  }

  await Promise.all(
    Array.from({ length: Math.min(CONCURRENCY, lines.length || 1) }, () =>
      worker(),
    ),
  )

  return {
    translations,
    sourceLang,
    targetLang,
    provider: 'mymemory',
  }
}

export async function translateLyricTexts(
  songId: string,
  lines: string[],
  targetLang = preferredLyricsLang(),
  opts?: { force?: boolean },
): Promise<TranslateLyricsResult> {
  const key = cacheKey(songId, targetLang, lines)
  if (!opts?.force) {
    const cached = sessionCache.get(key)
    if (cached) return cached
    const pending = inflight.get(key)
    if (pending) return pending
  }

  const work = (async (): Promise<TranslateLyricsResult> => {
    const workIdx: number[] = []
    for (let i = 0; i < lines.length; i++) {
      if (!isBlankLyric(lines[i] ?? '')) workIdx.push(i)
    }
    const translations: string[] = new Array(lines.length).fill('')
    if (!workIdx.length) {
      return { translations, sourceLang: null, targetLang, provider: 'passthrough' }
    }

    let sourceLang: string | null = null
    const providers: string[] = []
    let missing = workIdx

    const gtx = await translateViaGtx(lines, workIdx, targetLang)
    if (gtx?.provider === 'passthrough') {
      sessionCache.set(key, gtx)
      return gtx
    }
    if (gtx) {
      gtx.translations.forEach((t, i) => {
        if (t) translations[i] = t
      })
      sourceLang = gtx.sourceLang
      providers.push('gtx')
      missing = gtx.missing
    }

    const fallbacks = [translateViaServer, translateViaBrowserApi, translateViaMyMemory]
    for (const fallback of fallbacks) {
      if (!missing.length) break
      const subset = missing.map((i) => lines[i]!)
      const res = await fallback(subset, targetLang)
      if (!res) continue
      if (res.provider === 'passthrough') {
        if (providers.length) break
        sessionCache.set(key, { ...res, translations })
        return { ...res, translations }
      }
      if (!res.translations.some((t) => t?.trim())) continue
      missing.forEach((lineIdx, j) => {
        const tr = res.translations[j]?.trim()
        if (tr && tr.toLowerCase() !== lines[lineIdx]!.trim().toLowerCase()) {
          translations[lineIdx] = tr
        }
      })
      sourceLang ??= res.sourceLang
      providers.push(res.provider)
      missing = []
    }

    const result: TranslateLyricsResult = {
      translations,
      sourceLang,
      targetLang,
      provider: providers.join('+') || 'none',
    }
    // Every provider failing is usually transient (rate limits) — let the
    // next attempt try again instead of pinning an empty result for the session.
    if (translations.some((t) => t)) sessionCache.set(key, result)
    return result
  })()

  inflight.set(key, work)
  try {
    return await work
  } finally {
    if (inflight.get(key) === work) inflight.delete(key)
  }
}

/** Attach machine translations onto lines that lack a translation. */
export function applyTranslations(
  lines: LyricLine[],
  translations: string[],
  opts?: { overwrite?: boolean },
): LyricLine[] {
  return lines.map((line, i) => {
    if (!opts?.overwrite && line.translation?.trim()) return line
    const tr = translations[i]?.trim()
    if (!tr) return line
    if (tr.toLowerCase() === line.text.trim().toLowerCase()) return line
    return { ...line, translation: tr }
  })
}

export function clearTranslationCache(): void {
  sessionCache.clear()
  inflight.clear()
}
