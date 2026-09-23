import { create } from 'zustand'
import type { ServerConfig } from '../api/types'
import { defaultServerConfig } from '../api/types'
import {
  deleteServerConfig,
  fetchServerConfig,
  saveServerConfig,
} from '../api/account'
import { isDirectMode } from '../lib/connection-mode'
import { syncServiceWorkerAuth } from '../lib/sw-bridge'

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

interface ConfigState {
  server: ServerConfig | null
  connected: boolean
  serverInfo: { type?: string; version?: string; serverVersion?: string } | null
  /** Load music server (Cirrus account or local direct config) */
  loadFromAccount: () => Promise<void>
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

  loadFromAccount: async () => {
    if (isDirectMode()) {
      const server = loadLocalServer()
      set({ server, connected: false, serverInfo: null })
      await syncServiceWorkerAuth(server)
      return
    }
    try {
      const { server } = await fetchServerConfig()
      set({ server, connected: false, serverInfo: null })
      await syncServiceWorkerAuth(server)
    } catch {
      set({ server: null, connected: false, serverInfo: null })
      await syncServiceWorkerAuth(null)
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
    set({ server: null, connected: false, serverInfo: null })
    await syncServiceWorkerAuth(null)
  },

  setConnected: (connected, info) =>
    set({ connected, serverInfo: info ?? get().serverInfo }),

  resetLocal: () => {
    if (isDirectMode()) {
      // Keep stored credentials so reconnect works after soft reset;
      // full disconnect uses clearServer().
    }
    set({ server: null, connected: false, serverInfo: null })
    void syncServiceWorkerAuth(null)
  },
}))

export { defaultServerConfig, loadLocalServer, saveLocalServer }
