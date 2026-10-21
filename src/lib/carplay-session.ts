/**
 * Mirror the signed-in music session into the App Group so native CarPlay
 * can browse/play after a cold launch without WKWebView.
 *
 * Always store a public (WAN) base separately from LAN — the car is almost
 * never on the home network, so preferring LAN was why cold-start browse died.
 */
import { Capacitor, registerPlugin } from '@capacitor/core'
import { getToken } from '../api/account'
import { musicDirectHeaders, nativeMediaHeaders } from '../api/subsonic'
import type { ServerConfig } from '../api/types'
import { isLocalLibrary } from '../api/types'
import { getApiBase, getHostAccessHeaders, getStoredApiBase } from './api-base'
import { shouldUseServerProxy } from './cloudflare'
import { activeHostLanBase, activeMusicLanUrl } from './lan-route'
import { useConfigStore } from '../stores/config'

interface CarPlayPlugin {
  syncSession(opts: {
    apiBase: string
    apiBaseLan?: string | null
    accessToken?: string | null
    hostHeaders: Record<string, string>
    musicHeaders: Record<string, string>
    useProxy: boolean
    server: {
      url: string
      lanUrl?: string
      username: string
      password: string
      legacyAuth: boolean
      kind: string
    } | null
  }): Promise<void>
  diagnostics(): Promise<CarPlayDiagnosticsSnapshot>
  probe(): Promise<{ ok: boolean; message: string }>
}

export type CarPlayDiagnosticsSnapshot = {
  sceneConnected: boolean
  webReady: boolean
  hasSession: boolean
  session?: {
    kind: string
    useProxy: boolean
    apiBase: string
    apiBaseLan: string
    serverUrl: string
    serverLanUrl: string
    username: string
    hasPassword: boolean
    hasToken: boolean
    legacyAuth: boolean
    roots: string[]
    updatedAt: string
  }
  audio: {
    sampleRate: number
    ioBufferDuration: number
    category: string
    outputs: { type: string; name: string }[]
  }
  player: { playing: boolean; position: number; duration: number; songId: string }
  lastBrowseOk?: boolean | null
  lastBrowseAt?: string | null
  lastError?: string | null
  lastPlayer?: string | null
  lastRoute?: string | null
  events: { at: string; kind: string; detail: string }[]
}

const CarPlay = registerPlugin<CarPlayPlugin>('CarPlay')

function snapshot(server: ServerConfig | null) {
  if (!server) {
    return {
      apiBase: getStoredApiBase() || getApiBase() || '',
      apiBaseLan: activeHostLanBase() || null,
      accessToken: getToken(),
      hostHeaders: getHostAccessHeaders(),
      musicHeaders: {} as Record<string, string>,
      useProxy: false,
      server: null as null,
    }
  }
  const local = isLocalLibrary(server)
  const lanMusic = activeMusicLanUrl(server)
  const useProxy = !local && !lanMusic && shouldUseServerProxy(server.cloudflare)
  // Public first: stored/build API base, or the music server's public URL.
  // Do NOT put the live LAN base here — car won't reach it.
  let apiBase = (getStoredApiBase() || '').replace(/\/+$/, '')
  if (!apiBase && !local) {
    apiBase = (server.url || '').replace(/\/+$/, '')
  }
  if (!apiBase) {
    // Last resort (still better than clearing the session)
    apiBase = (getApiBase() || server.url || '').replace(/\/+$/, '')
  }
  const apiBaseLan = (activeHostLanBase() || '').replace(/\/+$/, '') || null
  return {
    apiBase,
    apiBaseLan,
    accessToken: getToken(),
    hostHeaders: getHostAccessHeaders(),
    musicHeaders: useProxy || local ? nativeMediaHeaders(server) : musicDirectHeaders(server),
    useProxy,
    server: {
      url: server.url,
      lanUrl: server.lanUrl || lanMusic || undefined,
      username: server.username,
      password: server.password,
      legacyAuth: Boolean(server.legacyAuth),
      kind: local ? 'local' : (server.kind ?? 'external'),
    },
  }
}

export function syncCarPlaySession(server?: ServerConfig | null): void {
  if (Capacitor.getPlatform() !== 'ios') return
  const cfg = server === undefined ? useConfigStore.getState().server : server
  void CarPlay.syncSession(snapshot(cfg)).catch(() => {})
}

export async function fetchCarPlayDiagnostics(): Promise<CarPlayDiagnosticsSnapshot | null> {
  if (Capacitor.getPlatform() !== 'ios') return null
  try {
    return await CarPlay.diagnostics()
  } catch {
    return null
  }
}

export async function probeCarPlaySession(): Promise<{ ok: boolean; message: string }> {
  if (Capacitor.getPlatform() !== 'ios') {
    return { ok: false, message: 'iOS only' }
  }
  try {
    return await CarPlay.probe()
  } catch (err) {
    return { ok: false, message: err instanceof Error ? err.message : String(err) }
  }
}

/** Keep App Group session fresh while the phone app is alive. */
export function startCarPlaySessionSync(): () => void {
  if (Capacitor.getPlatform() !== 'ios') return () => {}
  syncCarPlaySession()
  return useConfigStore.subscribe((s, prev) => {
    if (s.server === prev.server) return
    syncCarPlaySession(s.server)
  })
}
