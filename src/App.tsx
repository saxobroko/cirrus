import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { Capacitor } from '@capacitor/core'
import { useAuthStore } from './stores/auth'
import { useConfigStore } from './stores/config'
import { useLikedStore } from './stores/liked'
import { useLibraryStore, type ViewId } from './stores/library'
import { useEnrichmentStore } from './stores/enrichment'
import {
  applyAccent,
  applyCoverBackdrop,
  usePrefsStore,
} from './stores/prefs'
import { ping } from './api/subsonic'
import {
  registerServiceWorker,
  syncHostAccessToServiceWorker,
  syncServiceWorkerAuth,
} from './lib/sw-bridge'
import { probeHostLan, probeMusicLan, startLanRouteWatch } from './lib/lan-route'
import { setConnectionMode, useConnectionStore } from './lib/connection-mode'
import {
  isNetworkError,
  isOffline,
  markServerUnreachable,
  OfflineError,
  onReconnect,
  startNetworkWatch,
} from './lib/network'
import { Login } from './components/Login'
import { Setup } from './components/Setup'
import { Sidebar } from './components/Sidebar'
import { MobileNav } from './components/MobileNav'
import { MainView } from './components/MainView'
import { PlayerBar } from './components/PlayerBar'
import { InstallPrompt } from './components/InstallPrompt'
import { IntroSplash } from './components/IntroSplash'
import { Toast } from './components/Toast'
import { ActionSheetHost } from './components/ActionSheet'
import { CommandPalette } from './components/CommandPalette'
import { ShortcutsHelp } from './components/ShortcutsHelp'
import { DynamicCoverBg } from './components/DynamicCoverBg'
import { RemoteNowPlaying } from './components/RemoteNowPlaying'
import { NowPlayingStage } from './components/NowPlayingStage'
import { getCurrentSong, usePlayerStore } from './stores/player'
import { isRemotePath, startPresenceSync } from './lib/presence-sync'
import { startQueueSync } from './lib/queue-sync'
import { isTvShell } from './lib/tv-shell'
import { startNowPlayingWidgetSync } from './lib/now-playing-widget'
import { startCarPlayBridge } from './lib/carplay'
import { startCarPlaySessionSync } from './lib/carplay-session'
import { initCoverCache, warmFrequentCovers } from './lib/cover-cache'
import { useDownloadsStore } from './stores/downloads'
import { useHistoryStore } from './stores/history'
import { useOutboxStore } from './stores/outbox'
import { warmStart } from './lib/warm-start'
import { historyIndex, resetHistoryIndex, setHistoryIndex } from './lib/nav-history'
import './App.css'

function ConnectedShell({
  showIntro,
  paletteOpen,
  closePalette,
  helpOpen,
  closeHelp,
}: {
  showIntro: boolean
  paletteOpen: boolean
  closePalette: () => void
  helpOpen: boolean
  closeHelp: () => void
}) {
  const queueOpen = usePlayerStore((s) => s.queueOpen)
  const setQueueOpen = usePlayerStore((s) => s.setQueueOpen)
  const nowPlayingOpen = usePlayerStore((s) => s.nowPlayingOpen)
  const setNowPlayingOpen = usePlayerStore((s) => s.setNowPlayingOpen)

  // Now playing covers the viewport — park the aurora while it does.
  // Keep .app-dynamic-cover mounted underneath (same wash) so dismiss
  // doesn't flash the bare body between NP opacity:0 and unmount.
  useEffect(() => {
    document.documentElement.classList.toggle('overlay-open', nowPlayingOpen)
    return () => {
      document.documentElement.classList.remove('overlay-open')
    }
  }, [nowPlayingOpen])

  // Esc closes overlays in priority order
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      if (paletteOpen) {
        closePalette()
        return
      }
      if (helpOpen) {
        closeHelp()
        return
      }
      if (nowPlayingOpen) {
        setNowPlayingOpen(false)
        return
      }
      if (queueOpen) {
        setQueueOpen(false)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [
    paletteOpen,
    helpOpen,
    nowPlayingOpen,
    queueOpen,
    closePalette,
    closeHelp,
    setNowPlayingOpen,
    setQueueOpen,
  ])

  return (
    <div
      className={`app-shell ${queueOpen ? 'queue-dock-open' : ''} ${
        showIntro ? 'app-shell--behind-intro' : 'app-enter'
      }`}
    >
      <Sidebar />
      <div className="app-main">
        <MainView />
      </div>
      <PlayerBar />
      <MobileNav />
      <InstallPrompt />
      <CommandPalette open={paletteOpen} onClose={closePalette} />
      {helpOpen && <ShortcutsHelp onClose={closeHelp} />}
    </div>
  )
}

