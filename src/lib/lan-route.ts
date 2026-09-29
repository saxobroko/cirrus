/**
 * LAN-first routing with WAN fallback.
 *
 * Both the Cirrus host and the music server can have an optional LAN URL
 * (e.g. http://192.168.2.203:4533) alongside their public URL. We probe the LAN
 * URL with a short timeout; while it answers, traffic goes there directly —
 * for Navidrome that also skips Cloudflare Access and the Cirrus proxy.
 * Re-probed on resume / network change / periodically, and dropped to WAN as
 * soon as a LAN request fails.
 */

import { create } from 'zustand'
import { CapacitorHttp } from '@capacitor/core'
import type { ServerConfig } from '../api/types'
import { isLocalLibrary } from '../api/types'
import { isNativeShell } from './api-base'

export type Route = 'lan' | 'wan'

const HOST_LAN_KEY = 'cirrus-api-base-lan'
const PROBE_TIMEOUT_MS = 1500
const RECHECK_INTERVAL_MS = 60_000

interface LanRouteState {
  host: Route
  /** LAN music URL that last answered the probe ('' = WAN) */
  musicLanUrl: string
}

export const useLanRouteStore = create<LanRouteState>(() => ({
  host: 'wan',
  musicLanUrl: '',
}))

function clean(url: string | undefined | null): string {
  return (url || '').trim().replace(/\/+$/, '')
}

export function getHostLanBase(): string {
  try {
    return clean(localStorage.getItem(HOST_LAN_KEY))
  } catch {
    return ''
  }
}

export function setHostLanBase(url: string) {
  const cleaned = clean(url)
  if (cleaned) localStorage.setItem(HOST_LAN_KEY, cleaned)
  else localStorage.removeItem(HOST_LAN_KEY)
  useLanRouteStore.setState({ host: 'wan' })
}

/** LAN Cirrus base while it is reachable, else '' */
export function activeHostLanBase(): string {
  if (useLanRouteStore.getState().host !== 'lan') return ''
  return getHostLanBase()
}

/** LAN music server URL while it is reachable for this config, else '' */
export function activeMusicLanUrl(config: ServerConfig | null | undefined): string {
  if (!config || isLocalLibrary(config)) return ''
  const lan = clean(config.lanUrl)
  if (!lan) return ''
  return useLanRouteStore.getState().musicLanUrl === lan ? lan : ''
}

/** Music requests are going over the LAN (built-in library rides the host route) */
export function musicOnLan(config: ServerConfig | null | undefined): boolean {
  if (!config) return false
  if (isLocalLibrary(config)) return Boolean(activeHostLanBase())
  return Boolean(activeMusicLanUrl(config))
}

/** http:// from an https page is blocked as mixed content (web only) */
function blockedAsMixedContent(url: string): boolean {
  if (isNativeShell()) return false
  try {
    return window.location.protocol === 'https:' && url.startsWith('http:')
  } catch {
    return false
  }
}

async function probe(url: string, looksRight: (body: string) => boolean): Promise<boolean> {
  if (blockedAsMixedContent(url)) return false
  try {
    if (isNativeShell()) {
      const res = await CapacitorHttp.request({
        url,
        method: 'GET',
        responseType: 'text',
        connectTimeout: PROBE_TIMEOUT_MS,
        readTimeout: PROBE_TIMEOUT_MS,
      })
      const body = typeof res.data === 'string' ? res.data : JSON.stringify(res.data ?? '')
      return res.status > 0 && res.status < 500 && looksRight(body)
    }
    const ctrl = new AbortController()
    const timer = window.setTimeout(() => ctrl.abort(), PROBE_TIMEOUT_MS)
    try {
      const res = await fetch(url, {
        method: 'GET',
        mode: 'cors',
        credentials: 'omit',
        cache: 'no-store',
        signal: ctrl.signal,
      })
      return res.status < 500 && looksRight(await res.text())
    } finally {
      window.clearTimeout(timer)
    }
  } catch {
    return false
  }
}

export async function probeHostLan(): Promise<Route> {
  const lan = getHostLanBase()
  const ok = lan ? await probe(`${lan}/api/health`, (b) => b.includes('"ok"')) : false
  const host: Route = ok ? 'lan' : 'wan'
  if (useLanRouteStore.getState().host !== host) {
    console.info(`[cirrus] Cirrus host route → ${host}${ok ? ` (${lan})` : ''}`)
    useLanRouteStore.setState({ host })
  }
  return host
}

export async function probeMusicLan(config: ServerConfig | null | undefined): Promise<Route> {
  const lan = config && !isLocalLibrary(config) ? clean(config.lanUrl) : ''
  // Unauthenticated ping still returns a subsonic-response envelope (error 10)
  const ok = lan
    ? await probe(`${lan}/rest/ping.view?f=json`, (b) => b.includes('subsonic-response'))
    : false
  const musicLanUrl = ok ? lan : ''
  if (useLanRouteStore.getState().musicLanUrl !== musicLanUrl) {
    console.info(`[cirrus] Music server route → ${ok ? `lan (${lan})` : 'wan'}`)
    useLanRouteStore.setState({ musicLanUrl })
  }
  return ok ? 'lan' : 'wan'
}

let currentConfig: () => ServerConfig | null = () => null
let inflight: Promise<void> | null = null

/** Re-probe both routes (deduped while a probe is running) */
export function recheckLanRoutes(): Promise<void> {
  if (!inflight) {
    inflight = Promise.all([probeHostLan(), probeMusicLan(currentConfig())])
      .then(() => undefined)
      .finally(() => {
        inflight = null
      })
  }
  return inflight
}

/** A request to a LAN URL failed at the network level — fall back now */
export function reportLanFailure(kind: 'host' | 'music') {
  const s = useLanRouteStore.getState()
  if (kind === 'host' && s.host === 'lan') useLanRouteStore.setState({ host: 'wan' })
  if (kind === 'music' && s.musicLanUrl) useLanRouteStore.setState({ musicLanUrl: '' })
}

let watching = false

/** Keep routes fresh across resume, network changes, and time */
export function startLanRouteWatch(getConfig: () => ServerConfig | null) {
  currentConfig = getConfig
  if (watching) return
  watching = true

  const recheck = () => void recheckLanRoutes()
  window.addEventListener('online', recheck)
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') recheck()
  })
  window.setInterval(() => {
    if (document.visibilityState === 'visible') recheck()
  }, RECHECK_INTERVAL_MS)

  if (isNativeShell()) {
    void import('@capacitor/app')
      .then(({ App }) =>
        App.addListener('appStateChange', ({ isActive }) => {
          if (isActive) recheck()
        }),
      )
      .catch(() => {})
  }
}
