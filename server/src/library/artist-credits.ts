/** Split multi-artist credit strings (feat. / × / & / …) into unique names. */

const SEP_SPLIT =
  /(\s*(?:×|•|·|;|,|&|\/|\bx\b|\bfeat\.?|\bft\.?|\bfeaturing\b|\bwith\b)\s*)/i

function isSepToken(s: string): boolean {
  return /^\s*(?:×|•|·|;|,|&|\/|\bx\b|\bfeat\.?|\bft\.?|\bfeaturing\b|\bwith\b)\s*$/i.test(
    s,
  )
}

function norm(s: string): string {
  return s
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^\p{L}\p{N}]+/gu, '')
}

/** Unique credited names from a display string, order preserved. */
export function splitArtistCreditNames(display: string | null | undefined): string[] {
  const s = (display || '').trim()
  if (!s) return []
  const bits = s.split(SEP_SPLIT)
  const names: string[] = []
  const seen = new Set<string>()
  for (const bit of bits) {
    if (!bit || isSepToken(bit)) continue
    const text = bit.trim()
    if (!text) continue
    const key = norm(text)
    if (!key || seen.has(key)) continue
    seen.add(key)
    names.push(text)
  }
  return names
}
