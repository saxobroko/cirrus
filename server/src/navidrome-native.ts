/**
 * Bridge to Navidrome's native REST API (/auth/login + /api/playlist).
 *
 * The Subsonic API only exposes smart playlists as read-only track lists; their
 * rules, refresh time and create/edit live behind Navidrome's own API, which
 * needs a JWT from /auth/login rather than Subsonic token auth. The server holds
 * the decrypted music-server credentials, so it logs in and forwards here.
 */
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { z } from 'zod'
import type { ServerConfigStored, UserRecord } from './db.js'

export type Upstream = { base: string; headers: Record<string, string> }

type Deps = {
  authUser: (req: FastifyRequest) => UserRecord | null
  serverConfig: (user: UserRecord) => ServerConfigStored | null
  resolveUpstream: (cfg: ServerConfigStored) => Promise<Upstream>
}

/** Navidrome tokens last 48h by default; re-login well before that */
const TOKEN_TTL_MS = 12 * 60 * 60_000
const tokens = new Map<string, { token: string; at: number }>()

class NavidromeError extends Error {
  constructor(
    message: string,
    readonly status = 502,
  ) {
    super(message)
  }
}

function tokenKey(up: Upstream, cfg: ServerConfigStored) {
  return `${up.base}|${cfg.username}`
}

async function login(up: Upstream, cfg: ServerConfigStored): Promise<string> {
  let res: Response
  try {
    res = await fetch(`${up.base}/auth/login`, {
      method: 'POST',
      headers: { ...up.headers, 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ username: cfg.username, password: cfg.password }),
      redirect: 'manual',
    })
  } catch {
    throw new NavidromeError('Could not reach your music server')
  }
  if (res.status === 404) {
    throw new NavidromeError('Smart playlists need a Navidrome server', 501)
  }
  if (res.status === 401) {
    throw new NavidromeError('Navidrome rejected your username or password', 401)
  }
  if (!res.ok) throw new NavidromeError(`Navidrome login failed (HTTP ${res.status})`)
  const ct = res.headers.get('content-type') || ''
  if (!ct.includes('json')) {
    throw new NavidromeError('Smart playlists need a Navidrome server', 501)
  }
  const body = (await res.json()) as { token?: string }
  if (!body.token) throw new NavidromeError('Smart playlists need a Navidrome server', 501)
  tokens.set(tokenKey(up, cfg), { token: body.token, at: Date.now() })
  return body.token
}