export default function App() {
  const authBooting = useAuthStore((s) => s.booting)
  const user = useAuthStore((s) => s.user)
  const bootstrapAuth = useAuthStore((s) => s.bootstrap)
  const connectionMode = useConnectionStore((s) => s.mode)
  const direct = connectionMode === 'direct'

  const server = useConfigStore((s) => s.server)
  const connected = useConfigStore((s) => s.connected)
  const setConnected = useConfigStore((s) => s.setConnected)
  const loadFromAccount = useConfigStore((s) => s.loadFromAccount)
  const resetLocal = useConfigStore((s) => s.resetLocal)

  const [booting, setBooting] = useState(!warmStart)
  const [bootError, setBootError] = useState<string | null>(null)
  // Brand intro only when we actually have to wait (first launch, signed out, setup)
  const [showIntro, setShowIntro] = useState(!warmStart)
  // Cached session on screen — boot re-checks it in the background
  const revalidateRef = useRef(warmStart)
  const authCheckRef = useRef<Promise<unknown>>(Promise.resolve())
  const [paletteOpen, setPaletteOpen] = useState(false)
  const [helpOpen, setHelpOpen] = useState(false)
  const dismissIntro = useCallback(() => setShowIntro(false), [])
  const closePalette = useCallback(() => setPaletteOpen(false), [])
  const closeHelp = useCallback(() => setHelpOpen(false), [])
  const accent = usePrefsStore((s) => s.accent)
  const dynamicTheme = usePrefsStore((s) => s.dynamicTheme)
  const reduceMotion = usePrefsStore((s) => s.reduceMotion)
  const livelyUi = usePrefsStore((s) => s.livelyUi)
  const coverBlur = usePrefsStore((s) => s.coverBlur)
  const coverZoom = usePrefsStore((s) => s.coverZoom)
  const denseLists = usePrefsStore((s) => s.denseLists)
  const enrichmentEnabled = usePrefsStore((s) => s.enrichmentEnabled)
  const warmLibrary = useLibraryStore((s) => s.warmLibrary)

  // Session bootstrap + platform flags for safe-area / audio CSS
  useEffect(() => {
    if (Capacitor.isNativePlatform()) {
      document.documentElement.classList.add('cirrus-native')
      // Edge-to-edge under status bar — CSS safe-area insets pad chrome
      void import('@capacitor/status-bar')
        .then(({ StatusBar, Style }) =>
          Promise.all([
            StatusBar.setOverlaysWebView({ overlay: true }),
            StatusBar.setStyle({ style: Style.Dark }),
            StatusBar.setBackgroundColor({ color: '#05070d' }),
          ]),
        )
        .catch(() => {})
    }
    void registerServiceWorker()
    startLanRouteWatch(() => useConfigStore.getState().server)
    startNetworkWatch(async () => {
      const cfg = useConfigStore.getState().server
      if (!cfg) return false
      try {
        await probeMusicLan(cfg)
        const info = await ping(cfg)
        useConfigStore.getState().setConnected(true, {
          type: info.type,
          version: info.version,
          serverVersion: info.serverVersion,
        })
        return true
      } catch {
        return false
      }
    })
    const stopReconnect = onReconnect(() => {
      const cfg = useConfigStore.getState().server
      if (!cfg) return
      void useOutboxStore
        .getState()
        .flush(cfg)
        .finally(() => useLikedStore.getState().hydrate(cfg, { force: true }))
      useLibraryStore.getState().refreshAfterReconnect(cfg)
      if (useAuthStore.getState().user) void usePrefsStore.getState().pullFromCloud()
    })
    authCheckRef.current = probeHostLan().finally(() => bootstrapAuth())
    return stopReconnect
  }, [bootstrapAuth])

  // iOS widget: mirror now playing, run its buttons, open NP from a widget tap
  useEffect(() => {
    if (!Capacitor.isNativePlatform()) return
    void initCoverCache().then(() => {
      const cfg = useConfigStore.getState().server
      if (!cfg) return
      const hist = useHistoryStore.getState()
      const queue = usePlayerStore.getState().queue
      void warmFrequentCovers(cfg, [
        ...hist.recentAlbums.map((a) => a.coverArt || a.id),
        ...hist.recentSongs.map((s) => s.coverArt || s.albumId),
        ...queue.map((s) => s.coverArt || s.albumId),
      ])
    })
    void useDownloadsStore.getState().init()
    const stopWidgetSync = startNowPlayingWidgetSync()
    const stopCarPlay = startCarPlayBridge()
    const stopCarPlaySession = startCarPlaySessionSync()
    const urlListener = import('@capacitor/app').then(({ App }) =>
      App.addListener('appUrlOpen', ({ url }) => {
        if (url.startsWith('cirrus://now-playing') && getCurrentSong()) {
          usePlayerStore.getState().setNowPlayingOpen(true)
          return
        }
        // Views first — `cirrus://view/albums` must not be confused with
        // item deep links like `cirrus://album/<id>`.
        const viewMatch = /^cirrus:\/\/view\/([a-zA-Z]+)/.exec(url)
        if (viewMatch) {
          usePlayerStore.getState().setNowPlayingOpen(false)
          useLibraryStore.getState().navigate(viewMatch[1] as ViewId)
          return
        }
        const itemMatch = /^cirrus:\/\/(album|playlist)\/([^/?#]+)/.exec(url)
        const cfg = useConfigStore.getState().server
        if (itemMatch && cfg) {
          usePlayerStore.getState().setNowPlayingOpen(false)
          const id = decodeURIComponent(itemMatch[2])
          const lib = useLibraryStore.getState()
          void (itemMatch[1] === 'album' ? lib.loadAlbum(cfg, id) : lib.loadPlaylist(cfg, id))
        }
      }),
    )
    return () => {
      stopWidgetSync()
      stopCarPlay()
      stopCarPlaySession()
      void urlListener.then((l) => l.remove()).catch(() => {})
    }
  }, [])

  // Apply personalization classes / CSS vars
  useEffect(() => {
    // Cover-driven theme owns accent vars while enabled + a track is loaded
    if (dynamicTheme && document.documentElement.classList.contains('dynamic-theme')) {
      return
    }
    applyAccent(accent)
  }, [accent, dynamicTheme])

  useEffect(() => {
    const root = document.documentElement
    root.classList.toggle('reduce-motion', reduceMotion)
    root.classList.toggle('lively-ui', livelyUi && !reduceMotion)
    root.classList.toggle('dense-lists', denseLists)
  }, [reduceMotion, livelyUi, denseLists])

  useEffect(() => {
    applyCoverBackdrop(coverBlur, coverZoom)
  }, [coverBlur, coverZoom])

  useEffect(() => {
    useEnrichmentStore.getState().setEnabled(enrichmentEnabled)
  }, [enrichmentEnabled])

  // After auth boot: load music server (Cirrus account or local direct config)
  useEffect(() => {
    if (authBooting) return

    if (!direct && !user) {
      revalidateRef.current = false
      resetLocal()
      setBooting(false)
      return
    }

    let cancelled = false
    const revalidate = revalidateRef.current
    ;(async () => {
      if (!revalidate) setBooting(true)
      setBootError(null)
      try {
        if (revalidate) {
          // Same order as a cold boot: host LAN route + account first
          await authCheckRef.current
          if (cancelled) return
        }
        await loadFromAccount({ revalidate })
        const cfg = useConfigStore.getState().server
        if (cfg) {
          await syncServiceWorkerAuth(cfg)
          if (!isOffline()) await probeMusicLan(cfg)
          try {
            if (isOffline()) throw new OfflineError()
            const info = await ping(cfg)
            if (!cancelled) {
              setConnected(true, {
                type: info.type,
                version: info.version,
                serverVersion: info.serverVersion,
              })
            }
          } catch (e) {
            if (!cancelled) {
              if (isNetworkError(e)) {
                // Unreachable, not misconfigured: open the player on the
                // on-device library and reconnect in the background
                markServerUnreachable()
                setConnected(true)
              } else {
                setConnected(false)
                setBootError(e instanceof Error ? e.message : String(e))
              }
            }
          }
        }
      } finally {
        if (!cancelled) {
          revalidateRef.current = false
          setBooting(false)
        }
      }
    })()

    return () => {
      cancelled = true
    }
  }, [user, authBooting, direct, loadFromAccount, resetLocal, setConnected])

  useEffect(() => {
    void syncServiceWorkerAuth(server)
    void syncHostAccessToServiceWorker()
    void probeMusicLan(server)
  }, [server])

  useEffect(() => {
    if (server && connected) {
      const flush = isOffline() ? Promise.resolve() : useOutboxStore.getState().flush(server)
      void flush.finally(() => useLikedStore.getState().hydrate(server))
      // Preload recently-added (and soft-warm other tabs) so menu flicks stay smooth
      warmLibrary(server)
      // Honour start-tab preference once connected
      const start = usePrefsStore.getState().startTab
      const lib = useLibraryStore.getState()
      if (start !== 'home' && lib.view === 'home') {
        lib.navigate(start)
      }    }
  }, [server, connected, warmLibrary])

  // Advertise this player so /remote can control it (iOS + Apple TV)
  useEffect(() => {
    if (!user || !server || !connected || direct) return
    if (isRemotePath() && !isTvShell()) return
    void startPresenceSync()
  }, [user, server, connected, direct])

  // Share the playback queue across signed-in devices (toggleable in Queue)
  useEffect(() => {
    if (!user || !server || !connected || direct) return
    void startQueueSync()
  }, [user, server, connected, direct])

  const tvMode = isTvShell()
  const remoteMode = isRemotePath() && !tvMode
  const appReady = !authBooting && !booting
  const sessionReady = (direct || Boolean(user)) && Boolean(server && connected)
  const needsMusicSetup = (direct || Boolean(user)) && (!server || !connected)

  useEffect(() => {
    document.documentElement.classList.toggle('overlay-open', remoteMode || tvMode)
    document.documentElement.classList.toggle('cirrus-tv', tvMode)
    return () => {
      document.documentElement.classList.remove('overlay-open')
      document.documentElement.classList.remove('cirrus-tv')
    }
  }, [remoteMode, tvMode])

  // Global keyboard shortcuts — full desktop control surface
  useEffect(() => {
    if (!sessionReady) return
    const onKey = (e: KeyboardEvent) => {
      // ⌘K works even while typing (standard palette behavior)
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault()
        setPaletteOpen((v) => !v)
        return
      }
      const t = e.target as HTMLElement | null
      if (
        t &&
        (t.tagName === 'INPUT' ||
          t.tagName === 'TEXTAREA' ||
          t.tagName === 'SELECT' ||
          t.isContentEditable)
      ) {
        return
      }
      const player = usePlayerStore.getState()
      const key = e.key.toLowerCase()
      if (e.code === 'Space') {
        e.preventDefault()
        player.togglePlay()
      } else if (e.code === 'ArrowRight' && (e.metaKey || e.ctrlKey)) {
        e.preventDefault()
        player.next()
      } else if (e.code === 'ArrowLeft' && (e.metaKey || e.ctrlKey)) {
        e.preventDefault()
        player.prev()
      } else if (e.code === 'ArrowRight' && !e.metaKey && !e.ctrlKey && !e.altKey) {
        e.preventDefault()
        window.dispatchEvent(new CustomEvent('cirrus:seek-by', { detail: 10 }))
      } else if (e.code === 'ArrowLeft' && !e.metaKey && !e.ctrlKey && !e.altKey) {
        e.preventDefault()
        window.dispatchEvent(new CustomEvent('cirrus:seek-by', { detail: -10 }))
      } else if (e.key === '/' && !e.metaKey && !e.ctrlKey) {
        e.preventDefault()
        useLibraryStore.getState().navigate('search')
      } else if (key === 's' && !e.metaKey && !e.ctrlKey) {
        player.toggleShuffle()
      } else if (key === 'r' && !e.metaKey && !e.ctrlKey) {
        player.cycleRepeat()
      } else if (key === 'm' && !e.metaKey && !e.ctrlKey) {
        player.toggleMute()
      } else if (key === 'q' && !e.metaKey && !e.ctrlKey) {
        window.dispatchEvent(new Event('cirrus:toggle-queue'))
      } else if (key === 'n' && !e.metaKey && !e.ctrlKey) {
        player.setNowPlayingOpen(!player.nowPlayingOpen)
      } else if (key === 'f' && !e.metaKey && !e.ctrlKey) {
        const song = getCurrentSong()
        const cfg = useConfigStore.getState().server
        if (song && cfg) void useLikedStore.getState().toggle(cfg, song).catch(() => {})
      } else if (key === 'c' && !e.metaKey && !e.ctrlKey) {
        player.clearQueue()
      } else if (key === 'v' && !e.metaKey && !e.ctrlKey) {
        const modes: ('none' | 'bars' | 'wave' | 'aura')[] = ['bars', 'wave', 'aura', 'none']
        const cur = usePrefsStore.getState().visualizerMode
        const nextMode = modes[(modes.indexOf(cur) + 1) % modes.length]
        usePrefsStore.getState().setVisualizerMode(nextMode)
      } else if (e.key === '?') {
        setHelpOpen((v) => !v)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [sessionReady])

  // Browser history: back/forward buttons traverse views like a real web app
  const popNavRef = useRef(false)
  useEffect(() => {
    if (!sessionReady) return
    const lib = useLibraryStore.getState()
    resetHistoryIndex()
    window.history.replaceState({ view: lib.view, param: lib.viewParam, idx: 0 }, '')

    const unsub = useLibraryStore.subscribe((s, prev) => {
      if (s.view === prev.view && s.viewParam === prev.viewParam) return
      if (popNavRef.current) return
      const idx = historyIndex() + 1
      setHistoryIndex(idx)
      window.history.pushState({ view: s.view, param: s.viewParam, idx }, '')
    })

    const onPop = (e: PopStateEvent) => {
      const st = (e.state ?? {}) as { view?: ViewId; param?: string | null; idx?: number }
      if (!st.view) return
      setHistoryIndex(st.idx ?? 0)
      const cfg = useConfigStore.getState().server
      const store = useLibraryStore.getState()
      popNavRef.current = true
      try {
        if (st.view === 'album' && st.param && cfg) void store.loadAlbum(cfg, st.param)
        else if (st.view === 'artist' && st.param && cfg) void store.loadArtist(cfg, st.param)
        else if (st.view === 'playlist' && st.param && cfg) void store.loadPlaylist(cfg, st.param)
        else if (st.view === 'genre' && st.param && cfg) void store.loadGenre(cfg, st.param)
        else store.navigate(st.view)
      } finally {
        window.setTimeout(() => {
          popNavRef.current = false
        }, 0)
      }
    }
    window.addEventListener('popstate', onPop)
    return () => {
      unsub()
      window.removeEventListener('popstate', onPop)
    }
  }, [sessionReady])

  let body: ReactNode

  if (!appReady) {
    body = (
      <div className="boot-screen boot-screen--soft">
        <div className="boot-spinner" />
        <p>Starting Cirrus…</p>
      </div>
    )
  } else if (!direct && !user) {
    // 1) Account gate (Cirrus mode) — or choose direct from Login
    body = (
      <div className={`app-shell app-shell--setup ${showIntro ? 'app-shell--behind-intro' : 'app-enter'}`}>
        <Login />
      </div>
    )
  } else if (needsMusicSetup) {
    // 2) Music server setup
    body = (
      <div className={`app-shell app-shell--setup ${showIntro ? 'app-shell--behind-intro' : 'app-enter'}`}>
        {user && (
          <div className="auth-user-bar">
            Signed in as <strong>{user.username}</strong>
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={() => {
                useAuthStore.getState().logout()
                resetLocal()
              }}
            >
              Sign out
            </button>
          </div>
        )}
        {direct && (
          <div className="auth-user-bar">
            Connecting directly to Navidrome
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={() => {
                setConnectionMode('cirrus')
                void useConfigStore.getState().clearServer()
                useAuthStore.getState().bootstrap()
              }}
            >
              Use Cirrus instead
            </button>
          </div>
        )}
        {bootError && server && (
          <div className="alert alert-error setup-boot-error">
            Could not reconnect to your music server: {bootError}. Update details
            below.
          </div>
        )}
        <Setup initial={server} />
      </div>
    )
  } else if (remoteMode && sessionReady) {
    // Remote now-playing display — controls + lyrics for another device
    body = <RemoteNowPlaying />
  } else if (tvMode && sessionReady) {
    // Apple TV: remote-view stage only; PlayerBar drives native AVPlayer
    body = (
      <div className={`app-shell app-shell--tv ${showIntro ? 'app-shell--behind-intro' : 'app-enter'}`}>
        <PlayerBar />
        <NowPlayingStage embedded onClose={() => {}} />
      </div>
    )
  } else if (sessionReady) {
    // 3) Player shell
    body = (
      <ConnectedShell
        showIntro={showIntro}
        paletteOpen={paletteOpen}
        closePalette={closePalette}
        helpOpen={helpOpen}
        closeHelp={closeHelp}
      />
    )
  } else {
    body = (
      <div className={`app-shell app-shell--setup ${showIntro ? 'app-shell--behind-intro' : 'app-enter'}`}>
        <Login />
      </div>
    )
  }

  return (
    <>
      <div className="aurora" aria-hidden>
        <i className="aurora-blob aurora-a" />
        <i className="aurora-blob aurora-b" />
        <i className="aurora-blob aurora-c" />
        <i className="aurora-blob aurora-d" />
        <i className="aurora-stars" />
        <i className="aurora-grid" />
      </div>
      {!remoteMode && !tvMode && <DynamicCoverBg />}
      {body}
      <ActionSheetHost />
      <Toast />
      {showIntro && !remoteMode && !tvMode && (
        <IntroSplash ready={appReady} onDone={dismissIntro} />
      )}
    </>
  )
}
