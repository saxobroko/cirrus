/**
 * Recommendation routes. Scoring lives in recommend-model.ts and runs on a
 * worker thread so a full-library pass never stalls the rest of the API.
 */
import { createHash, randomBytes } from 'node:crypto'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { z } from 'zod'
import type { ServerConfigStored, UserRecord } from './db.js'
import { listensVersion } from './listens.js'
import type { Upstream } from './navidrome-native.js'
import type { CatalogSong, Recommendation } from './recommend-model.js'
import { patchWorkerRating, runMixJob, type MixJob, type MixResult } from './recommend-pool.js'
import { ensureSoundIndex, loadSoundFeatures, refreshSoundIndex, soundIndexStatus } from './sound.js'

// ── Library catalogue from the music server ──

const CATALOG_FRESH_MS = 30 * 60_000
const PAGE = 500
const PARALLEL_PAGES = 4

type CatalogEntry = { at: number; songs: CatalogSong[]; loading: Promise<CatalogSong[]> | null }
const catalogs = new Map<string, CatalogEntry>()

function subsonicAuth(cfg: ServerConfigStored): Record<string, string> {
  if (cfg.legacyAuth) {
    return { u: cfg.username, p: `enc:${Buffer.from(cfg.password).toString('hex')}` }
  }
  const s = randomBytes(6).toString('hex')
  return { u: cfg.username, t: createHash('md5').update(cfg.password + s).digest('hex'), s }
}

async function searchPage(up: Upstream, cfg: ServerConfigStored, offset: number) {
  const u = new URL(`${up.base}/rest/search3.view`)
  const params = {
    ...subsonicAuth(cfg),
    v: '1.16.1',
    c: 'Cirrus',
    f: 'json',
    // Navidrome lists everything for an empty quoted query
    query: '""',
    songCount: String(PAGE),
    songOffset: String(offset),
    albumCount: '0',
    artistCount: '0',
  }
  for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v)
  const res = await fetch(u, { headers: up.headers, signal: AbortSignal.timeout(30_000) })
  if (!res.ok) throw new Error(`Music server returned ${res.status}`)
  const body = (await res.json()) as {
    'subsonic-response'?: {
      status?: string
      error?: { message?: string }
      searchResult3?: { song?: CatalogSong[] }
    }
  }
  const r = body['subsonic-response']
  if (r?.status !== 'ok') throw new Error(r?.error?.message || 'Library search failed')
  return r.searchResult3?.song ?? []
}

async function fetchCatalog(up: Upstream, cfg: ServerConfigStored): Promise<CatalogSong[]> {
  const songs: CatalogSong[] = []
  for (let offset = 0; ; offset += PAGE * PARALLEL_PAGES) {
    const pages = await Promise.all(
      Array.from({ length: PARALLEL_PAGES }, (_, i) => searchPage(up, cfg, offset + i * PAGE)),
    )
    for (const p of pages) songs.push(...p)
    if (pages.some((p) => p.length < PAGE)) break
  }
  const seen = new Set<string>()
  return songs.filter((s) => s?.id && !seen.has(s.id) && seen.add(s.id))
}

/** Cached library; a stale copy is served while a fresh one loads */
async function catalogFor(
  key: string,
  up: Upstream,
  cfg: ServerConfigStored,
  force: boolean,
): Promise<CatalogSong[]> {
  let entry = catalogs.get(key)
  const load = () => {
    const e = entry ?? { at: 0, songs: [], loading: null }
    catalogs.set(key, e)
    e.loading ??= fetchCatalog(up, cfg)
      .then((songs) => {
        e.songs = songs
        e.at = Date.now()
        return songs
      })
      .finally(() => {
        e.loading = null
      })
    entry = e
    return e.loading
  }
  if (!entry?.songs.length) return load()
  if (force || Date.now() - entry.at > CATALOG_FRESH_MS) {
    const pending = load()
    if (force) return pending
    pending.catch(() => {})
  }
  return entry.songs
}

/**
 * Ratings saved from Cirrus land in the cached catalogue straight away; ones made
 * in other clients arrive with the next background refresh.
 */
function patchRating(userId: string, songId: string, rating: number) {
  for (const [key, entry] of catalogs) {
    if (!key.startsWith(`${userId}|`)) continue
    const i = entry.songs.findIndex((s) => s.id === songId)
    if (i < 0) continue
    const next: CatalogSong = { ...entry.songs[i], userRating: rating }
    if (!rating) delete next.userRating
    entry.songs[i] = next
    patchWorkerRating(key, songId, rating)
  }
}

// ── Routes ──

type Deps = {
  authUser: (req: FastifyRequest) => UserRecord | null
  serverConfig: (user: UserRecord) => ServerConfigStored | null
  resolveUpstream: (cfg: ServerConfigStored) => Promise<Upstream>
}

function packPicks(picks: Recommendation[]) {
  return {
    songs: picks.map((p) => p.song),
    reasons: Object.fromEntries(picks.map((p) => [p.song.id, p.reason])),
    bpm: Object.fromEntries(picks.filter((p) => p.bpm).map((p) => [p.song.id, Math.round(p.bpm!)])),
  }
}

/** Scoring a big library is expensive — cache mixes briefly; daily sticks for the UTC day */
const MIX_CACHE_MS = 8 * 60_000
const mixResponseCache = new Map<string, { at: number; day: number; body: unknown }>()

function utcDayNum(ms = Date.now()) {
  const d = new Date(ms)
  return d.getUTCFullYear() * 10_000 + (d.getUTCMonth() + 1) * 100 + d.getUTCDate()
}

