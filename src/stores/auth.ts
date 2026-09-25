import { create } from 'zustand'
import {
  type AccountUser,
  getToken,
  health as apiHealth,
  login as apiLogin,
  logout as apiLogout,
  me,
  register as apiRegister,
} from '../api/account'
import { needsApiBaseSetup } from '../lib/api-base'
import { isDirectMode } from '../lib/connection-mode'
import { usePrefsStore } from './prefs'

interface AuthState {
  user: AccountUser | null
  token: string | null
  booting: boolean
  /** Public self-signup or first-user bootstrap allowed */
  allowRegister: boolean
  /** Empty instance — first account becomes admin */
  bootstrapMode: boolean
  setUser: (user: AccountUser | null) => void
  bootstrap: () => Promise<void>
  login: (username: string, password: string) => Promise<void>
  register: (username: string, password: string) => Promise<void>
  logout: () => void
}

export const useAuthStore = create<AuthState>((set) => ({
  user: null,
  token: getToken(),
  booting: true,
  allowRegister: false,
  bootstrapMode: false,

  setUser: (user) => set({ user }),

  bootstrap: async () => {
    try {
      // Direct Navidrome — no Cirrus account session
      if (isDirectMode()) {
        set({
          user: null,
          token: null,
          booting: false,
          allowRegister: false,
          bootstrapMode: false,
        })
        return
      }

      // Native app with no Cirrus host yet — skip health, show login with URL field
      if (needsApiBaseSetup()) {
        set({
          user: null,
          token: null,
          booting: false,
          allowRegister: false,
          bootstrapMode: false,
        })
        return
      }

      // Use account API so host CF Access headers + native HTTP apply
      const h = await apiHealth().catch(() => ({
        allowRegister: false as boolean,
        bootstrap: false as boolean,
      }))
      set({
        allowRegister: Boolean(h.allowRegister),
        bootstrapMode: Boolean(h.bootstrap),
      })

      const token = getToken()
      if (!token) {
        set({ user: null, token: null, booting: false })
        return
      }
      const { user } = await me()
      set({ user, token, booting: false })
      void usePrefsStore.getState().pullFromCloud()
    } catch {
      apiLogout()
      set({ user: null, token: null, booting: false })
    }
  },

  login: async (username, password) => {
    const { token, user } = await apiLogin(username, password)
    set({ token, user })
    void usePrefsStore.getState().pullFromCloud()
  },

  register: async (username, password) => {
    const { token, user } = await apiRegister(username, password)
    set({ token, user })
    void usePrefsStore.getState().pushToCloud()
  },

  logout: () => {
    apiLogout()
    set({ user: null, token: null })
  },
}))
