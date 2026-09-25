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
 * Estimate per-word timings between `start` and `end` by character weight.
 * Softens short words so “I / a / the” aren’t blinks.
 */
export function estimateWordTimings(
  text: string,
  start: number,
  end: number,
): LyricWord[] {
  const tokens = tokenizeLyric(text)
  if (!tokens.length) return []
  if (tokens.length === 1) {
    return [{ text: tokens[0]!, start, end: Math.max(end, start + 0.4) }]
  }

  const weights = tokens.map((tok) => {
    const n = Math.max(1, tok.trim().length)
    return Math.pow(n, 0.85) + 0.6
  })
  const total = weights.reduce((a, b) => a + b, 0)
  const span = Math.max(0.45, end - start)
  const usable = span * 0.9
  let t = start
  const words: LyricWord[] = []
  for (let i = 0; i < tokens.length; i++) {
    const dur = (weights[i]! / total) * usable
    const wEnd =
      i === tokens.length - 1 ? Math.max(end, t + dur) : t + Math.max(0.08, dur)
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
