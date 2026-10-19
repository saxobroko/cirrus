import { useEffect } from 'react'
import { CoverArt } from './CoverArt'
import { usePlayerStore } from '../stores/player'
import { usePrefsStore } from '../stores/prefs'
import { useCoverWash } from '../lib/use-cover-wash'

/**
 * Full-viewport blurred cover backdrop. With Lively UI it sits behind every
 * page (html.cover-bg) and pages/menus adopt Now Playing's wash materials;
 * otherwise it only shows for the dynamic cover theme.
 * Must sit under .app-shell (same stacking level as .aurora) — never inside
 * PlayerBar, or fixed inset:0 paints over Home.
 */
export function DynamicCoverBg() {
  const livelyUi = usePrefsStore((s) => s.livelyUi)
  const dynamicTheme = usePrefsStore((s) => s.dynamicTheme)
  const song = usePlayerStore((s) => s.queue[s.queueIndex] ?? null)
  const coverId = song && (livelyUi || dynamicTheme) ? song.coverArt || song.albumId : null
  const wash = useCoverWash(coverId)

  useEffect(() => {
    if (!coverId || !livelyUi) return
    const root = document.documentElement
    root.classList.add('cover-bg')
    return () => root.classList.remove('cover-bg')
  }, [coverId, livelyUi])

  useEffect(() => {
    if (!wash) return
    document.documentElement.style.setProperty('--app-wash', wash)
  }, [wash])

  if (!song || !coverId) return null

  return (
    <div
      className="app-dynamic-cover"
      aria-hidden
      style={wash ? { backgroundColor: wash } : undefined}
    >
      <CoverArt
        song={song}
        id={coverId}
        size={400}
        priority
        className="app-dynamic-cover-img"
        alt=""
      />
      <div className="app-dynamic-cover-veil" />
    </div>
  )
}
