import type { CloudflareConfig } from '../api/types'

/**
 * Build HTTP headers required to pass Cloudflare Zero Trust Access.
 *
 * Modes:
 * - service-token: CF-Access-Client-Id + CF-Access-Client-Secret (recommended for clients)
 * - jwt: CF_Authorization cookie + Cf-Access-Jwt-Assertion header
 * - custom: arbitrary headers
 * - none: no Access headers
 */
export function buildCloudflareHeaders(cf: CloudflareConfig): Record<string, string> {
  const headers: Record<string, string> = {}

  if (cf.mode === 'service-token') {
    // Trim — copy/paste often includes trailing newlines that break Access
    const id = cf.clientId?.trim()
    const secret = cf.clientSecret?.trim()
    if (id) headers['CF-Access-Client-Id'] = id
    if (secret) headers['CF-Access-Client-Secret'] = secret
  }

  if (cf.mode === 'jwt' && cf.jwt) {
    headers['Cf-Access-Jwt-Assertion'] = cf.jwt.trim()
  }

  if (cf.mode === 'custom' || Object.keys(cf.customHeaders).length > 0) {
    for (const [k, v] of Object.entries(cf.customHeaders)) {
      if (k && v) headers[k.trim()] = v.trim()
    }
  }

  // Always allow custom headers as additive when not in pure "none"
  if (cf.mode !== 'none' && cf.mode !== 'custom') {
    for (const [k, v] of Object.entries(cf.customHeaders)) {
      if (k && v) headers[k.trim()] = v.trim()
    }
  }

  return headers
}

/**
 * When Zero Trust is enabled, route Subsonic traffic through the Cirrus API
 * proxy so CF service tokens are applied server-side (reliable for audio/cover).
 * Direct Navidrome mode has no Cirrus proxy — attach headers client-side instead.
 */
export function shouldUseServerProxy(cf: CloudflareConfig): boolean {
  try {
    if (localStorage.getItem('cirrus-connection-mode') === 'direct') return false
  } catch {
    /* ignore */
  }
  return isCloudflareEnabled(cf)
}

/** Headers + cookie string payload for the service worker */
export function buildSwAuthPayload(cf: CloudflareConfig): {
  headers: Record<string, string>
  cookies: string
} {
  const headers = buildCloudflareHeaders(cf)
  let cookies = ''

  if (cf.mode === 'jwt' && cf.jwt) {
    cookies = `CF_Authorization=${cf.jwt}`
  }

  return { headers, cookies }
}

export function isCloudflareEnabled(cf: CloudflareConfig): boolean {
  if (cf.mode === 'none') return false
  if (cf.mode === 'service-token') return Boolean(cf.clientId && cf.clientSecret)
  if (cf.mode === 'jwt') return Boolean(cf.jwt)
  if (cf.mode === 'custom') return Object.keys(cf.customHeaders).length > 0
  return false
}
