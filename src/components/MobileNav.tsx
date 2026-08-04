import { useLibraryStore, type ViewId } from '../stores/library'
import {
  IconHome,
  IconSearch,
  IconDisc,
  IconHeart,
  IconSettings,
} from './Icons'

const tabs: { id: ViewId; label: string; icon: typeof IconHome }[] = [
  { id: 'home', label: 'Home', icon: IconHome },
  { id: 'search', label: 'Search', icon: IconSearch },
  { id: 'albums', label: 'Library', icon: IconDisc },
  { id: 'stars', label: 'Liked', icon: IconHeart },
  { id: 'settings', label: 'You', icon: IconSettings },
]

function isTabActive(view: ViewId, tab: ViewId): boolean {
  if (tab === 'albums') {
    return (
      view === 'albums' ||
      view === 'artists' ||
      view === 'playlists' ||
      view === 'genres' ||
      view === 'genre' ||
      view === 'album' ||
      view === 'artist' ||
      view === 'playlist'
    )
  }
  if (tab === 'home') return view === 'home'
  if (tab === 'search') return view === 'search'
  if (tab === 'stars') return view === 'stars'
  if (tab === 'settings') return view === 'settings'
  return view === tab
}

/** App-style bottom tab bar (mobile only via CSS). */
export function MobileNav() {
  const view = useLibraryStore((s) => s.view)
  const navigate = useLibraryStore((s) => s.navigate)

  return (
    <nav className="mobile-nav" aria-label="Main">
      {tabs.map((tab) => {
        const Icon = tab.icon
        const active = isTabActive(view, tab.id)
        return (
          <button
            key={tab.id}
            type="button"
            className={`mobile-nav-item ${active ? 'active' : ''}`}
            onClick={() => navigate(tab.id)}
          >
            {tab.id === 'stars' ? (
              <IconHeart size={22} filled={active} />
            ) : (
              <Icon size={22} />
            )}
            <span>{tab.label}</span>
          </button>
        )
      })}
    </nav>
  )
}
