/**
 * HTTP client for the Cirrus API host.
 *
 * Why this exists:
 * - Browser/WKWebView `fetch` cannot put CF-Access-* headers on CORS preflight
 *   OPTIONS requests. Cloudflare Access then blocks the OPTIONS → "failed to fetch".
 * - On Capacitor, we enable CapacitorHttp (native stack) so every request — including
 *   ones with CF-Access-Client-Id/Secret — goes out without a browser preflight.
 * - Always attach stored Cirrus-host Access headers when configured.
 */

import { Capacitor, CapacitorHttp, type HttpOptions, type HttpResponse } from '@capacitor/core'
import { getHostAccessHeaders, isNativeShell } from './api-base'

export type CirrusFetchInit = RequestInit & {
  /** Skip attaching host CF Access headers (rare) */
  skipHostAccess?: boolean
  /** Native CapacitorHttp timeouts (ms). Browser fetch uses AbortSignal.timeout when set. */
  connectTimeoutMs?: number
  readTimeoutMs?: number
}

function headersToRecord(init?: HeadersInit): Record<string, string> {
  const out: Record<string, string> = {}
  if (!init) return out
  if (init instanceof Headers) {
    init.forEach((v, k) => {
      out[k] = v
    })
  } else if (Array.isArray(init)) {
    for (const [k, v] of init) out[k] = v
  } else {
    Object.assign(out, init)
  }
  return out
}

function mergeHostHeaders(
  init?: HeadersInit,
  skipHostAccess?: boolean,
): Record<string, string> {
  const base = headersToRecord(init)
  if (skipHostAccess) return base
  return { ...getHostAccessHeaders(), ...base }
}

/** Build a Response-like object from CapacitorHttp result */
function capacitorToResponse(res: HttpResponse): Response {
  const headerObj: Record<string, string> = {}
  for (const [k, v] of Object.entries(res.headers || {})) {
    if (v != null) headerObj[k] = String(v)
  }
  // Capacitor returns parsed JSON when content-type is json; normalize to text body
  let body: string
  if (typeof res.data === 'string') {
    body = res.data
  } else if (res.data == null) {
    body = ''
  } else {
    body = JSON.stringify(res.data)
  }
  return new Response(body, {
    status: res.status,
    statusText: res.status >= 200 && res.status < 300 ? 'OK' : 'Error',
    headers: headerObj,
  })
}

/** The server took too long to answer; resending would only double its work */
export class RequestTimeoutError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'RequestTimeoutError'
  }
}

function isTimeout(err: unknown): boolean {
  const e = err as { message?: string; name?: string } | null
  return e?.name === 'TimeoutError' || /time(d)?[\s-]?out/i.test(e?.message ?? '')
}

/**
 * Fetch against the Cirrus host (or any URL), attaching host Access headers.
 * On native, prefers CapacitorHttp so CF service tokens work past Zero Trust.
 */
export async function cirrusFetch(
  url: string,
  init: CirrusFetchInit = {},
): Promise<Response> {
  const { skipHostAccess, connectTimeoutMs, readTimeoutMs, ...rest } = init
  const headers = mergeHostHeaders(rest.headers, skipHostAccess)
  const method = (rest.method || 'GET').toUpperCase()
  const connectTimeout = connectTimeoutMs ?? 30_000
  const readTimeout = readTimeoutMs ?? 60_000

  // Native: use CapacitorHttp — no CORS preflight, headers always sent
  if (isNativeShell()) {
    try {
      const opts: HttpOptions = {
        url,
        method,
        headers,
        responseType: 'text',
        // iOS uses connectTimeout as the whole request timeout and ignores readTimeout
        connectTimeout:
          readTimeoutMs != null && Capacitor.getPlatform() === 'ios'
            ? Math.max(connectTimeout, readTimeoutMs)
            : connectTimeout,
        readTimeout,
        // Surface CF Access 302 instead of following to login HTML
        disableRedirects: rest.redirect === 'manual' || rest.redirect == null,
      }
      if (rest.body != null && method !== 'GET' && method !== 'HEAD') {
        opts.data =
          typeof rest.body === 'string' ? rest.body : String(rest.body)
      }
      const res = await CapacitorHttp.request(opts)
      return capacitorToResponse(res)
    } catch (err) {
      if (isTimeout(err)) {
        throw new RequestTimeoutError(err instanceof Error ? err.message : 'Request timed out')
      }
      // Fall through to window.fetch if plugin unavailable (e.g. web preview)
      console.warn('[cirrus] CapacitorHttp failed, falling back to fetch', err)
    }
  }

  const signal =
    rest.signal ??
    (readTimeoutMs != null ? AbortSignal.timeout(readTimeoutMs) : undefined)

  return fetch(url, {
    ...rest,
    method,
    headers,
    signal,
    // CF Access + Bearer; cookies not useful cross-origin from capacitor://
    credentials: rest.credentials ?? 'omit',
    mode: rest.mode ?? 'cors',
    redirect: rest.redirect ?? 'manual',
  })
}
