/**
 * Resolve the Cirrus backend origin + optional Cloudflare Access headers
 * for when the *Cirrus host itself* sits behind Zero Trust.
 *
 * Architecture reminder:
 * - Ideal: only Navidrome is behind Access; Cirrus is public (or LAN) and
 *   holds service tokens server-side to talk to Navidrome.
 * - If Cirrus is also behind Access (common self-host setup), the native app
 *   must send CF-Access-Client-Id / Secret on every request — same pattern we
 *   use for Navidrome, but applied to the Cirrus host.
 */

import { Capacitor } from '@capacitor/core'
import type { CloudflareConfig } from '../api/types'
import { buildCloudflareHeaders, isCloudflareEnabled } from './cloudflare'
import { activeHostLanBase } from './lan-route'
import { isTvShell } from './tv-shell'

const STORAGE_KEY = 'cirrus-api-base'
const CF_STORAGE_KEY = 'cirrus-host-cf'

export type CirrusHostCf = Pick<
  CloudflareConfig,
  'mode' | 'clientId' | 'clientSecret' | 'jwt' | 'customHeaders'
>

export function isNativeShell(): boolean {
  if (isTvShell()) return true
  try {
    if (Capacitor.isNativePlatform()) return true
  } catch {
    /* ignore */
  }
  try {
    const proto = window.location.protocol
    return proto === 'capacitor:' || proto === 'ionic:' || proto === 'file:'
  } catch {
    return false
  }
}

export function getStoredApiBase(): string {
  try {
    return (localStorage.getItem(STORAGE_KEY) || '').trim().replace(/\/+$/, '')
  } catch {
    return ''
  }
}

export function setStoredApiBase(url: string) {
  const cleaned = url.trim().replace(/\/+$/, '')
  if (!cleaned) {
    localStorage.removeItem(STORAGE_KEY)
    return
  }
  localStorage.setItem(STORAGE_KEY, cleaned)
}

export function getHostCloudflare(): CirrusHostCf {
  try {
    const raw = localStorage.getItem(CF_STORAGE_KEY)
    if (!raw) {
      return {
        mode: 'none',
        clientId: '',
        clientSecret: '',
        jwt: '',
        customHeaders: {},
      }
    }
    const parsed = JSON.parse(raw) as Partial<CirrusHostCf>
    return {
      mode: parsed.mode ?? 'none',
      clientId: parsed.clientId ?? '',
      clientSecret: parsed.clientSecret ?? '',
      jwt: parsed.jwt ?? '',
      customHeaders: parsed.customHeaders ?? {},
    }
  } catch {
    return {
      mode: 'none',
      clientId: '',
      clientSecret: '',
      jwt: '',
      customHeaders: {},
    }
  }
}

export function setHostCloudflare(cf: CirrusHostCf) {
  localStorage.setItem(
    CF_STORAGE_KEY,
    JSON.stringify({
      mode: cf.mode,
      clientId: (cf.clientId || '').trim(),
      clientSecret: (cf.clientSecret || '').trim(),
      jwt: (cf.jwt || '').trim(),
      customHeaders: cf.customHeaders || {},
    }),
  )
}

/** Headers to pass Cloudflare Access protecting the Cirrus host */
export function getHostAccessHeaders(): Record<string, string> {
  const cf = getHostCloudflare()
  if (!isCloudflareEnabled(cf as CloudflareConfig)) return {}
  return buildCloudflareHeaders(cf as CloudflareConfig)
}

/** Build-time default (e.g. VITE_API_URL=https://cirrus.example.com) */
export function getBuildApiBase(): string {
  try {
    const env = (import.meta as ImportMeta & { env?: { VITE_API_URL?: string } })
      .env?.VITE_API_URL
    return (env || '').trim().replace(/\/+$/, '')
  } catch {
    return ''
  }
}

/**
 * Origin for `/api/*` calls. Empty string means "same origin" (browser).
 * Prefers the LAN host while it is reachable.
 */
export function getApiBase(): string {
  const lan = activeHostLanBase()
  if (lan) return lan
  const stored = getStoredApiBase()
  if (stored) return stored
  const built = getBuildApiBase()
  if (built) return built
  return ''
}