async function ndFetch<T>(
  up: Upstream,
  cfg: ServerConfigStored,
  method: 'GET' | 'POST' | 'PUT' | 'DELETE',
  path: string,
  body?: unknown,
  retried = false,
): Promise<T> {
  const key = tokenKey(up, cfg)
  const cached = tokens.get(key)
  const token =
    cached && Date.now() - cached.at < TOKEN_TTL_MS ? cached.token : await login(up, cfg)

  let res: Response
  try {
    res = await fetch(`${up.base}${path}`, {
      method,
      headers: {
        ...up.headers,
        Accept: 'application/json',
        'X-ND-Authorization': `Bearer ${token}`,
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      redirect: 'manual',
    })
  } catch {
    throw new NavidromeError('Could not reach your music server')
  }

  if (res.status === 401 && !retried) {
    tokens.delete(key)
    return ndFetch<T>(up, cfg, method, path, body, true)
  }
  const refreshed = res.headers.get('x-nd-authorization')
  if (refreshed?.startsWith('Bearer ')) {
    tokens.set(key, { token: refreshed.slice(7), at: Date.now() })
  }

  const text = await res.text()
  if (!res.ok) {
    let msg = text.trim().slice(0, 200)
    try {
      const j = JSON.parse(text) as { error?: string }
      if (j.error) msg = j.error
    } catch {
      /* plain-text error */
    }
    if (res.status === 403) msg = "You don't own this playlist"
    if (res.status === 409) msg = msg || 'This playlist cannot be edited'
    throw new NavidromeError(msg || `Navidrome HTTP ${res.status}`, res.status)
  }
  return (text ? JSON.parse(text) : {}) as T
}

type NdPlaylist = {
  id: string
  name: string
  comment?: string
  duration?: number
  songCount?: number
  ownerName?: string
  ownerId?: string
  public?: boolean
  path?: string
  sync?: boolean
  createdAt?: string
  updatedAt?: string
  rules?: Record<string, unknown> | null
  evaluatedAt?: string | null
}

function isSmart(p: NdPlaylist) {
  return Boolean(p.rules && (p.rules.all || p.rules.any))
}

function toClient(p: NdPlaylist) {
  const smart = isSmart(p)
  return {
    id: p.id,
    name: p.name,
    comment: p.comment || '',
    public: Boolean(p.public),
    owner: p.ownerName || '',
    ownerId: p.ownerId || '',
    songCount: p.songCount ?? 0,
    duration: p.duration ?? 0,
    createdAt: p.createdAt || null,
    updatedAt: p.updatedAt || null,
    smart,
    rules: smart ? p.rules : null,
    evaluatedAt: smart ? p.evaluatedAt || null : null,
    /** Imported from an .m3u/.nsp file and kept in sync with it on scan */
    fileBacked: Boolean(p.path),
    sync: Boolean(p.sync),
  }
}

const rulesSchema = z
  .object({
    all: z.array(z.unknown()).optional(),
    any: z.array(z.unknown()).optional(),
    sort: z.string().max(200).optional(),
    order: z.enum(['asc', 'desc']).optional(),
    limit: z.number().int().min(0).optional(),
    limitPercent: z.number().int().min(0).max(100).optional(),
    refreshDelay: z.string().max(40).optional(),
  })
  .refine((r) => Boolean(r.all?.length) !== Boolean(r.any?.length), {
    message: 'Add at least one rule',
  })

const createSchema = z.object({
  name: z.string().trim().min(1).max(200),
  comment: z.string().max(2000).optional(),
  public: z.boolean().optional(),
  rules: rulesSchema,
})

const updateSchema = z.object({
  name: z.string().trim().min(1).max(200).optional(),
  comment: z.string().max(2000).optional(),
  public: z.boolean().optional(),
  rules: rulesSchema.optional(),
})

export function registerNavidromeRoutes(app: FastifyInstance, deps: Deps) {
  async function context(req: FastifyRequest) {
    const user = deps.authUser(req)
    if (!user) throw new NavidromeError('Unauthorized', 401)
    const cfg = deps.serverConfig(user)
    if (!cfg) throw new NavidromeError('Connect a music server first', 400)
    if (cfg.kind === 'local') {
      throw new NavidromeError('Smart playlists need a Navidrome server', 501)
    }
    return { cfg, up: await deps.resolveUpstream(cfg) }
  }

  const handle =
    <T>(fn: (req: FastifyRequest) => Promise<T>) =>
    async (req: FastifyRequest, reply: import('fastify').FastifyReply) => {
      try {
        return await fn(req)
      } catch (err) {
        if (err instanceof z.ZodError) {
          return reply.code(400).send({ error: err.issues[0]?.message || 'Invalid playlist' })
        }
        const status = err instanceof NavidromeError ? err.status : 500
        const message = err instanceof Error ? err.message : String(err)
        return reply.code(status).send({ error: message })
      }
    }

  app.get(
    '/api/navidrome/playlists',
    handle(async (req) => {
      const { cfg, up } = await context(req)
      const list = await ndFetch<NdPlaylist[]>(
        up,
        cfg,
        'GET',
        '/api/playlist?_start=0&_end=1000&_sort=updatedAt&_order=DESC',
      )
      return { playlists: list.map(toClient) }
    }),
  )

  app.get(
    '/api/navidrome/playlists/:id',
    handle(async (req) => {
      const { cfg, up } = await context(req)
      const { id } = req.params as { id: string }
      const p = await ndFetch<NdPlaylist>(up, cfg, 'GET', `/api/playlist/${encodeURIComponent(id)}`)
      return { playlist: toClient(p) }
    }),
  )

  app.post(
    '/api/navidrome/playlists',
    handle(async (req) => {
      const { cfg, up } = await context(req)
      const body = createSchema.parse(req.body)
      const created = await ndFetch<{ id: string }>(up, cfg, 'POST', '/api/playlist', {
        name: body.name,
        comment: body.comment ?? '',
        public: body.public ?? false,
        rules: body.rules,
      })
      const p = await ndFetch<NdPlaylist>(
        up,
        cfg,
        'GET',
        `/api/playlist/${encodeURIComponent(created.id)}`,
      )
      return { playlist: toClient(p) }
    }),
  )

  app.put(
    '/api/navidrome/playlists/:id',
    handle(async (req) => {
      const { cfg, up } = await context(req)
      const { id } = req.params as { id: string }
      const body = updateSchema.parse(req.body)
      const path = `/api/playlist/${encodeURIComponent(id)}`
      const current = await ndFetch<NdPlaylist>(up, cfg, 'GET', path)
      if (body.rules && !isSmart(current) && (current.songCount ?? 0) > 0) {
        throw new NavidromeError(
          'This is a regular playlist with songs in it — create a new smart playlist instead',
          409,
        )
      }
      // Older Navidrome builds treat PUT as a full record, so send everything back
      await ndFetch(up, cfg, 'PUT', path, {
        id,
        name: body.name ?? current.name,
        comment: body.comment ?? current.comment ?? '',
        public: body.public ?? Boolean(current.public),
        ownerId: current.ownerId,
        rules: body.rules ?? current.rules ?? null,
      })
      const p = await ndFetch<NdPlaylist>(up, cfg, 'GET', path)
      return { playlist: toClient(p) }
    }),
  )
}
