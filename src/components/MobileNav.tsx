import { useLibraryStore, type ViewId } from '../stores/library'
import { usePlayerStore } from '../stores/player'
import {
  IconHome,
  IconSearch,
  IconDisc,
  IconQueue,
  IconSettings,
} from './Icons'

type TabId = 'home' | 'search' | 'library' | 'queue' | 'you'

const tabs: {
  id: TabId
  label: string
  icon: typeof IconHome
  view?: ViewId
}[] = [
  { id: 'home', label: 'Home', icon: IconHome, view: 'home' },
  { id: 'search', label: 'Search', icon: IconSearch, view: 'search' },
  { id: 'library', label: 'Library', icon: IconDisc, view: 'albums' },
  { id: 'queue', label: 'Queue', icon: IconQueue },
  { id: 'you', label: 'You', icon: IconSettings, view: 'settings' },
]

function isLibraryView(view: ViewId): boolean {
  return (
    view === 'albums' ||
    view === 'artists' ||
    view === 'playlists' ||
    view === 'genres' ||
    view === 'genre' ||
    view === 'album' ||
    view === 'artist' ||
    view === 'playlist' ||
    view === 'stars' ||
    view === 'history' ||
    view === 'libraryHealth'
  )
}

function isTabActive(view: ViewId, tab: TabId, queueOpen: boolean): boolean {
  if (tab === 'queue') return queueOpen
  if (queueOpen) return false
  if (tab === 'library') return isLibraryView(view)
  if (tab === 'home') return view === 'home'
  if (tab === 'search') return view === 'search'
  if (tab === 'you') return view === 'settings'
  return false
}

/** App-style bottom tab bar (mobile only via CSS). */
export function MobileNav() {
  const view = useLibraryStore((s) => s.view)
  const navigate = useLibraryStore((s) => s.navigate)
  const queueOpen = usePlayerStore((s) => s.queueOpen)
  const setQueueOpen = usePlayerStore((s) => s.setQueueOpen)
  const toggleQueueOpen = usePlayerStore((s) => s.toggleQueueOpen)

  return (
    <nav className="mobile-nav" aria-label="Main">
      {tabs.map((tab) => {
        const Icon = tab.icon
        const active = isTabActive(view, tab.id, queueOpen)
        return (
          <button
            key={tab.id}
            type="button"
            className={`mobile-nav-item ${active ? 'active' : ''}`}
            onClick={() => {
              if (tab.id === 'queue') {
                toggleQueueOpen()
                return
              }
              // Leaving queue when navigating elsewhere
              if (queueOpen) setQueueOpen(false)
              if (tab.view) navigate(tab.view)
            }}
          >
            <Icon size={22} />
            <span>{tab.label}</span>
          </button>
        )
      })}
    </nav>
  )
}
