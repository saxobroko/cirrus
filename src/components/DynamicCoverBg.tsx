import { useEffect } from 'react'
import { CoverArt } from './CoverArt'
import { usePlayerStore } from '../stores/player'
import { usePrefsStore } from '../stores/prefs'
import { useCoverPalette } from '../lib/use-cover-wash'

/**
 * Full-viewport blurred cover backdrop — same language as Now Playing / remote.
 * With Lively UI it sits behind every page (html.cover-bg); otherwise it only
 * shows for the dynamic cover theme.
 * Must sit under .app-shell (same stacking level as .aurora) — never inside
 * PlayerBar, or fixed inset:0 paints over Home.
 */
export function DynamicCoverBg() {
  const livelyUi = usePrefsStore((s) => s.livelyUi)
  const dynamicTheme = usePrefsStore((s) => s.dynamicTheme)
  const song = usePlayerStore((s) => s.queue[s.queueIndex] ?? null)
  const coverId = song && (livelyUi || dynamicTheme) ? song.coverArt || song.albumId : null
  // Mid matte wash + accent tint so skin/wood crops don’t muddy the stage
  const palette = useCoverPalette(coverId)

  useEffect(() => {
    if (!coverId || !livelyUi) return
    const root = document.documentElement
    root.classList.add('cover-bg')
    return () => root.classList.remove('cover-bg')
  }, [coverId, livelyUi])

  useEffect(() => {
    if (!palette) return
    const root = document.documentElement
    root.style.setProperty('--app-wash', palette.wash)
    root.style.setProperty('--app-tint', palette.accent)
  }, [palette])

  if (!song || !coverId) return null

  return (
    <div className="app-dynamic-cover" aria-hidden>
      <CoverArt
        song={song}
        id={coverId}
        size={400}
        priority
        className="app-dynamic-cover-img"
        alt=""
      />
      <div
        className="app-dynamic-cover-tint"
        data-neutral={palette?.neutral ? '1' : undefined}
      />
      <div className="app-dynamic-cover-veil" />
    </div>
  )
}
