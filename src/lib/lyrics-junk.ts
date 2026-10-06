/**
 * Detect mis-tagged / spam lyrics (e.g. a lone "t.me/…" channel link) so they
 * are treated as missing and the LRCLIB fallback can run.
 *
 * Mirrored in server/src/library/lyrics-junk.ts — keep the two in sync.
 */

export type LyricsHints = { title?: string | null; artist?: string | null }

const TIMESTAMP = /\[\d{1,2}:\d{2}(?:[.:]\d{1,3})?\]/g
const META_TAG = /^\[(?:ar|ti|al|au|by|re|ve|length|offset|id):[^\]]*\]$/i

const LINK =
  /(?:https?:\/\/|www\.)\S+|\b(?:t\.me|telegram\.(?:me|org)|vk\.(?:com|cc)|bit\.ly|discord\.gg|instagram\.com|youtu\.be|youtube\.com|soundcloud\.com)\/?\S*|\b[a-z0-9-]{2,}\.(?:com|net|org|ru|su|me|io|cc|info|xyz|club|top|fm|to|biz|ws)(?:\/\S*)?(?=\s|$|[),.!?])/i
const EMAIL = /\b[\w.+-]+@[\w-]+\.[\w.]{2,}\b/
const HANDLE = /(?:^|\s)@[a-z0-9_]{3,}\b/i
const HANDLE_G = new RegExp(HANDLE.source, 'gi')
const AD_PHRASE =
  /\b(?:downloaded (?:from|via|by|at)|uploaded by|ripped by|encoded by|lyrics (?:provided|from|source|taken)|brought to you by|subscribe to|telegram|скачано|скачать|слушать)\b/i
const INSTRUMENTAL = /^[\s♪♫*()[\]-]*instrumental[\s♪♫*()[\]-]*$/i

function letterCount(s: string): number {
  return (s.match(/\p{L}/gu) || []).length
}

function normalize(s: string): string {
  return s
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
}

/** A single lyric line (timestamps already stripped) that is an ad / link. */
export function isAdLine(content: string): boolean {
  const t = content.trim()
  if (!t) return false
  if (LINK.test(t) || EMAIL.test(t) || AD_PHRASE.test(t)) return true
  return HANDLE.test(t) && letterCount(t.replace(HANDLE_G, '')) < 12
}

/**
 * Drop ad/link lines; return the kept lines, or null when nothing credible
 * remains (junk tag). `getText` should return the line without timestamps.
 */
export function cleanLyricLines<T>(
  lines: T[],
  getText: (line: T) => string,
  hints: LyricsHints = {},
): T[] | null {
  let removed = 0
  const kept: T[] = []
  const contentLines: string[] = []
  for (const line of lines) {
    const content = getText(line).trim()
    const isMeta = META_TAG.test(content)
    if (content && !isMeta && isAdLine(content)) {
      removed += 1
      continue
    }
    kept.push(line)
    if (content && !isMeta) contentLines.push(content)
  }

  if (!contentLines.length) return null
  if (contentLines.every((l) => INSTRUMENTAL.test(l))) return kept

  const letters = contentLines.reduce((n, l) => n + letterCount(l), 0)
  if (removed > 0 && (letters < 40 || contentLines.length < 3)) return null

  const title = normalize(hints.title || '')
  const artist = normalize(hints.artist || '')
  const echoes = [title, artist, `${artist} ${title}`, `${title} ${artist}`]
    .map((s) => s.trim())
    .filter(Boolean)
  if (
    echoes.length &&
    contentLines.length <= 3 &&
    contentLines.every((l) => {
      const n = normalize(l)
      return !n || echoes.some((e) => n === e || e.includes(n))
    })
  ) {
    return null
  }

  return kept
}

/** Text form of cleanLyricLines; preserves LRC timestamps on kept lines. */
export function cleanLyricsText(
  text: string | null | undefined,
  hints: LyricsHints = {},
): string | null {
  const raw = (text || '').trim()
  if (!raw) return null
  const lines = raw.split(/\r?\n/)
  const kept = cleanLyricLines(lines, (l) => l.replace(TIMESTAMP, ''), hints)
  if (!kept) return null
  return kept.length === lines.length ? raw : kept.join('\n').trim()
}
