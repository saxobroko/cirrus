import { useAuthStore } from '../stores/auth'
import { useConfigStore } from '../stores/config'
import { useLibraryStore, type ViewId } from '../stores/library'
import {
  IconHome,
  IconDisc,
  IconUsers,
  IconList,
  IconHeart,
  IconSearch,
  IconSettings,
  IconLogout,
  IconShield,
  IconRadio,
  IconCirrusMark,
  IconDownload,
  IconSpeaker,
  IconChart,
  IconPlusCircle,
  IconGrid,
} from './Icons'
import { offlineSupported } from '../lib/offline-media'
import { cloudflareModeLabel } from '../lib/sw-bridge'
import { isCloudflareEnabled } from '../lib/cloudflare'
import { setConnectionMode, useConnectionStore } from '../lib/connection-mode'
import { usePlayerStore } from '../stores/player'

const nav: { id: ViewId; label: string; icon: typeof IconHome }[] = [
  { id: 'home', label: 'Home', icon: IconHome },
  { id: 'search', label: 'Search', icon: IconSearch },
  { id: 'albums', label: 'Albums', icon: IconDisc },
  { id: 'artists', label: 'Artists', icon: IconUsers },
  { id: 'playlists', label: 'Playlists', icon: IconList },
  { id: 'genres', label: 'Genres', icon: IconList },
  { id: 'moods', label: 'Moods', icon: IconGrid },
  { id: 'stars', label: 'Liked Songs', icon: IconHeart },
  { id: 'history', label: 'History', icon: IconList },
  { id: 'stats', label: 'Stats', icon: IconChart },
  { id: 'libraryHealth', label: 'Library health', icon: IconShield },
  { id: 'getMusic', label: 'Get music', icon: IconPlusCircle },
  { id: 'settings', label: 'You', icon: IconSettings },
]

/** Desktop left rail only (hidden on phones). */
export function Sidebar() {
  const view = useLibraryStore((s) => s.view)
  const navigate = useLibraryStore((s) => s.navigate)
  const server = useConfigStore((s) => s.server)
  const serverInfo = useConfigStore((s) => s.serverInfo)
  const clearServer = useConfigStore((s) => s.clearServer)
  const resetLocal = useConfigStore((s) => s.resetLocal)
  const user = useAuthStore((s) => s.user)
  const logout = useAuthStore((s) => s.logout)
  const direct = useConnectionStore((s) => s.mode === 'direct')
  const autoplay = usePlayerStore((s) => s.autoplay)
  const startAutoplay = usePlayerStore((s) => s.startAutoplay)
  const setAutoplay = usePlayerStore((s) => s.setAutoplay)

  return (
    <aside className="sidebar sidebar-desktop">
      <div className="sidebar-brand">
        <div className="brand-mark">
          <IconCirrusMark size={26} />
        </div>
        <div className="brand-name">Cirrus</div>
      </div>

      <nav className="sidebar-nav">
        {(offlineSupported()
          ? [...nav.slice(0, -1), { id: 'downloads' as ViewId, label: 'Downloads', icon: IconDownload }, ...nav.slice(-1)]
          : nav
        )
          .filter((item) => !(direct && item.id === 'getMusic'))
          .map((item) => {
          const active =
            view === item.id ||
            (item.id === 'albums' && view === 'album') ||
            (item.id === 'artists' && view === 'artist') ||
            (item.id === 'playlists' && view === 'playlist') ||
            (item.id === 'genres' && view === 'genre') ||
            (item.id === 'moods' && view === 'moodMix')
          const Icon = item.icon
          return (
            <button
              key={item.id}
              type="button"
              className={`nav-item ${active ? 'active' : ''}`}
              onClick={() => navigate(item.id)}
            >
              {item.id === 'stars' ? (
                <IconHeart size={18} filled />
              ) : (
                <Icon size={18} />
              )}
              <span>{item.label}</span>
            </button>
          )
        })}
        {server && (
          <button
            type="button"
            className={`nav-item autoplay-nav ${autoplay ? 'active' : ''}`}
            onClick={() => {
              if (autoplay) setAutoplay(false)
              else void startAutoplay(server)
            }}
            title="Unlimited random radio"
          >
            <IconRadio size={18} />
            <span>{autoplay ? 'Autoplay on' : 'Autoplay'}</span>
          </button>
        )}
        {!direct && (
          <a href="/remote" className="nav-item" title="Control playback on another device">
            <IconSpeaker size={18} />
            <span>Remote</span>
          </a>
        )}
      </nav>

      <div className="sidebar-footer">
        {user && (
          <div className="server-chip">
            <div className="server-chip-name">{user.username}</div>
            <div className="server-chip-meta">Cirrus account</div>
          </div>
        )}
        {!user && direct && (
          <div className="server-chip">
            <div className="server-chip-name">Direct</div>
            <div className="server-chip-meta">Navidrome on this device</div>
          </div>
        )}
        {server && (
          <div className="server-chip">
            <div className="server-chip-name">{server.name}</div>
            <div className="server-chip-meta">
              {serverInfo?.type || 'Subsonic'}
              {serverInfo?.serverVersion ? ` · ${serverInfo.serverVersion}` : ''}
            </div>
            {isCloudflareEnabled(server.cloudflare) && (
              <div className="server-chip-cf">
                <IconShield size={12} />
                {cloudflareModeLabel(server.cloudflare.mode)}
              </div>
            )}
          </div>
        )}
        <button
          type="button"
          className="nav-item"
          onClick={() => {
            void clearServer()
          }}
        >
          <IconLogout size={18} />
          <span>Change music server</span>
        </button>
        <button
          type="button"
          className="nav-item"
          onClick={() => {
            if (direct) {
              void clearServer()
              setConnectionMode('cirrus')
              logout()
              resetLocal()
              void useAuthStore.getState().bootstrap()
              return
            }
            logout()
            resetLocal()
          }}
        >
          <IconLogout size={18} />
          <span>{direct ? 'Disconnect' : 'Sign out'}</span>
        </button>
      </div>
    </aside>
  )
}
