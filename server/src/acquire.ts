import type { FastifyInstance, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { musicbrainzBaseUrl } from './app-settings.js'
import type { UserRecord } from './db.js'

/**
 * Proxy to the NAS "music downloads" dashboard (Lidarr + Soularr + priority
 * worker). It has no auth and only listens on the LAN, so the app always goes
 * through Cirrus rather than talking to it directly.
 */
const BASE = (process.env.CIRRUS_MUSICDASH_URL || '').trim().replace(/\/+$/, '')

type Deps = {
  authUser: (req: FastifyRequest) => UserRecord | null
}

class DashError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message)
  }
}

async function dash<T>(path: string, init?: RequestInit, timeoutMs = 15_000): Promise<T> {
  let res: Response
  try {
    res = await fetch(`${BASE}${path}`, {
      ...init,
      headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(timeoutMs),
    })
  } catch (err) {
    const timedOut = err instanceof Error && err.name === 'TimeoutError'
    throw new DashError(timedOut ? 'Music dashboard timed out' : 'Music dashboard is unreachable', 502)
  }
  const text = await res.text()
  let body: unknown = null
  try {
    body = text ? JSON.parse(text) : null
  } catch {
    /* non-JSON error page */
  }
  if (!res.ok) {
    const msg =
      body && typeof body === 'object' && 'error' in body
        ? String((body as { error: unknown }).error)
        : `Music dashboard returned HTTP ${res.status}`
    throw new DashError(msg, res.status >= 500 ? 502 : res.status)
  }
  return body as T
}

type DashState = {
  ts?: number
  downloads?: unknown[]
  soularr?: { phase?: string; current?: string | null; events?: unknown[] }
  rescue?: unknown
  imports?: unknown[]
  requests?: { items?: unknown[]; worker?: { phase?: string; current?: string | null; events?: unknown[] }; error?: string }
  wanted?: number
}

const searchQuery = z.object({
  kind: z.enum(['song', 'album', 'artist']),
  q: z.string().trim().min(1).max(200),
  artist: z.string().trim().max(200).default(''),
})

const requestBody = z.object({
  kind: z.enum(['album', 'artist']),
  id: z.string().regex(/^[0-9a-f-]{36}$/i),
  label: z.string().trim().min(1).max(300),
  sub: z.string().trim().max(500).default(''),
})

export function registerAcquireRoutes(app: FastifyInstance, { authUser }: Deps) {
  const fail = (reply: { code: (n: number) => { send: (b: unknown) => unknown } }, err: unknown) => {
    const status = err instanceof DashError ? err.status : 502
    return reply.code(status).send({ error: err instanceof Error ? err.message : String(err) })
  }

  app.get('/api/acquire/state', async (req, reply) => {
    if (!authUser(req)) return reply.code(401).send({ error: 'Unauthorized' })
    if (!BASE) return { enabled: false }
    try {
      const s = await dash<DashState>('/api/state')
      const mb = musicbrainzBaseUrl()
      return {
        enabled: true,
        ts: s.ts ?? Date.now() / 1000,
        wanted: s.wanted ?? null,
        musicbrainzUrl: mb || null,
        downloads: (s.downloads ?? []).slice(0, 40),
        soularr: {
          phase: s.soularr?.phase ?? 'idle',
          current: s.soularr?.current ?? null,
          events: (s.soularr?.events ?? []).slice(0, 15),
        },
        imports: (s.imports ?? []).slice(0, 15),
        requests: {
          items: (s.requests?.items ?? []).slice(0, 50),
          worker: s.requests?.worker
            ? {
                phase: s.requests.worker.phase ?? '',
                current: s.requests.worker.current ?? null,
                events: (s.requests.worker.events ?? []).slice(0, 10),
              }
            : null,
          error: s.requests?.error ?? null,
        },
      }
    } catch (err) {
      return fail(reply, err)
    }
  })

  app.get('/api/acquire/search', async (req, reply) => {
    if (!authUser(req)) return reply.code(401).send({ error: 'Unauthorized' })
    if (!BASE) return reply.code(404).send({ error: 'Music requests are not configured' })
    const parsed = searchQuery.safeParse(req.query)
    if (!parsed.success) return reply.code(400).send({ error: 'Invalid search' })
    // Optional LAN MusicBrainz mirror (admin setting / CIRRUS_MUSICBRAINZ_URL).
    // Local solr can be empty/warming after restarts — fall back to public MB.
    const mb = parsed.data.kind === 'song' ? musicbrainzBaseUrl() : ''
    const runSearch = (useMb: boolean) => {
      const q = new URLSearchParams(parsed.data)
      if (useMb && mb) q.set('mb', mb)
      return dash<unknown[]>(`/api/search?${q}`, undefined, 45_000)
    }
    // Album/Artist go through Lidarr's metadata lookup, which intermittently 503s
    const tryMbFirst = Boolean(mb)
    for (let attempt = 0; ; attempt++) {
      const useMb = tryMbFirst && attempt < 3
      try {
        const results = await runSearch(useMb)
        const list = Array.isArray(results) ? results : []
        // Mirror up but index empty/stale → same query on public musicbrainz.org
        if (useMb && list.length === 0 && mb) {
          const publicResults = await runSearch(false)
          return { results: Array.isArray(publicResults) ? publicResults : [] }
        }
        return { results: list }
      } catch (caught) {
        let err = caught
        const msg = err instanceof Error ? err.message : String(err)
        const upstreamBusy = /\b503\b/.test(msg)
        const mirrorFailed =
          useMb && (/\b503\b/.test(msg) || /\b502\b/.test(msg) || /unavailable/i.test(msg))
        if (mirrorFailed) {
          try {
            const publicResults = await runSearch(false)
            return { results: Array.isArray(publicResults) ? publicResults : [] }
          } catch (pubErr) {
            err = pubErr
          }
        }
        if (upstreamBusy && attempt < 2) {
          await new Promise((r) => setTimeout(r, 1500))
          continue
        }
        if (upstreamBusy && tryMbFirst && useMb) {
          try {
            const publicResults = await runSearch(false)
            return { results: Array.isArray(publicResults) ? publicResults : [] }
          } catch {
            /* fall through to 503 */
          }
        }
        if (upstreamBusy) {
          const source = parsed.data.kind === 'song' ? 'MusicBrainz' : "Lidarr's catalogue"
          return reply.code(503).send({
            error: `${source} is busy right now. Try again in a minute${
              parsed.data.kind === 'song' ? '' : ', or search on the Song tab'
            }.`,
          })
        }
        return fail(reply, err)
      }
    }
  })

  app.post('/api/acquire/request', async (req, reply) => {
    const user = authUser(req)
    if (!user) return reply.code(401).send({ error: 'Unauthorized' })
    if (!BASE) return reply.code(404).send({ error: 'Music requests are not configured' })
    const parsed = requestBody.safeParse(req.body)
    if (!parsed.success) return reply.code(400).send({ error: 'Invalid request' })
    try {
      const result = await dash<unknown>('/api/request', {
        method: 'POST',
        body: JSON.stringify(parsed.data),
      })
      req.log.info({ user: user.username, kind: parsed.data.kind, label: parsed.data.label }, 'music request')
      return { status: 'ok', result }
    } catch (err) {
      return fail(reply, err)
    }
  })
}
