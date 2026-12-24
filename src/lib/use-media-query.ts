import { useEffect, useState } from 'react'

/** SSR-safe matchMedia hook */
export function useMediaQuery(query: string): boolean {
  const [matches, setMatches] = useState(() => {
    if (typeof window === 'undefined' || !window.matchMedia) return false
    return window.matchMedia(query).matches
  })

  useEffect(() => {
    if (typeof window === 'undefined' || !window.matchMedia) return
    const mql = window.matchMedia(query)
    const onChange = () => setMatches(mql.matches)
    onChange()
    mql.addEventListener('change', onChange)
    return () => mql.removeEventListener('change', onChange)
  }, [query])

  return matches
}

/**
 * Compact phone chrome. Matches the CSS shell breakpoint.
 * iPhone Duo's inner portrait is ~669×951 — regular width, so it uses the
 * wider layout. Short landscape windows stay compact even when wider than 599px.
 */
export const COMPACT_LAYOUT_QUERY =
  '(max-width: 599px), (max-width: 720px) and (max-height: 699px)'

export function useIsMobile(): boolean {
  return useMediaQuery(COMPACT_LAYOUT_QUERY)
}
