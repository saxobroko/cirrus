import { CoverArt } from './CoverArt'
import { usePlayerStore } from '../stores/player'
import { usePrefsStore } from '../stores/prefs'

/**
 * Full-viewport blurred cover wash for dynamic theme.
 * Must sit under .app-shell (same stacking level as .aurora) — never inside
 * PlayerBar, or fixed inset:0 paints over Home.
 */
export function DynamicCoverBg() {
  const enabled = usePrefsStore((s) => s.dynamicTheme)
  const song = usePlayerStore((s) => s.queue[s.queueIndex] ?? null)

  if (!enabled || !song) return null

  return (
    <div className="app-dynamic-cover" aria-hidden>
      <CoverArt
        song={song}
        id={song.coverArt || song.albumId}
        size={400}
        priority
        className="app-dynamic-cover-img"
        alt=""
      />
      <div className="app-dynamic-cover-veil" />
    </div>
  )
}
