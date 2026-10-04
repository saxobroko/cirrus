import { getToken } from '../api/account'
import { useAuthStore, loadCachedUser } from '../stores/auth'
import {
  loadCachedAccountServer,
  loadCachedServerInfo,
  loadLocalServer,
  useConfigStore,
} from '../stores/config'
import { needsApiBaseSetup } from './api-base'
import { isDirectMode } from './connection-mode'

/**
 * Returning launch: open straight into the last session (account + music
 * server) instead of holding the splash for the host/LAN/ping round trips.
 * App boot then re-checks everything in the background and falls back to
 * login / setup if the session turns out to be invalid.
 */
function hydrateCachedSession(): boolean {
  const direct = isDirectMode()
  const server = direct ? loadLocalServer() : loadCachedAccountServer()
  if (!server) return false
  if (direct) {
    useAuthStore.setState({ user: null, token: null, booting: false })
  } else {
    const token = getToken()
    const user = token ? loadCachedUser() : null
    if (!user || needsApiBaseSetup()) return false
    useAuthStore.setState({ user, token, booting: false })
  }
  useConfigStore.setState({ server, connected: true, serverInfo: loadCachedServerInfo() })
  return true
}

export const warmStart = hydrateCachedSession()
