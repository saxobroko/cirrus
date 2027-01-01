import { useState } from 'react'
import { useAuthStore } from '../stores/auth'
import { useConfigStore } from '../stores/config'
import { useLibraryStore, type ViewId } from '../stores/library'
import { usePrefsStore } from '../stores/prefs'
import {
  IconHome,
  IconDisc,
  IconUsers,
  IconList,
  IconHeart,
  IconSearch,
  IconShield,
  IconCirrusMark,
  IconDownload,
  IconSpeaker,
  IconChart,
  IconPlusCircle,
  IconGrid,
  IconSparkles,
  IconClock,
  IconChevronRight,
} from './Icons'
import { offlineSupported } from '../lib/offline-media'
import { useConnectionStore } from '../lib/connection-mode'

type NavEntry = { id: ViewId; label: string; icon: typeof IconHome }

const PRIMARY: NavEntry[] = [
  { id: 'home', label: 'Home', icon: IconHome },
  { id: 'search', label: 'Search', icon: IconSearch },
]

const LIBRARY: NavEntry[] = [
  { id: 'albums', label: 'Albums', icon: IconDisc },
  { id: 'artists', label: 'Artists', icon: IconUsers },
  { id: 'playlists', label: 'Playlists', icon: IconList },
  { id: 'stars', label: 'Liked Songs', icon: IconHeart },
  { id: 'genres', label: 'Genres', icon: IconGrid },
  { id: 'moods', label: 'Moods', icon: IconSparkles },
]

const MORE: NavEntry[] = [
  { id: 'history', label: 'History', icon: IconClock },
  { id: 'stats', label: 'Stats', icon: IconChart },
  { id: 'getMusic', label: 'Get music', icon: IconPlusCircle },
  { id: 'libraryHealth', label: 'Library health', icon: IconShield },
]

const MORE_OPEN_KEY = 'cirrus.sidebar.moreOpen'

function isActive(id: ViewId, view: ViewId): boolean {
  if (view === id) return true
  if (id === 'home') {
    return (
      view === 'forYou' ||
      view === 'discover' ||
      view === 'rateSwipe' ||
      view === 'rediscoverSongs' ||
      view === 'dailyMix'
    )
  }
  if (id === 'albums') return view === 'album'
  if (id === 'artists') return view === 'artist'
  if (id === 'playlists') return view === 'playlist'
  if (id === 'genres') return view === 'genre'
  if (id === 'moods') return view === 'moodMix'
  if (id === 'stats') return view === 'listens'
  if (id === 'getMusic') return view === 'getMusicSettings'
  return false
}

/** Desktop left rail only (hidden on phones). */
export function Sidebar() {
  const view = useLibraryStore((s) => s.view)
  const navigate = useLibraryStore((s) => s.navigate)
  const server = useConfigStore((s) => s.server)
  const user = useAuthStore((s) => s.user)
  const displayName = usePrefsStore((s) => s.displayName)
  const direct = useConnectionStore((s) => s.mode === 'direct')
  const [moreOpen, setMoreOpen] = useState(() => {
    try {
      return localStorage.getItem(MORE_OPEN_KEY) === '1'
    } catch {
      return false
    }
  })

  const library = offlineSupported()
    ? [...LIBRARY, { id: 'downloads' as ViewId, label: 'Downloads', icon: IconDownload }]
    : LIBRARY
  const more = MORE.filter((item) => !(direct && item.id === 'getMusic'))
  const moreHasActive = more.some((item) => isActive(item.id, view))
  const showMore = moreOpen || moreHasActive

  const toggleMore = () => {
    const next = !showMore
    setMoreOpen(next)
    try {
      localStorage.setItem(MORE_OPEN_KEY, next ? '1' : '0')
    } catch {
      /* private mode */
    }
  }

  const renderItem = (item: NavEntry) => {
    const Icon = item.icon
    return (
      <button
        key={item.id}
        type="button"
        className={`nav-item ${isActive(item.id, view) ? 'active' : ''}`}
        onClick={() => navigate(item.id)}
        title={item.label}
      >
        {item.id === 'stars' ? <IconHeart size={18} filled /> : <Icon size={18} />}
        <span>{item.label}</span>
      </button>
    )
  }

  const name =
    displayName?.trim() ||
    user?.displayName ||
    user?.username ||
    server?.username ||
    (direct ? 'Direct' : 'You')
  const accountActive = view === 'settings' || view === 'libraryTools'

  return (
    <aside className="sidebar sidebar-desktop">
      <div className="sidebar-brand">
        <div className="brand-mark">
          <IconCirrusMark size={22} />
        </div>
        <div className="brand-name">Cirrus</div>
      </div>

      <nav className="sidebar-nav">
        <div className="sidebar-group">{PRIMARY.map(renderItem)}</div>

        <div className="sidebar-group">
          <div className="sidebar-group-label">Library</div>
          {library.map(renderItem)}
        </div>

        <div className={`sidebar-group ${showMore ? 'is-open' : ''}`}>
          <button
            type="button"
            className="sidebar-group-label sidebar-group-toggle"
            onClick={toggleMore}
            aria-expanded={showMore}
          >
            More
            <IconChevronRight size={12} />
          </button>
          {showMore && (
            <>
              {more.map(renderItem)}
              {!direct && (
                <a href="/remote" className="nav-item" title="Control playback on another device">
                  <IconSpeaker size={18} />
                  <span>Remote</span>
                </a>
              )}
            </>
          )}
        </div>
      </nav>

      <button
        type="button"
        className={`sidebar-account ${accountActive ? 'active' : ''}`}
        onClick={() => navigate('settings')}
        title="Your account & settings"
      >
        <span className="sidebar-account-avatar">{name.slice(0, 1).toUpperCase()}</span>
        <span className="sidebar-account-text">
          <strong>{name}</strong>
          <span>{server?.name || (direct ? 'Navidrome' : 'Cirrus account')}</span>
        </span>
      </button>
    </aside>
  )
}
