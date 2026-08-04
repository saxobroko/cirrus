import type { CloudflareConfig, ServerConfig } from '../api/types'
import {
  buildCloudflareHeaders,
  buildSwAuthPayload,
  isCloudflareEnabled,
} from './cloudflare'
import {
  getApiBase,
  getHostCloudflare,
  isNativeShell,
} from './api-base'

const SW_PATH = '/sw.js'

export async function registerServiceWorker(): Promise<ServiceWorkerRegistration | null> {
  // Capacitor iOS WKWebView: SW support is limited; still try on web/PWA
  if (!('serviceWorker' in navigator)) return null
  if (isNativeShell()) {
    // Prefer not registering SW in native shell — media uses absolute Cirrus URLs
    // and host CF headers are attached via fetch for API; native audio may still need
    // host CF which SW won't handle in WKWebView reliably.
    return null
  }
  try {
    const reg = await navigator.serviceWorker.register(SW_PATH, { scope: '/' })
    await navigator.serviceWorker.ready
    return reg
  } catch (err) {
    console.warn('[cirrus] Service worker registration failed:', err)
    return null
  }
}

function postToSw(message: unknown) {
  if (!('serviceWorker' in navigator)) return
  const controller = navigator.serviceWorker.controller
  if (controller) controller.postMessage(message)
  void navigator.serviceWorker.ready.then((reg) => {
    if (reg.active) reg.active.postMessage(message)
  })
}

/** Push music-server Zero Trust credentials into the service worker. */
export async function syncServiceWorkerAuth(config: ServerConfig | null): Promise<void> {
  if (!('serviceWorker' in navigator)) return

  if (!config || !isCloudflareEnabled(config.cloudflare)) {
    postToSw({ type: 'CLEAR_AUTH' })
  } else {
    const { headers, cookies } = buildSwAuthPayload(config.cloudflare)
    postToSw({
      type: 'SET_MUSIC_AUTH',
      payload: {
        origin: normalizeOrigin(config.url),
        headers,
        cookies,
      },
    })
    // legacy key for older SW
    postToSw({
      type: 'SET_AUTH',
      payload: {
        origin: normalizeOrigin(config.url),
        headers,
        cookies,
      },
    })
  }

  // Also push Cirrus-host Access headers (when Cirrus itself is behind CF)
  await syncHostAccessToServiceWorker()
}

/** Inject CF headers for the Cirrus host (API + /api/proxy media) when Access protects it */
export async function syncHostAccessToServiceWorker(): Promise<void> {
  if (!('serviceWorker' in navigator)) return
  const base = getApiBase()
  const cf = getHostCloudflare()
  if (!base || !isCloudflareEnabled(cf as CloudflareConfig)) {
    postToSw({ type: 'CLEAR_HOST_AUTH' })
    return
  }
  const headers = buildCloudflareHeaders(cf as CloudflareConfig)
  postToSw({
    type: 'SET_HOST_AUTH',
    payload: {
      origin: normalizeOrigin(base),
      headers,
      cookies: '',
    },
  })
}

function normalizeOrigin(url: string): string {
  try {
    return new URL(url).origin
  } catch {
    return url.replace(/\/+$/, '')
  }
}

export function cloudflareModeLabel(mode: CloudflareConfig['mode']): string {
  switch (mode) {
    case 'service-token':
      return 'Service Token'
    case 'jwt':
      return 'Access JWT'
    case 'custom':
      return 'Custom Headers'
    default:
      return 'None'
  }
}