function cachedMix(key: string, daily: boolean, refresh: boolean): unknown | null {
  if (refresh) return null
  const hit = mixResponseCache.get(key)
  if (!hit) return null
  if (daily) return hit.day === utcDayNum() ? hit.body : null
  return Date.now() - hit.at < MIX_CACHE_MS ? hit.body : null
}

function storeMix(key: string, body: unknown) {
  mixResponseCache.set(key, { at: Date.now(), day: utcDayNum(), body })
}

const inflightMixes = new Map<string, Promise<unknown>>()

class ContextError extends Error {}

/** Build a mix once per cache key; concurrent callers share the same job */
async function mixFor(
  deps: Deps,
  user: UserRecord,
  cfg: ServerConfigStored,
  cacheKey: string,
  job: MixJob,
  refresh: boolean,
  shape: (r: MixResult) => Record<string, unknown>,
): Promise<unknown> {
  const hit = cachedMix(cacheKey, job.kind !== 'mix', refresh)
  if (hit) return hit
  const running = inflightMixes.get(cacheKey)
  if (running) return running
  const pending = (async () => {
    const key = `${user.id}|${cfg.url}|${cfg.username}`
    const soundKey = cfg.url.replace(/\/+$/, '')
    let up: Upstream
    let catalog: CatalogSong[]
    try {
      up = await deps.resolveUpstream(cfg)
      catalog = await catalogFor(key, up, cfg, refresh)
    } catch (err) {
      throw new ContextError(err instanceof Error ? err.message : String(err))
    }
    const sound = await loadSoundFeatures(soundKey)
    const { result, soundQueue } = await runMixJob(
      { key, userId: user.id, historyVersion: listensVersion(user.id), catalog, sound },
      job,
    )
    if (soundQueue) ensureSoundIndex(soundKey, up, cfg, soundQueue)
    else refreshSoundIndex(soundKey, up, cfg)
    const body = {
      status: result.enoughSignal ? 'ok' : 'needsRatings',
      ...shape(result),
      profile: { ...result.profile, librarySize: catalog.length },
      analysis: soundIndexStatus(soundKey, catalog.length),
      generatedAt: Date.now(),
    }
    storeMix(cacheKey, body)
    return body
  })().finally(() => inflightMixes.delete(cacheKey))
  inflightMixes.set(cacheKey, pending)
  return pending
}

function packMixes(r: MixResult) {
  return {
    mixes: r.mixes.map((m) => ({
      id: m.id,
      title: m.title,
      subtitle: m.subtitle,
      ...packPicks(m.picks),
    })),
  }
}

export function registerRecommendRoutes(app: FastifyInstance, deps: Deps) {
  const respond = async (reply: FastifyReply, build: () => Promise<unknown>) => {
    try {
      return await build()
    } catch (err) {
      if (err instanceof ContextError) return reply.code(502).send({ error: err.message })
      throw err
    }
  }

  app.get('/api/recommendations', async (req, reply) => {
    const user = deps.authUser(req)
    if (!user) return reply.code(401).send({ error: 'Unauthorized' })
    const cfg = deps.serverConfig(user)
    if (!cfg) return reply.code(400).send({ error: 'Connect a music server first' })
    if (cfg.kind === 'local') {
      return reply.code(501).send({ error: 'Recommendations need a Navidrome server' })
    }
    const q = z
      .object({
        count: z.coerce.number().int().min(1).max(200).default(40),
        refresh: z.enum(['0', '1']).optional(),
        mix: z.enum(['forYou', 'discover', 'rediscover']).default('forYou'),
      })
      .parse(req.query)

    const cacheKey = `mix|${user.id}|${cfg.url}|${cfg.username}|${q.mix}|${q.count}`
    return respond(reply, () =>
      mixFor(deps, user, cfg, cacheKey, { kind: 'mix', mix: q.mix, count: q.count }, q.refresh === '1', (r) => ({
        mix: q.mix,
        ...packPicks(r.picks),
      })),
    )
  })

  for (const kind of ['daily', 'moods'] as const) {
    app.get(`/api/recommendations/${kind}`, async (req, reply) => {
      const user = deps.authUser(req)
      if (!user) return reply.code(401).send({ error: 'Unauthorized' })
      const cfg = deps.serverConfig(user)
      if (!cfg) return reply.code(400).send({ error: 'Connect a music server first' })
      if (cfg.kind === 'local') {
        return reply.code(501).send({ error: 'Recommendations need a Navidrome server' })
      }
      const q = z
        .object({
          count: z.coerce.number().int().min(1).max(100).default(30),
          refresh: z.enum(['0', '1']).optional(),
        })
        .parse(req.query)

      const cacheKey = `${kind}|${user.id}|${cfg.url}|${cfg.username}|${q.count}`
      return respond(reply, () =>
        mixFor(deps, user, cfg, cacheKey, { kind, count: q.count }, q.refresh === '1', packMixes),
      )
    })
  }

  app.post('/api/recommendations/rating', async (req, reply) => {
    const user = deps.authUser(req)
    if (!user) return reply.code(401).send({ error: 'Unauthorized' })
    const parsed = z
      .object({ songId: z.string().min(1).max(200), rating: z.number().int().min(0).max(5) })
      .safeParse(req.body)
    if (!parsed.success) return reply.code(400).send({ error: 'Invalid rating' })
    patchRating(user.id, parsed.data.songId, parsed.data.rating)
    return { status: 'ok' }
  })
}
