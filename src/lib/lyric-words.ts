/**
 * Word-level lyric timing for karaoke highlight.
 *
 * Sources:
 * 1. Enhanced LRC — `<mm:ss.xx>word` cues inside a line
 * 2. Estimated — distribute line duration across tokens by character weight
 */

import type { LyricLine } from './lyrics'

export type LyricWord = {
  /** Display token (may include trailing space) */
  text: string
  /** Absolute start seconds */
  start: number
  /** Absolute end seconds */
  end: number
}

const ENHANCED_CUE = /<(\d{1,2}):(\d{2})(?:[.:](\d{1,3}))?>/g

function cueToSeconds(m: RegExpMatchArray): number {
  const min = Number(m[1])
  const sec = Number(m[2])
  let frac = 0
  if (m[3]) {
    frac =
      m[3].length === 3
        ? Number(m[3]) / 1000
        : Number(m[3]) / (m[3].length === 1 ? 10 : 100)
  }
  return min * 60 + sec + frac
}

/** Parse Enhanced LRC word cues from a line body. */
export function parseEnhancedWords(
  raw: string,
  lineStart?: number,
): { text: string; words: LyricWord[] } | null {
  if (!raw.includes('<')) return null
  const tags = [...raw.matchAll(new RegExp(ENHANCED_CUE.source, 'g'))]
  if (!tags.length) return null

  const parts: { start: number; text: string }[] = []
  for (let i = 0; i < tags.length; i++) {
    const tag = tags[i]!
    const start = cueToSeconds(tag)
    const textStart = tag.index! + tag[0].length
    const textEnd = i + 1 < tags.length ? tags[i + 1]!.index! : raw.length
    const text = raw.slice(textStart, textEnd)
    parts.push({ start, text: text.length ? text : ' ' })
  }

  if (!parts.some((p) => p.text.trim())) return null

  const words: LyricWord[] = parts.map((p, i) => {
    const nextStart = parts[i + 1]?.start
    const end =
      nextStart != null
        ? nextStart
        : p.start + Math.max(0.35, (p.text.trim().length || 1) * 0.07)
    return {
      text: p.text,
      start: lineStart != null ? Math.max(lineStart, p.start) : p.start,
      end,
    }
  })

  const plain = raw
    .replace(new RegExp(ENHANCED_CUE.source, 'g'), '')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/[ \t]{2,}/g, ' ')
    .trim()

  return { text: plain || words.map((w) => w.text).join('').trim(), words }
}

/** Split a lyric line into display tokens (word + trailing whitespace). */
export function tokenizeLyric(text: string): string[] {
  const t = text.trim()
  if (!t) return []
  return t.match(/\S+\s*/g) ?? [t]
}

/**
 * Rough sung-syllable count. Latin script: vowel groups minus a silent final
 * "e"; other scripts: one beat per letter (CJK lines are one token).
 */
export function syllableCount(token: string): number {
  const word = token.toLowerCase().replace(/[^\p{L}']/gu, '')
  if (!word) return 1
  if (!/^[a-z']+$/.test(word)) return Math.max(1, [...word].length)
  let n = (word.match(/[aeiouy]+/g) ?? []).length
  if (n > 1 && /[^aeiouy]e$/.test(word) && !/[^aeiouy]le$/.test(word)) n -= 1
  return Math.max(1, n)
}

/** Seconds a line can plausibly take to sing; the rest of a gap is held/instrumental. */
const SECONDS_PER_SYLLABLE = 0.5
const LINE_TAIL_SEC = 0.75
/** Lines tend to land on a held final note. */
const LAST_WORD_WEIGHT = 1.5

/**
 * Estimate per-word timings for a line starting at `start` with the next line
 * at `end`. Weights words by syllables and caps the sung span, so a line
 * before an instrumental break doesn't crawl across the whole gap.
 */
export function estimateWordTimings(
  text: string,
  start: number,
  end: number,
): LyricWord[] {
  const tokens = tokenizeLyric(text)
  if (!tokens.length) return []

  const syllables = tokens.map(syllableCount)
  const totalSyllables = syllables.reduce((a, b) => a + b, 0)
  const cap = totalSyllables * SECONDS_PER_SYLLABLE + LINE_TAIL_SEC
  const usable = Math.min(Math.max(0.45, end - start) * 0.9, cap)

  if (tokens.length === 1) {
    return [{ text: tokens[0]!, start, end: start + Math.max(0.4, usable) }]
  }

  const weights = syllables.map(
    (s, i) => (s + 0.5) * (i === tokens.length - 1 ? LAST_WORD_WEIGHT : 1),
  )
  const total = weights.reduce((a, b) => a + b, 0)
  let t = start
  const words: LyricWord[] = []
  for (let i = 0; i < tokens.length; i++) {
    const wEnd = t + Math.max(0.08, (weights[i]! / total) * usable)
    words.push({ text: tokens[i]!, start: t, end: wEnd })
    t = wEnd
  }
  return words
}

function nextLineEnd(
  lines: LyricLine[],
  index: number,
  lineStart: number,
  text: string,
): number {
  for (let j = index + 1; j < lines.length; j++) {
    const s = lines[j]?.start
    if (s != null && s > lineStart) return s
  }
  return lineStart + Math.min(6, Math.max(1.8, text.trim().length * 0.07))
}

/**
 * Attach `words` to each timed line. Prefers Enhanced LRC cues; otherwise
 * estimates from the gap until the next timed line.
 */
export function attachWordTimings(lines: LyricLine[]): LyricLine[] {
  if (!lines.length) return lines

  return lines.map((line, i) => {
    if (line.start == null) {
      if (line.text.includes('<')) {
        const cleaned = line.text
          .replace(new RegExp(ENHANCED_CUE.source, 'g'), '')
          .replace(/\s+/g, ' ')
          .trim()
        return cleaned !== line.text ? { ...line, text: cleaned || line.text } : line
      }
      return line
    }

    const enhanced = parseEnhancedWords(line.text, line.start)
    if (enhanced?.words.length) {
      return {
        ...line,
        text: enhanced.text || line.text,
        words: enhanced.words,
      }
    }

    if (line.words?.length) return line

    const end = nextLineEnd(lines, i, line.start, line.text)
    return {
      ...line,
      words: estimateWordTimings(line.text, line.start, end),
    }
  })
}

/** Active word index for a timed line at playback time `t`. */
export function activeWordIndex(words: LyricWord[], t: number): number {
  let idx = -1
  for (let i = 0; i < words.length; i++) {
    if (words[i]!.start > t) break
    idx = i
  }
  return idx
}

/** 0–1 progress through the current word. */
export function wordProgress(word: LyricWord, t: number): number {
  const dur = Math.max(0.05, word.end - word.start)
  return Math.min(1, Math.max(0, (t - word.start) / dur))
}