/** Whether the native app still needs the user to enter a Cirrus server URL */
export function needsApiBaseSetup(): boolean {
  if (!isNativeShell()) return false
  // Direct Navidrome mode never needs a Cirrus host
  try {
    if (localStorage.getItem('cirrus-connection-mode') === 'direct') return false
  } catch {
    /* ignore */
  }
  return !getApiBase()
}

/** Join base + path safely (`/api/foo`) */
export function apiUrl(path: string): string {
  const base = getApiBase()
  const p = path.startsWith('/') ? path : `/${path}`
  if (!base) {
    if (isNativeShell()) {
      console.warn('[cirrus] apiUrl called without API base on native shell', p)
    }
    return p
  }
  return `${base}${p}`
}

/**
 * Parse a user-entered Cirrus host without relying on WebKit's cryptic
 * `new URL` TypeError ("The string did not match the expected pattern").
 */
export function validateApiBaseUrl(raw: string): string {
  let s = (raw || '').trim()
  s = s
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .replace(/[‐‑‒–—―]/g, '-')
    .replace(/\s+/g, '')

  if (!s) {
    throw new Error(
      'Enter your Cirrus server URL, e.g. https://cirrus.example.com',
    )
  }

  if (!/^https?:\/\//i.test(s)) {
    s = `https://${s}`
  }

  const m = /^(https?):\/\/([^/?#]+)(\/[^?#]*)?/i.exec(s)
  if (!m) {
    throw new Error(
      'Invalid Cirrus URL. Example: https://cirrus.example.com (include https://)',
    )
  }
  const protocol = m[1].toLowerCase()
  const host = m[2]
  let path = m[3] || ''
  if (path === '/') path = ''

  const hostname = host.split(':')[0] || ''
  if (!hostname || host.includes(' ')) {
    throw new Error(
      'Invalid host. Examples: http://192.168.1.20:9180 or https://cirrus.example.com',
    )
  }
  if (hostname === 'localhost' || hostname === '127.0.0.1') {
    console.warn(
      '[cirrus] Using localhost — a physical iPhone cannot reach your Mac this way. Prefer LAN IP.',
    )
  }

  return `${protocol}://${host}${path}`.replace(/\/+$/, '')
}

/** Detect Cloudflare Access HTML challenge / login page */
export function looksLikeCloudflareAccess(res: Response, bodyText?: string): boolean {
  if (res.status === 302 || res.status === 401 || res.status === 403) {
    const mitigated = res.headers.get('cf-mitigated')
    if (mitigated) return true
  }
  if (!bodyText) return false
  const t = bodyText.slice(0, 800).toLowerCase()
  return (
    t.includes('cloudflareaccess.com') ||
    t.includes('cf-access') ||
    t.includes('attention required') ||
    (t.includes('<!doctype html') && t.includes('cloudflare'))
  )
}

export const CF_ACCESS_HELP =
  'Cloudflare Zero Trust is blocking Cirrus. Either: (1) recommended — remove Access from the Cirrus hostname and only protect Navidrome (Cirrus uses a service token server-side), or (2) add a Service Token policy for Cirrus and paste Client ID + Secret below.'

/** Humanize WebKit / Zod / CF cryptic errors */
export function humanizeAuthError(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err)
  const lower = msg.toLowerCase()
  if (
    lower.includes('did not match the expected pattern') ||
    lower.includes('pattern')
  ) {
    return (
      'Something looked invalid to the browser (often a bad URL or username). ' +
      'Use a plain username (letters/numbers only) and a full Cirrus URL like https://your-host.com'
    )
  }
  if (
    lower.includes('cloudflare') ||
    lower.includes('zero trust') ||
    lower.includes('cf-access')
  ) {
    return msg
  }
  if (
    lower.includes('failed to fetch') ||
    lower.includes('load failed') ||
    lower.includes('networkerror')
  ) {
    return (
      'Could not reach Cirrus. If the host is behind Cloudflare Access, enable “Cirrus is behind Zero Trust” ' +
      'and paste a Service Token. Also avoid localhost on a physical phone.'
    )
  }
  return msg
}
