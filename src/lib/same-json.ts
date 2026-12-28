/** Structural equality for JSON values, ignoring key order (iOS native HTTP reorders keys) */
export function sameJson(a: unknown, b: unknown): boolean {
  if (a === b) return true
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false
  if (Array.isArray(a) || Array.isArray(b)) {
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => sameJson(v, b[i]))
  }
  const x = a as Record<string, unknown>
  const y = b as Record<string, unknown>
  const keys = Object.keys(x).filter((k) => x[k] !== undefined)
  const other = Object.keys(y).filter((k) => y[k] !== undefined)
  return keys.length === other.length && keys.every((k) => sameJson(x[k], y[k]))
}
