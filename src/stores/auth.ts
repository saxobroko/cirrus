import { create } from 'zustand'
import { sameJson } from '../lib/same-json'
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
import {
  isNetworkError,
  markServerUnreachable,
  NetworkError,
  OfflineError,
  useNetworkStore,
} from '../lib/network'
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

export const useAuthStore = create<AuthState>((set, get) => ({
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

      const token = getToken()
      const cached = token ? loadCachedUser() : null
      if (cached && !useNetworkStore.getState().deviceOnline) {
        throw new OfflineError()
      }

      // Use account API so host CF Access headers + native HTTP apply
      const healthP = apiHealth()
        .then((h) =>
          set({
            allowRegister: Boolean(h.allowRegister),
            bootstrapMode: Boolean(h.bootstrap),
          }),
        )
        .catch(() => {})
      if (!token) {
        await healthP
        set({ user: null, token: null, booting: false })
        return
      }
      // With a remembered account, don't hold the splash for a full connect
      // timeout when the host is unreachable (LAN-only server away from home)
      const { user } = cached
        ? await Promise.race([
            me(),
            new Promise<never>((_, reject) =>
              setTimeout(() => reject(new NetworkError('Cirrus host timed out')), 8000),
            ),
          ])
        : await me()
      saveCachedUser(user)
      set({ user: sameUser(get().user, user), token, booting: false })
      void usePrefsStore.getState().pullFromCloud()
    } catch (err) {
      // Cirrus host unreachable (offline, away from home) — stay signed in with
      // the last known account so downloads and the cached library still open
      const cached = getToken() ? loadCachedUser() : null
      if (cached && isNetworkError(err)) {
        markServerUnreachable()
        set({ user: sameUser(get().user, cached), token: getToken(), booting: false })
        return
      }
      apiLogout()
      saveCachedUser(null)
      set({ user: null, token: null, booting: false })
    }
  },

  login: async (username, password) => {
    const { token, user } = await apiLogin(username, password)
    saveCachedUser(user)
    set({ token, user })
    void usePrefsStore.getState().pullFromCloud()
  },

  register: async (username, password) => {
    const { token, user } = await apiRegister(username, password)
    saveCachedUser(user)
    set({ token, user })
    void usePrefsStore.getState().pushToCloud()
  },

  logout: () => {
    apiLogout()
    saveCachedUser(null)
    set({ user: null, token: null })
  },
}))

/** Keep the current object when unchanged so a background re-check doesn't re-run boot effects */
function sameUser(prev: AccountUser | null, next: AccountUser): AccountUser {
  return prev && sameJson(prev, next) ? prev : next
}

const CACHED_USER_KEY = 'cirrus-cached-user'

export function loadCachedUser(): AccountUser | null {
  try {
    const raw = localStorage.getItem(CACHED_USER_KEY)
    return raw ? (JSON.parse(raw) as AccountUser) : null
  } catch {
    return null
  }
}

function saveCachedUser(user: AccountUser | null) {
  try {
    if (user) localStorage.setItem(CACHED_USER_KEY, JSON.stringify(user))
    else localStorage.removeItem(CACHED_USER_KEY)
  } catch {
    /* ignore */
  }
}
