import type { ArtistRef } from '../api/types'

export type CreditPart =
  | { kind: 'name'; text: string; id?: string }
  | { kind: 'sep'; text: string }

/** Separators that join multi-artist credits (kept in the display string). */
const SEP_SPLIT =
  /(\s*(?:×|•|·|;|,|&|\/|\bx\b|\bfeat\.?|\bft\.?|\bfeaturing\b|\bwith\b)\s*)/i

function isSepToken(s: string): boolean {
  return /^\s*(?:×|•|·|;|,|&|\/|\bx\b|\bfeat\.?|\bft\.?|\bfeaturing\b|\bwith\b)\s*$/i.test(
    s,
  )
}

export function normArtistName(s: string): string {
  return s
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^\p{L}\p{N}]+/gu, '')
}

/** Split a credit string into name / separator parts (display order preserved). */
export function parseArtistCreditParts(display: string): CreditPart[] {
  const s = display.trim()
  if (!s) return []
  const bits = s.split(SEP_SPLIT)
  const out: CreditPart[] = []
  for (const bit of bits) {
    if (!bit) continue
    if (isSepToken(bit)) {
      out.push({ kind: 'sep', text: bit })
    } else {
      const text = bit.trim()
      if (text) out.push({ kind: 'name', text })
    }
  }
  return out
}

/** Unique credited names from a display string. */
export function splitArtistCreditNames(display: string | null | undefined): string[] {
  if (!display?.trim()) return []
  const names: string[] = []
  const seen = new Set<string>()
  for (const p of parseArtistCreditParts(display)) {
    if (p.kind !== 'name') continue
    const key = normArtistName(p.text)
    if (!key || seen.has(key)) continue
    seen.add(key)
    names.push(p.text)
  }
  return names
}

function hasMultiCredit(display: string): boolean {
  return parseArtistCreditParts(display).filter((p) => p.kind === 'name').length >= 2
}

/**
 * Build tappable credit parts from OpenSubsonic artists[] and/or a display string.
 * Prefers ids from `artists`; maps `primaryId` onto the matching primary name.
 */
export function resolveArtistCredits(opts: {
  display?: string | null
  artists?: ArtistRef[] | null
  primaryId?: string | null
  primaryName?: string | null
}): CreditPart[] {
  const artists = (opts.artists ?? []).filter((a) => a.name?.trim())
  const display = (opts.display || opts.primaryName || '').trim()

  const byNorm = new Map<string, string>()
  for (const a of artists) {
    const id = a.id?.trim()
    if (!id) continue
    byNorm.set(normArtistName(a.name), id)
  }

  let parts: CreditPart[]
  if (artists.length >= 2 && (!display || !hasMultiCredit(display))) {
    parts = []
    for (let i = 0; i < artists.length; i++) {
      const a = artists[i]!
      if (i > 0) parts.push({ kind: 'sep', text: ' · ' })
      parts.push({
        kind: 'name',
        text: a.name.trim(),
        id: a.id?.trim() || undefined,
      })
    }
  } else if (display) {
    parts = parseArtistCreditParts(display)
    for (const p of parts) {
      if (p.kind !== 'name') continue
      const id = byNorm.get(normArtistName(p.text))
      if (id) p.id = id
    }
  } else if (artists.length === 1) {
    const a = artists[0]!
    parts = [
      {
        kind: 'name',
        text: a.name.trim(),
        id: a.id?.trim() || undefined,
      },
    ]
  } else {
    return []
  }

  const primaryId = opts.primaryId?.trim()
  if (primaryId) {
    const primaryNorm = normArtistName(opts.primaryName || '')
    const nameParts = parts.filter(
      (p): p is Extract<CreditPart, { kind: 'name' }> => p.kind === 'name',
    )
    // Only map primaryId onto a matching name — never onto a featured leftover
    // when primaryName is the full "A feat. B" credit string.
    for (const p of nameParts) {
      if (p.id) continue
      if (primaryNorm && normArtistName(p.text) === primaryNorm) {
        p.id = primaryId
        break
      }
    }
    if (nameParts.length === 1 && !nameParts[0]!.id) {
      nameParts[0]!.id = primaryId
    }
  }

  return parts
}
