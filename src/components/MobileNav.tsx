import { useLibraryStore, type ViewId } from '../stores/library'
import { usePlayerStore } from '../stores/player'
import {
  DEFAULT_MOBILE_NAV,
  usePrefsStore,
  type MobileNavSlotId,
} from '../stores/prefs'
import {
  IconHome,
  IconSearch,
  IconDisc,
  IconQueue,
  IconSettings,
  IconHeart,
  IconUsers,
  IconList,
  IconClock,
  IconGrid,
  IconDownload,
  IconChart,
  IconPlusCircle,
} from './Icons'

const SLOT_META: Record<
  MobileNavSlotId,
  { label: string; icon: typeof IconHome; view?: ViewId }
> = {
  home: { label: 'Home', icon: IconHome, view: 'home' },
  search: { label: 'Search', icon: IconSearch, view: 'search' },
  albums: { label: 'Albums', icon: IconDisc, view: 'albums' },
  artists: { label: 'Artists', icon: IconUsers, view: 'artists' },
  playlists: { label: 'Playlists', icon: IconList, view: 'playlists' },
  stars: { label: 'Liked', icon: IconHeart, view: 'stars' },
  genres: { label: 'Genres', icon: IconGrid, view: 'genres' },
  history: { label: 'History', icon: IconClock, view: 'history' },
  stats: { label: 'Stats', icon: IconChart, view: 'stats' },
  downloads: { label: 'Downloads', icon: IconDownload, view: 'downloads' },
  getMusic: { label: 'Get music', icon: IconPlusCircle, view: 'getMusic' },
  queue: { label: 'Queue', icon: IconQueue },
  settings: { label: 'You', icon: IconSettings, view: 'settings' },
}

function isLibrarySubtree(view: ViewId): boolean {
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
    view === 'stats' ||
    view === 'listens' ||
    view === 'libraryHealth'
  )
}

function isSlotActive(
  slot: MobileNavSlotId,
  view: ViewId,
  queueOpen: boolean,
): boolean {
  if (slot === 'queue') return queueOpen
  if (queueOpen) return false
  const meta = SLOT_META[slot]
  if (!meta.view) return false
  if (slot === 'albums') {
    return view === 'albums' || view === 'album'
  }
  if (slot === 'artists') {
    return view === 'artists' || view === 'artist'
  }
  if (slot === 'playlists') {
    return view === 'playlists' || view === 'playlist'
  }
  if (slot === 'genres') {
    return view === 'genres' || view === 'genre'
  }
  if (slot === 'stars') return view === 'stars'
  if (slot === 'history') return view === 'history'
  if (slot === 'downloads') return view === 'downloads'
  if (slot === 'stats') return view === 'stats' || view === 'listens'
  if (slot === 'home')
    return (
      view === 'home' ||
      view === 'forYou' ||
      view === 'discover' ||
      view === 'rateSwipe' ||
      view === 'rediscoverSongs' ||
      view === 'dailyMix' ||
      view === 'moods' ||
      view === 'moodMix'
    )
  if (slot === 'search') return view === 'search'
  if (slot === 'settings') return view === 'settings' || view === 'libraryTools'
  if (slot === 'getMusic') return view === 'getMusic' || view === 'getMusicSettings'
  // Fallback: treat library-ish slots as active for their subtree
  if (meta.view && isLibrarySubtree(view) && view === meta.view) return true
  return view === meta.view
}

/** App-style bottom tab bar (mobile only via CSS). */
export function MobileNav() {
  const view = useLibraryStore((s) => s.view)
  const navigate = useLibraryStore((s) => s.navigate)
  const queueOpen = usePlayerStore((s) => s.queueOpen)
  const setQueueOpen = usePlayerStore((s) => s.setQueueOpen)
  const toggleQueueOpen = usePlayerStore((s) => s.toggleQueueOpen)
  const slots = usePrefsStore((s) => s.mobileNavSlots)

  const tabs = (slots?.length ? slots : DEFAULT_MOBILE_NAV).slice(0, 5)

  return (
    <nav className="mobile-nav" aria-label="Main">
      {tabs.map((slot, index) => {
        const meta = SLOT_META[slot] ?? SLOT_META.home
        const Icon = meta.icon
        const active = isSlotActive(slot, view, queueOpen)
        return (
          <button
            key={`${slot}-${index}`}
            type="button"
            className={`mobile-nav-item ${active ? 'active' : ''}`}
            onClick={() => {
              if (slot === 'queue') {
                toggleQueueOpen()
                return
              }
              if (queueOpen) setQueueOpen(false)
              if (meta.view) navigate(meta.view)
            }}
          >
            <Icon size={22} />
            <span>{meta.label}</span>
          </button>
        )
      })}
    </nav>
  )
}
