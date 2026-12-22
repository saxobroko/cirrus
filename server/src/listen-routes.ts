import type { FastifyInstance, FastifyRequest } from 'fastify'
import { z } from 'zod'
import type { UserRecord } from './db.js'
import {
  activityCounts,
  fromLbListen,
  fromSpotifyRow,
  insertFeedback,
  insertListens,
  listenHistory,
  listenSummary,
  playingNowAsLb,
  recentListens,
  setPlayingNow,
  syncFromListenBrainz,
  syncIsStale,
  topStats,
  type ListenInput,
} from './listens.js'

type Deps = {
  authUser: (req: FastifyRequest) => UserRecord | null
}

/** Synced Stats-page username (prefs sync), unless the request names one */
function lbUserFor(user: UserRecord, override?: unknown): string {
  if (typeof override === 'string' && override.trim()) return override.trim()
  const v = user.preferences?.listenbrainzUser
  return typeof v === 'string' ? v.trim() : ''
}

function kickSync(user: UserRecord, lbUser: string) {
  if (!lbUser || !syncIsStale(user.id)) return
  syncFromListenBrainz(user.id, lbUser).catch((err: unknown) => {
    console.warn('[listens] ListenBrainz sync failed', err instanceof Error ? err.message : err)
  })
}

const rangeQuery = z.object({
  from: z.coerce.number().int().min(0).default(0),
  to: z.coerce.number().int().positive().optional(),
  count: z.coerce.number().int().min(1).max(500).default(25),
})

