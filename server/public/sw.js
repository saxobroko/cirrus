/**
 * Cirrus service worker
 * - Caches the app shell for offline open (PWA / home-screen)
 * - Injects CF Access headers for:
 *   a) music-server origin (direct streams when not using proxy)
 *   b) Cirrus host origin (when Cirrus itself is behind Zero Trust — incl. /api/proxy media)
 */

// Bump on every release — activates immediately and purges old shells,
// otherwise installed PWAs can keep serving a stale app forever.
const SHELL_CACHE = 'cirrus-shell-v6'
/** Cover art thumbs — separate so shell purge doesn't thrash album grids */
const COVER_CACHE = 'cirrus-covers-v2'
const COVER_CACHE_MAX = 400
const SHELL_URLS = [
  '/',
  '/index.html',
  '/manifest.webmanifest',
  '/favicon.svg',
  '/icon-192.png',
  '/icon-512.png',
  '/apple-touch-icon.png',
]

/**
 * @type {{
 *   music: { origin: string, headers: Record<string, string>, cookies: string } | null,
 *   host: { origin: string, headers: Record<string, string>, cookies: string } | null,
 * }}
 */
let auth = { music: null, host: null }

self.addEventListener('install', (event) => {
  self.skipWaiting()
  event.waitUntil(
    caches.open(SHELL_CACHE).then((cache) => cache.addAll(SHELL_URLS).catch(() => {})),
  )
})

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys()
      const keep = new Set([SHELL_CACHE, COVER_CACHE])
      await Promise.all(keys.filter((k) => !keep.has(k)).map((k) => caches.delete(k)))
      await self.clients.claim()
    })(),
  )
})

self.addEventListener('message', (event) => {
  const data = event.data
  if (!data || typeof data !== 'object') return

  if (data.type === 'SET_AUTH') {
    // Legacy: music-server only
    auth.music = data.payload
  } else if (data.type === 'SET_MUSIC_AUTH') {
    auth.music = data.payload
  } else if (data.type === 'SET_HOST_AUTH') {
    auth.host = data.payload
  } else if (data.type === 'CLEAR_AUTH') {
    auth.music = null
  } else if (data.type === 'CLEAR_HOST_AUTH') {
    auth.host = null
  } else if (data.type === 'PING') {
    event.source?.postMessage({
      type: 'PONG',
      hasAuth: Boolean(auth.music || auth.host),
    })
  }
})

function matchAuth(request) {
  try {
    const u = new URL(request.url)
    if (auth.host?.origin && u.origin === auth.host.origin) {
      // Include /api/proxy media through Cirrus when host is behind Access
      return auth.host
    }
    if (auth.music?.origin && u.origin === auth.music.origin) {
      // Direct music-server origin (no proxy)
      if (u.pathname.startsWith('/api/')) return null
      return auth.music
    }
  } catch {
    /* ignore */
  }
  return null
}

function isSameOriginShell(request) {
  try {
    const u = new URL(request.url)
    if (u.origin !== self.location.origin) return false
    if (u.pathname.startsWith('/api/')) return false
    return request.method === 'GET'
  } catch {
    return false
  }
}

function withAuth(request, payload) {
  const headers = new Headers()
  const allow = ['accept', 'range', 'if-range', 'if-modified-since', 'if-none-match']
  for (const [k, v] of request.headers.entries()) {
    if (allow.includes(k.toLowerCase())) headers.set(k, v)
  }
  if (payload?.headers) {
    for (const [k, v] of Object.entries(payload.headers)) {
      if (v) headers.set(k, String(v).trim())
    }
  }
  return new Request(request.url, {
    method: request.method,
    headers,
    mode: 'cors',
    credentials: 'omit',
    redirect: 'follow',
    cache: request.cache,
  })
}

/** Cover art URLs (direct Subsonic or /api/proxy getCoverArt) */
function isCoverArtRequest(request) {
  try {
    return new URL(request.url).pathname.toLowerCase().includes('getcoverart')
  } catch {
    return false
  }
}

async function trimCoverCache(cache) {
  const keys = await cache.keys()
  if (keys.length <= COVER_CACHE_MAX) return
  const drop = keys.length - COVER_CACHE_MAX
  for (let i = 0; i < drop; i++) {
    await cache.delete(keys[i])
  }
}

/**
 * Cache-first covers: grids re-request the same thumbs constantly.
 * After the first load, album grids should feel instant.
 */
async function coverArtResponse(request, fetchFn) {
  const cache = await caches.open(COVER_CACHE)
  const cached = await cache.match(request)
  if (cached) return cached
  const res = await fetchFn()
  if (res && res.ok && request.method === 'GET') {
    void cache.put(request, res.clone()).then(() => trimCoverCache(cache))
  }
  return res
}

self.addEventListener('fetch', (event) => {
  const { request } = event

  if (request.method === 'GET' || request.method === 'HEAD') {
    // Same-origin cover art (local library /rest or /api/proxy)
    if (isCoverArtRequest(request) && !matchAuth(request)) {
      event.respondWith(
        coverArtResponse(request, () => fetch(request)).catch(
          () => new Response('Cover failed', { status: 502 }),
        ),
      )
      return
    }

    const payload = matchAuth(request)
    if (payload) {
      event.respondWith(
        (async () => {
          try {
            const doFetch = () => fetch(withAuth(request, payload))
            if (isCoverArtRequest(request)) {
              return await coverArtResponse(request, doFetch)
            }
            return await doFetch()
          } catch (err) {
            console.error('[cirrus-sw] inject fetch failed', err)
            try {
              return await fetch(request)
            } catch {
              return new Response(JSON.stringify({ error: 'Media load failed' }), {
                status: 502,
                headers: { 'Content-Type': 'application/json' },
              })
            }
          }
        })(),
      )
      return
    }
  }

  if (isSameOriginShell(request) && request.mode === 'navigate') {
    event.respondWith(
      (async () => {
        try {
          const res = await fetch(request)
          const cache = await caches.open(SHELL_CACHE)
          cache.put('/', res.clone())
          return res
        } catch {
          const cached = (await caches.match('/')) || (await caches.match('/index.html'))
          return (
            cached ||
            new Response('Cirrus is offline', {
              status: 503,
              headers: { 'Content-Type': 'text/plain' },
            })
          )
        }
      })(),
    )
    return
  }

  if (
    isSameOriginShell(request) &&
    /\.(js|css|png|svg|webmanifest|woff2?)$/i.test(new URL(request.url).pathname)
  ) {
    event.respondWith(
      (async () => {
        const cached = await caches.match(request)
        if (cached) return cached
        try {
          const res = await fetch(request)
          if (res.ok) {
            const cache = await caches.open(SHELL_CACHE)
            cache.put(request, res.clone())
          }
          return res
        } catch {
          return (
            (await caches.match(request)) ||
            new Response('Offline', { status: 503 })
          )
        }
      })(),
    )
  }
})
