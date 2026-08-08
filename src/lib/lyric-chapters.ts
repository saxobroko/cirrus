/**
 * Derive progress-bar chapter markers from lyric lines.
 * Looks for section headers: [Chorus], Verse 1, Intro, Bridge, Outro, etc.
 */
import type { LyricLine } from './lyrics'

export interface LyricChapter {
  label: string
  start: number
}

const SECTION =
  /^(?:\[|\()?((?:intro|outro|verse|chorus|bridge|hook|pre[- ]?chorus|post[- ]?chorus|refrain|break|interlude|solo|instrumental|spoken|skit)(?:\s*\d+)?)(?:\]|\))?\s*:?\s*$/i

export function extractChapters(lines: LyricLine[]): LyricChapter[] {
  const out: LyricChapter[] = []
  for (const line of lines) {
    if (line.start == null) continue
    const t = line.text.trim()
    if (!t || t.length > 40) continue
    const m = SECTION.exec(t)
    if (!m) continue
    const label = m[1]
      .split(/\s+/)
      .map((w) => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase())
      .join(' ')
    // Avoid duplicate consecutive same labels
    if (out.length && out[out.length - 1].label === label) continue
    // Collapse near-identical times
    if (out.length && Math.abs(out[out.length - 1].start - line.start) < 1.5) {
      continue
    }
    out.push({ label, start: line.start })
  }
  return out.slice(0, 12)
}
