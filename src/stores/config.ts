import { create } from 'zustand'
import type { ServerConfig } from '../api/types'
import { defaultServerConfig } from '../api/types'
import {
  deleteServerConfig,
  fetchServerConfig,
  saveServerConfig,
} from '../api/account'
import { isDirectMode } from '../lib/connection-mode'
import { sameJson } from '../lib/same-json'
import { syncServiceWorkerAuth } from '../lib/sw-bridge'
import {
  isNetworkError,
  isOffline,
  markServerUnreachable,
  OfflineError,
} from '../lib/network'

const LOCAL_SERVER_KEY = 'cirrus-direct-server'

function loadLocalServer(): ServerConfig | null {
  try {
    const raw = localStorage.getItem(LOCAL_SERVER_KEY)
    if (!raw) return null
    const parsed = JSON.parse(raw) as ServerConfig
    if (!parsed?.url || !parsed?.username) return null
    return parsed
  } catch {
    return null
  }
}

function saveLocalServer(server: ServerConfig | null) {
  try {
    if (!server) {
      localStorage.removeItem(LOCAL_SERVER_KEY)
      return
    }
    localStorage.setItem(LOCAL_SERVER_KEY, JSON.stringify(server))
  } catch {
    /* ignore */
  }
}

/** Last server config fetched from the Cirrus account, for offline launches */
const CACHED_ACCOUNT_SERVER_KEY = 'cirrus-cached-account-server'

function loadCachedAccountServer(): ServerConfig | null {
  try {
    const raw = localStorage.getItem(CACHED_ACCOUNT_SERVER_KEY)
    return raw ? (JSON.parse(raw) as ServerConfig) : null
  } catch {
    return null
  }
}

function saveCachedAccountServer(server: ServerConfig | null) {
  try {
    if (server) localStorage.setItem(CACHED_ACCOUNT_SERVER_KEY, JSON.stringify(server))
    else localStorage.removeItem(CACHED_ACCOUNT_SERVER_KEY)
  } catch {
    /* ignore */
  }
}

type ServerInfo = { type?: string; version?: string; serverVersion?: string }

const CACHED_SERVER_INFO_KEY = 'cirrus-cached-server-info'

function loadCachedServerInfo(): ServerInfo | null {
  try {
    const raw = localStorage.getItem(CACHED_SERVER_INFO_KEY)
    return raw ? (JSON.parse(raw) as ServerInfo) : null
  } catch {
    return null
  }
}

function saveCachedServerInfo(info: ServerInfo) {
  try {
    localStorage.setItem(CACHED_SERVER_INFO_KEY, JSON.stringify(info))
  } catch {
    /* ignore */
  }
}

function sameServer(a: ServerConfig | null, b: ServerConfig | null): boolean {
  return sameJson(a, b)
}

interface ConfigState {
  server: ServerConfig | null
  connected: boolean
  serverInfo: ServerInfo | null
  /**
   * Load music server (Cirrus account or local direct config). With
   * `revalidate`, the cached session is already on screen: keep it connected
   * and only swap the config if the account's copy changed.
   */
  loadFromAccount: (opts?: { revalidate?: boolean }) => Promise<void>
  setServer: (server: ServerConfig) => Promise<void>
  clearServer: () => Promise<void>
  setConnected: (
    connected: boolean,
    info?: ConfigState['serverInfo'],
  ) => void
  /** Clear in-memory only (on logout) — also clears local direct config */
  resetLocal: () => void
}

export const useConfigStore = create<ConfigState>((set, get) => ({
  server: null,
  connected: false,
  serverInfo: null,

  loadFromAccount: async ({ revalidate = false } = {}) => {
    const apply = async (server: ServerConfig | null) => {
      if (revalidate && server && sameServer(get().server, server)) return
      if (revalidate && server) set({ server })
      else set({ server, connected: false, serverInfo: null })
      await syncServiceWorkerAuth(server)
    }
    if (isDirectMode()) {
      await apply(loadLocalServer())
      return
    }
    const cached = loadCachedAccountServer()
    try {
      if (cached && isOffline()) throw new OfflineError()
      const { server } = await fetchServerConfig()
      saveCachedAccountServer(server)
      await apply(server)
    } catch (err) {
      // Cirrus host unreachable — keep going with the last config we saw so the
      // offline library and downloads still work
      const fallback = cached && isNetworkError(err) ? cached : null
      if (fallback) markServerUnreachable()
      await apply(fallback)
    }
  },

  setServer: async (server) => {
    if (isDirectMode()) {
      saveLocalServer(server)
      set({ server, connected: false, serverInfo: null })
      await syncServiceWorkerAuth(server)
      return
    }
    const { server: saved } = await saveServerConfig(server)
    saveCachedAccountServer(saved)
    set({ server: saved, connected: false, serverInfo: null })
    await syncServiceWorkerAuth(saved)
  },

  clearServer: async () => {
    if (isDirectMode()) {
      saveLocalServer(null)
    } else {
      try {
        await deleteServerConfig()
      } catch {
        /* ignore */
      }
    }
    saveCachedAccountServer(null)
    set({ server: null, connected: false, serverInfo: null })
    await syncServiceWorkerAuth(null)
  },

  setConnected: (connected, info) => {
    if (info) saveCachedServerInfo(info)
    set({ connected, serverInfo: info ?? get().serverInfo })
  },

  resetLocal: () => {
    // Direct mode keeps stored credentials so reconnect works after a soft
    // reset; full disconnect uses clearServer(). A signed-out account must not
    // leave its music server behind for the next offline launch.
    if (!isDirectMode()) saveCachedAccountServer(null)
    set({ server: null, connected: false, serverInfo: null })
    void syncServiceWorkerAuth(null)
  },
}))

export {
  defaultServerConfig,
  loadCachedAccountServer,
  loadCachedServerInfo,
  loadLocalServer,
  saveLocalServer,
}
