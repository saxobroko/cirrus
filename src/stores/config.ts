import { create } from 'zustand'
import type { ServerConfig } from '../api/types'
import { defaultServerConfig } from '../api/types'
import {
  deleteServerConfig,
  fetchServerConfig,
  saveServerConfig,
} from '../api/account'
import { syncServiceWorkerAuth } from '../lib/sw-bridge'

interface ConfigState {
  server: ServerConfig | null
  connected: boolean
  serverInfo: { type?: string; version?: string; serverVersion?: string } | null
  /** Load this account's music server from Cirrus backend */
  loadFromAccount: () => Promise<void>
  setServer: (server: ServerConfig) => Promise<void>
  clearServer: () => Promise<void>
  setConnected: (
    connected: boolean,
    info?: ConfigState['serverInfo'],
  ) => void
  /** Clear in-memory only (on logout) */
  resetLocal: () => void
}

export const useConfigStore = create<ConfigState>((set, get) => ({
  server: null,
  connected: false,
  serverInfo: null,

  loadFromAccount: async () => {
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
    const { server: saved } = await saveServerConfig(server)
    set({ server: saved, connected: false, serverInfo: null })
    await syncServiceWorkerAuth(saved)
  },

  clearServer: async () => {
    try {
      await deleteServerConfig()
    } catch {
      /* ignore */
    }
    set({ server: null, connected: false, serverInfo: null })
    await syncServiceWorkerAuth(null)
  },

  setConnected: (connected, info) =>
    set({ connected, serverInfo: info ?? get().serverInfo }),

  resetLocal: () => {
    set({ server: null, connected: false, serverInfo: null })
    void syncServiceWorkerAuth(null)
  },
}))

export { defaultServerConfig }
