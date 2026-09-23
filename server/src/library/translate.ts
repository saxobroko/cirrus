/**
 * Translate lyric lines for bilingual display.
 * Uses Google’s public gtx endpoint (no API key) with MyMemory as fallback.
 */

const CHUNK = 28
const MAX_LINES = 400

export type TranslateResult = {
  translations: string[]
  sourceLang: string | null
  targetLang: string
  provider: 'gtx' | 'mymemory' | 'passthrough'
}

function normalizeLang(raw: string | undefined | null): string {
  const t = (raw || 'en').trim().toLowerCase()
  if (!t) return 'en'
  // en-US → en, zh-CN → zh-CN (keep script region for Chinese)
  const m = /^([a-z]{2,3})(?:-([a-z]{2,4}))?/i.exec(t)
  if (!m) return 'en'
  const base = m[1].toLowerCase()
  const region = m[2]?.toUpperCase()
  if (base === 'zh' && region) return `zh-${region}`
  return base
}

function isBlankLyric(text: string): boolean {
  const t = text.trim()
  return !t || t === '♪' || /^♪+$/.test(t)
}

/** Parse Google translate_a/single JSON into per-line strings. */
function parseGtxSegments(
  data: unknown,
  expectedLines: number,
): { translations: string[]; sourceLang: string | null } | null {
  if (!Array.isArray(data) || !Array.isArray(data[0])) return null
  const parts: string[] = []
  for (const seg of data[0]) {
    if (!Array.isArray(seg) || typeof seg[0] !== 'string') continue
    parts.push(seg[0])
  }
  const joined = parts.join('')
  // Prefer splitting on newlines when the model preserved them
  let lines = joined.split('\n')
  // Trim trailing empty from final newline
  if (lines.length > expectedLines && lines[lines.length - 1] === '') {
    lines = lines.slice(0, -1)
  }
  if (lines.length !== expectedLines) {
    // Fallback: one segment per input line (common for multi-q responses)
    if (parts.length === expectedLines) {
      lines = parts.map((p) => p.replace(/\n$/, ''))
    } else {
      return null
    }
  }
  const sourceLang =
    typeof data[2] === 'string' && data[2].length >= 2 ? data[2] : null
  return { translations: lines, sourceLang }
}

async function translateChunkGtx(
  lines: string[],
  targetLang: string,
): Promise<{ translations: string[]; sourceLang: string | null } | null> {
  const q = lines.join('\n')
  const body = new URLSearchParams({
    client: 'gtx',
    sl: 'auto',
    tl: targetLang,
    dt: 't',
    q,
  })
  try {
    const res = await fetch('https://translate.googleapis.com/translate_a/single', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8',
        Accept: 'application/json',
      },
      body,
    })
    if (!res.ok) return null
    const data: unknown = await res.json()
    return parseGtxSegments(data, lines.length)
  } catch {
    return null
  }
}

async function translateOneMyMemory(
  text: string,
  targetLang: string,
  sourceLang: string | null,
): Promise<string | null> {
  const pair = `${sourceLang && sourceLang !== 'auto' ? sourceLang : 'autodetect'}|${targetLang}`
  const url = `https://api.mymemory.translated.net/get?${new URLSearchParams({
    q: text.slice(0, 450),
    langpair: pair,
  })}`
  try {
    const res = await fetch(url, {
      headers: { Accept: 'application/json' },
    })
    if (!res.ok) return null
    const data = (await res.json()) as {
      responseStatus?: number
      responseData?: { translatedText?: string }
    }
    if (data.responseStatus !== 200) return null
    const t = data.responseData?.translatedText?.trim()
    return t || null
  } catch {
    return null
  }
}

/**
 * Translate lyric lines into targetLang. Blank / instrumental markers stay empty.
 * Returns one string per input line (same length).
 */
export async function translateLyricLines(
  lines: string[],
  targetLangRaw?: string,
): Promise<TranslateResult> {
  const targetLang = normalizeLang(targetLangRaw)
  if (lines.length > MAX_LINES) {
    throw new Error(`Too many lines (max ${MAX_LINES})`)
  }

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
  let provider: TranslateResult['provider'] = 'gtx'
  const translatedWork: string[] = new Array(workText.length).fill('')

  for (let start = 0; start < workText.length; start += CHUNK) {
    const chunk = workText.slice(start, start + CHUNK)
    const gtx = await translateChunkGtx(chunk, targetLang)
    if (gtx && gtx.translations.length === chunk.length) {
      if (!sourceLang) sourceLang = gtx.sourceLang
      for (let j = 0; j < chunk.length; j++) {
        translatedWork[start + j] = gtx.translations[j]!.replace(/\n$/, '').trim()
      }
      continue
    }

    // Fallback: MyMemory line-by-line
    provider = 'mymemory'
    for (let j = 0; j < chunk.length; j++) {
      const t = await translateOneMyMemory(chunk[j]!, targetLang, sourceLang)
      translatedWork[start + j] = (t || chunk[j]!).trim()
      // gentle pacing
      await new Promise((r) => setTimeout(r, 40))
    }
  }

  // If source already matches target, leave translations empty (no redundant under-lines)
  if (
    sourceLang &&
    normalizeLang(sourceLang) === targetLang &&
    provider === 'gtx'
  ) {
    return {
      translations: out,
      sourceLang,
      targetLang,
      provider: 'passthrough',
    }
  }

  for (let i = 0; i < workIdx.length; i++) {
    const tr = translatedWork[i]?.trim() ?? ''
    const original = workText[i]!.trim()
    // Skip if identical (already in target language)
    out[workIdx[i]!] = tr && tr.toLowerCase() !== original.toLowerCase() ? tr : ''
  }

  return {
    translations: out,
    sourceLang,
    targetLang,
    provider:
      out.some((t) => t) ? provider : 'passthrough',
  }
}
