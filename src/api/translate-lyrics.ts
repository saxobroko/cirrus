/**
 * Client-side lyric translation (no Cirrus server required).
 *
 * Native (Capacitor): Google gtx via CapacitorHttp — no CORS.
 * Web: Chrome Translator API, then MyMemory (CORS-friendly).
 */

import { CapacitorHttp } from '@capacitor/core'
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

async function translateViaGtx(
  lines: string[],
  targetLang: string,
): Promise<TranslateLyricsResult | null> {
  const out: string[] = new Array(lines.length).fill('')
  const workIdx: number[] = []
  const workText: string[] = []
  for (let i = 0; i < lines.length; i++) {
    if (isBlankLyric(lines[i] ?? '')) continue
    workIdx.push(i)
    workText.push(lines[i]!)
  }
  if (!workText.length) {
    return {
      translations: out,
      sourceLang: null,
      targetLang,
      provider: 'passthrough',
    }
  }

  let sourceLang: string | null = null
  for (let start = 0; start < workText.length; start += GTX_CHUNK) {
    const chunk = workText.slice(start, start + GTX_CHUNK)
    const hit = await gtxChunk(chunk, targetLang)
    if (!hit || hit.translations.length !== chunk.length) return null
    if (!sourceLang) sourceLang = hit.sourceLang
    for (let j = 0; j < chunk.length; j++) {
      const tr = hit.translations[j]!.replace(/\n$/, '').trim()
      const original = chunk[j]!.trim()
      out[workIdx[start + j]!] =
        tr && tr.toLowerCase() !== original.toLowerCase() ? tr : ''
    }
  }

  if (
    sourceLang &&
    sourceLang.toLowerCase().startsWith(targetLang.toLowerCase())
  ) {
    return {
      translations: new Array(lines.length).fill(''),
      sourceLang,
      targetLang,
      provider: 'passthrough',
    }
  }

  return {
    translations: out,
    sourceLang,
    targetLang,
    provider: 'gtx',
  }
}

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

  try {
    let sourceLanguage = 'es'
    if (g.LanguageDetector) {
      const detAvail = await g.LanguageDetector.availability()
      if (detAvail === 'available' || detAvail === 'downloadable') {
        const detector = await g.LanguageDetector.create()
        const sample = lines.find((l) => !isBlankLyric(l)) || ''
        if (sample) {
          const detected = await detector.detect(sample.slice(0, 200))
          const top = detected[0]?.detectedLanguage
          if (top && top !== 'und') sourceLanguage = top
        }
        detector.destroy?.()
      }
    }

    if (sourceLanguage.toLowerCase().startsWith(targetLang.toLowerCase())) {
      return {
        translations: new Array(lines.length).fill(''),
        sourceLang: sourceLanguage,
        targetLang,
        provider: 'passthrough',
      }
    }

    const avail = await g.Translator.availability({
      sourceLanguage,
      targetLanguage: targetLang,
    })
    if (avail !== 'available' && avail !== 'downloadable') return null

    const translator = await g.Translator.create({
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

  const work = (async () => {
    const gtx = await translateViaGtx(lines, targetLang)
    if (
      gtx &&
      (gtx.provider === 'passthrough' ||
        gtx.translations.some((t) => t.trim()))
    ) {
      sessionCache.set(key, gtx)
      return gtx
    }

    const browser = await translateViaBrowserApi(lines, targetLang)
    if (
      browser &&
      (browser.provider === 'passthrough' ||
        browser.translations.some((t) => t.trim()))
    ) {
      sessionCache.set(key, browser)
      return browser
    }

    const result = await translateViaMyMemory(lines, targetLang)
    sessionCache.set(key, result)
    return result
  })()

  inflight.set(key, work)
  try {
    return await work
  } finally {
    inflight.delete(key)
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