export function registerListenRoutes(app: FastifyInstance, { authUser }: Deps) {
  app.get('/api/listens/summary', async (req, reply) => {
    const user = authUser(req)
    if (!user) return reply.code(401).send({ error: 'Unauthorized' })
    const lbUser = lbUserFor(user, (req.query as { lbUser?: string }).lbUser)
    kickSync(user, lbUser)
    return { ...listenSummary(user.id), listenbrainzUser: lbUser || null }
  })

  app.get('/api/listens/recent', async (req, reply) => {
    const user = authUser(req)
    if (!user) return reply.code(401).send({ error: 'Unauthorized' })
    const q = z
      .object({
        count: z.coerce.number().int().min(1).max(1000).default(25),
        max_ts: z.coerce.number().int().positive().optional(),
      })
      .parse(req.query)
    return { payload: { listens: recentListens(user.id, q.count, q.max_ts) } }
  })

  app.get('/api/listens/history', async (req, reply) => {
    const user = authUser(req)
    if (!user) return reply.code(401).send({ error: 'Unauthorized' })
    const q = z
      .object({
        count: z.coerce.number().int().min(1).max(200).default(50),
        cursor: z.string().max(40).optional(),
        from: z.coerce.number().int().min(0).optional(),
        to: z.coerce.number().int().positive().optional(),
        q: z.string().max(200).optional(),
        source: z.enum(['cirrus', 'import', 'listenbrainz', 'spotify']).optional(),
      })
      .parse(req.query)
    return listenHistory(user.id, q)
  })

  app.get('/api/listens/playing-now', async (req, reply) => {
    const user = authUser(req)
    if (!user) return reply.code(401).send({ error: 'Unauthorized' })
    const now = playingNowAsLb(user.id)
    return { payload: { listens: now ? [now] : [] } }
  })

  app.get<{ Params: { kind: string } }>('/api/listens/stats/:kind', async (req, reply) => {
    const user = authUser(req)
    if (!user) return reply.code(401).send({ error: 'Unauthorized' })
    const kind = req.params.kind
    if (kind !== 'artists' && kind !== 'releases' && kind !== 'recordings') {
      return reply.code(404).send({ error: 'Unknown stats kind' })
    }
    const q = rangeQuery.parse(req.query)
    // Open-ended (all time) gets a fixed bound so every visit shares one cache entry
    const to = q.to ?? Number.MAX_SAFE_INTEGER
    return topStats(user.id, kind, q.from, to, q.count)
  })

  /** `edges` = comma-separated unix seconds; returns one count per interval */
  app.get('/api/listens/activity', async (req, reply) => {
    const user = authUser(req)
    if (!user) return reply.code(401).send({ error: 'Unauthorized' })
    const raw = String((req.query as { edges?: string }).edges || '')
    const edges = raw
      .split(',')
      .map(Number)
      .filter((n) => Number.isFinite(n))
    if (edges.length < 2 || edges.length > 400) {
      return reply.code(400).send({ error: 'Provide 2–400 ascending edges' })
    }
    return { counts: activityCounts(user.id, edges) }
  })

  /**
   * ListenBrainz submit-listens shape: `single` (a Cirrus play), `playing_now`,
   * `import` (export batches — also accepts raw export lines), or `spotify`
   * (raw Spotify Extended Streaming History rows; skips, podcasts and incognito are dropped).
   */
  app.post(
    '/api/listens/submit',
    { bodyLimit: 16 * 1024 * 1024 },
    async (req, reply) => {
      const user = authUser(req)
      if (!user) return reply.code(401).send({ error: 'Unauthorized' })
      const parsed = z
        .object({
          listen_type: z.enum(['single', 'playing_now', 'import', 'spotify']),
          payload: z.array(z.unknown()).max(10_000),
        })
        .safeParse(req.body)
      if (!parsed.success) return reply.code(400).send({ error: 'Invalid listens payload' })
      const { listen_type, payload } = parsed.data

      if (listen_type === 'playing_now') {
        const first = payload[0] as Record<string, unknown> | undefined
        // playing_now has no listened_at — stamp it so the shared parser accepts it
        const listen = first ? fromLbListen({ ...first, listened_at: Date.now() / 1000 }) : null
        setPlayingNow(user.id, listen)
        return { status: 'ok' }
      }

      const parse = listen_type === 'spotify' ? fromSpotifyRow : fromLbListen
      const listens = payload.map(parse).filter((l): l is ListenInput => l !== null)
      const source =
        listen_type === 'spotify' ? 'spotify' : listen_type === 'import' ? 'import' : 'cirrus'
      const result = insertListens(user.id, listens, source)
      if (listen_type === 'single') setPlayingNow(user.id, null)
      return { status: 'ok', ...result, invalid: payload.length - listens.length }
    },
  )

  /** ListenBrainz export feedback.jsonl lines (loves/hates) */
  app.post('/api/listens/feedback', { bodyLimit: 8 * 1024 * 1024 }, async (req, reply) => {
    const user = authUser(req)
    if (!user) return reply.code(401).send({ error: 'Unauthorized' })
    const parsed = z
      .object({
        payload: z
          .array(
            z.object({
              score: z.number().int().min(-1).max(1),
              created: z.number(),
              recording_mbid: z.string().nullish(),
              recording_msid: z.string().nullish(),
            }),
          )
          .max(50_000),
      })
      .safeParse(req.body)
    if (!parsed.success) return reply.code(400).send({ error: 'Invalid feedback payload' })
    const stored = insertFeedback(
      user.id,
      parsed.data.payload.map((f) => ({
        score: f.score,
        created: Math.floor(f.created),
        recordingMbid: f.recording_mbid,
        recordingMsid: f.recording_msid,
      })),
    )
    return { status: 'ok', stored }
  })

  /** Pull listens newer than what's stored from the public ListenBrainz API */
  app.post('/api/listens/sync', async (req, reply) => {
    const user = authUser(req)
    if (!user) return reply.code(401).send({ error: 'Unauthorized' })
    const lbUser = lbUserFor(user, (req.body as { lbUser?: string } | undefined)?.lbUser)
    if (!lbUser) return reply.code(400).send({ error: 'Set a ListenBrainz username first' })
    try {
      const result = await syncFromListenBrainz(user.id, lbUser)
      return { status: 'ok', ...result }
    } catch (err) {
      return reply.code(502).send({ error: err instanceof Error ? err.message : String(err) })
    }
  })
}
