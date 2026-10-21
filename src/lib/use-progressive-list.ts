import { useEffect, useMemo, useRef, useState } from 'react'

/**
 * Mount large lists in chunks so iOS WKWebView doesn't jetsam under
 * cover-decode / DOM pressure (AlbumGrid, Artists, SongTable).
 */
export function useProgressiveList<T>(items: T[], initial = 48, chunk = 48) {
  const [limit, setLimit] = useState(initial)
  useEffect(() => {
    setLimit(initial)
  }, [items, initial])

  const visible = useMemo(() => items.slice(0, limit), [items, limit])
  const hasMore = limit < items.length
  const sentinelRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!hasMore) return
    const el = sentinelRef.current
    if (!el) return
    const io = new IntersectionObserver(
      (entries) => {
        if (!entries.some((e) => e.isIntersecting)) return
        setLimit((n) => Math.min(n + chunk, items.length))
      },
      { root: null, rootMargin: '800px 0px' },
    )
    io.observe(el)
    return () => io.disconnect()
  }, [hasMore, items.length, chunk, limit])

  /** Ensure index is mounted (e.g. letter-index jump) before scrolling to it. */
  const ensureIndex = (index: number) => {
    if (index < 0) return
    setLimit((n) => Math.max(n, Math.min(items.length, index + chunk)))
  }

  return { visible, hasMore, sentinelRef, ensureIndex, limit }
}
