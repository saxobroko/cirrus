import type { FastifyInstance, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { acquireConfigured, acquireGrabber, musicbrainzBaseUrl } from './app-settings.js'
import type { UserRecord } from './db.js'
import { AcquireError } from './acquire-http.js'
import { lidarrImports, lidarrQueueDownloads, lidarrWantedCount } from './acquire-lidarr.js'
import { searchCatalogue, type AcquireHit } from './acquire-search.js'
import { slskdDownloads } from './acquire-slskd.js'
import {
  acquireWorkerStatus,
  enqueueAcquireRequest,
  listAcquireRequests,
  startAcquireWorker,
} from './acquire-worker.js'

/**
 * Get music talks to Lidarr directly, and to slskd when Soulseek is configured.
 * Lidarr-only setups use Lidarr’s own download clients.
 */

type Deps = {
  authUser: (req: FastifyRequest) => UserRecord | null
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

function itunesArtSize(url: string, px: number): string {
  return url
    .replace(/\/\d+x\d+bb(\.[a-z]+)$/i, `/${px}x${px}bb$1`)
    .replace(/\d+x\d+([a-z-]*)\.(jpg|png|webp)/i, `${px}x${px}$1.$2`)
}

function parseHitIdentity(hit: AcquireHit): { album: string; artist: string; track: string } {
  const m = /^has "([^"]+)"\s*·\s*(.+)$/.exec(hit.sub || '')
  if (m) {
    return {
      track: m[1]!,
      artist: m[2]!.split(' · ')[0] || '',
      album: hit.title,
    }
  }
  return { album: hit.title, artist: '', track: hit.title }
}

type CoverPair = { tiny: string; full: string }
const coverCache = new Map<string, CoverPair>()
const COVER_CACHE_MAX = 400
const ENRICH_BUDGET_MS = 700

function coverCacheKey(album: string, artist: string): string {
  return `${album.trim().toLowerCase()}|${artist.trim().toLowerCase()}`
}

function rememberCover(key: string, pair: CoverPair) {
  if (coverCache.size >= COVER_CACHE_MAX) {
    const first = coverCache.keys().next().value
    if (first !== undefined) coverCache.delete(first)
  }
  coverCache.set(key, pair)
}

async function lookupItunesCover(
  album: string,
  artist: string,
  track: string,
): Promise<CoverPair | null> {
  const cacheKey = coverCacheKey(album, artist || track)
  const cached = coverCache.get(cacheKey)
  if (cached) return cached

  const terms = [
    [artist, album].filter(Boolean).join(' '),
    [artist, track].filter(Boolean).join(' '),
  ].filter((t) => t.trim().length > 1)
  const albumL = album.toLowerCase()
  const artistL = artist.toLowerCase()

  for (const term of terms) {
    try {
      const url =
        `https://itunes.apple.com/search?` +
        new URLSearchParams({
          term,
          media: 'music',
          entity: 'album',
          limit: '5',
        })
      const res = await fetch(url, { signal: AbortSignal.timeout(900) })
      if (!res.ok) continue
      const data = (await res.json()) as {
        results?: {
          collectionName?: string
          artistName?: string
          artworkUrl100?: string
          artworkUrl60?: string
        }[]
      }
      let bestBase = ''
      let bestScore = -1
      for (const r of data.results ?? []) {
        const base = r.artworkUrl100 || r.artworkUrl60
        if (!base) continue
        let score = 0
        const cn = (r.collectionName || '').toLowerCase()
        const an = (r.artistName || '').toLowerCase()
        if (albumL && (cn === albumL || cn.includes(albumL))) score += cn === albumL ? 4 : 2
        if (artistL && (an === artistL || an.includes(artistL))) score += an === artistL ? 4 : 2
        if (!albumL && !artistL) score = 1
        if (score > bestScore) {
          bestScore = score
          bestBase = base
        }
      }
      if (!bestBase || bestScore < 1) continue
      const pair: CoverPair = {
        tiny: itunesArtSize(bestBase, 40),
        full: itunesArtSize(bestBase, 200),
      }
      rememberCover(cacheKey, pair)
      return pair
    } catch {
      /* try next term / give up */
    }
  }
  return null
}

async function enrichCovers(hits: AcquireHit[]): Promise<AcquireHit[]> {
  const slice = hits.slice(0, 8)
  const jobs = slice.map(async (hit) => {
    const { album, artist, track } = parseHitIdentity(hit)
    const pair = await lookupItunesCover(album, artist, track)
    if (!pair) return
    hit.coverTiny = pair.tiny
    hit.coverFull = pair.full
  })
  await Promise.race([
    Promise.allSettled(jobs),
    new Promise<void>((resolve) => setTimeout(resolve, ENRICH_BUDGET_MS)),
  ])
  return hits
}

const SONG_SEARCH_TTL_MS = 10 * 60_000
const songSearchCache = new Map<string, { at: number; results: AcquireHit[] }>()
const songSearchInflight = new Map<string, Promise<AcquireHit[]>>()

function downloadRows(users: Awaited<ReturnType<typeof slskdDownloads>>) {
  const albums: {
    user: string
    name: string
    files: number
    size: number
    done: number
    speed: number
    status: string
    latest: string
  }[] = []
  for (const user of users) {
    for (const d of user.directories || []) {
      const files = d.files || []
      if (!files.length) continue
      const states = files.map((f) => f.state.split(',').pop()?.trim() || f.state)
      const size = files.reduce((n, f) => n + (f.size || 0), 0)
      const done = files.reduce((n, f) => n + (f.bytesTransferred || 0), 0)
      const speed = files.reduce((n, f) => n + (f.state === 'InProgress' || f.state.endsWith('InProgress') ? f.averageSpeed || 0 : 0), 0)
      const latest = files
        .map((f) => f.endedAt || f.startedAt || f.requestedAt || '')
        .sort()
        .at(-1) || ''
      const name = d.directory.split(/[/\\]/).filter(Boolean).at(-1) || d.directory
      let status = 'queued'
      if (states.every((s) => s === 'Succeeded')) status = 'done'
      else if (files.some((f) => f.state.includes('InProgress'))) status = 'downloading'
      else if (
        states.some((s) => ['Errored', 'Cancelled', 'TimedOut', 'Rejected', 'Aborted'].includes(s)) &&
        !states.some((s) => ['Remotely', 'Locally', 'Initializing', 'Requested'].includes(s))
      ) {
        status = 'failed'
      }
      albums.push({ user: user.username, name, files: files.length, size, done, speed, status, latest })
    }
  }
  const order: Record<string, number> = { downloading: 0, queued: 1, failed: 2, done: 3 }
  albums.sort((a, b) => (order[a.status] ?? 9) - (order[b.status] ?? 9))
  return albums
}

export function registerAcquireRoutes(app: FastifyInstance, { authUser }: Deps) {
  startAcquireWorker()

  const fail = (reply: { code: (n: number) => { send: (b: unknown) => unknown } }, err: unknown) => {
    const status = err instanceof AcquireError ? err.status : 502
    return reply.code(status).send({ error: err instanceof Error ? err.message : String(err) })
  }

  app.get('/api/acquire/state', async (req, reply) => {
    if (!authUser(req)) return reply.code(401).send({ error: 'Unauthorized' })
    if (!acquireConfigured()) return { enabled: false }
    try {
      const mb = musicbrainzBaseUrl()
      const grabber = acquireGrabber()
      const downloads =
        grabber === 'slskd'
          ? await slskdDownloads()
              .then((users) => downloadRows(users).slice(0, 40))
              .catch(() => [])
          : await lidarrQueueDownloads()
      const wanted = lidarrWantedCount()
      const imports = lidarrImports()
      return {
        enabled: true,
        ts: Date.now() / 1000,
        wanted,
        grabber,
        musicbrainzUrl: mb || null,
        downloads,
        soularr: acquireWorkerStatus(),
        imports,
        requests: {
          items: listAcquireRequests(),
          worker: acquireWorkerStatus(),
          error: undefined,
        },
      }
    } catch (err) {
      return fail(reply, err)
    }
  })

  app.get('/api/acquire/search', async (req, reply) => {
    if (!authUser(req)) return reply.code(401).send({ error: 'Unauthorized' })
    if (!acquireConfigured()) return reply.code(404).send({ error: 'Music requests are not configured' })
    const parsed = searchQuery.safeParse(req.query)
    if (!parsed.success) return reply.code(400).send({ error: 'Invalid search' })

    const runSearch = async () => searchCatalogue(parsed.data.kind, parsed.data.q, parsed.data.artist)

    if (parsed.data.kind === 'song') {
      const mb = musicbrainzBaseUrl()
      const key = `${mb}|${parsed.data.q.toLowerCase()}|${parsed.data.artist.toLowerCase()}`
      const hit = songSearchCache.get(key)
      if (hit && Date.now() - hit.at < SONG_SEARCH_TTL_MS) return { results: hit.results }
      let pending = songSearchInflight.get(key)
      if (!pending) {
        pending = runSearch()
          .then(async (list) => {
            const results = list.length ? await enrichCovers(list) : list
            if (songSearchCache.size >= 200) {
              const oldest = songSearchCache.keys().next().value
              if (oldest !== undefined) songSearchCache.delete(oldest)
            }
            songSearchCache.set(key, { at: Date.now(), results })
            return results
          })
          .finally(() => songSearchInflight.delete(key))
        songSearchInflight.set(key, pending)
      }
      try {
        return { results: await pending }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        if (/\b(503|429)\b|timed out/i.test(msg)) {
          return reply.code(503).send({ error: 'MusicBrainz is busy right now. Try again in a minute.' })
        }
        return fail(reply, err)
      }
    }

    for (let attempt = 0; ; attempt++) {
      try {
        return { results: await runSearch() }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        if (/\b503\b/.test(msg)) {
          if (attempt < 1) {
            await new Promise((r) => setTimeout(r, 1500))
            continue
          }
          return reply.code(503).send({
            error: "Lidarr's catalogue is busy right now. Try again in a minute, or search on the Song tab.",
          })
        }
        return fail(reply, err)
      }
    }
  })

  app.post('/api/acquire/request', async (req, reply) => {
    const user = authUser(req)
    if (!user) return reply.code(401).send({ error: 'Unauthorized' })
    if (!acquireConfigured()) return reply.code(404).send({ error: 'Music requests are not configured' })
    const parsed = requestBody.safeParse(req.body)
    if (!parsed.success) return reply.code(400).send({ error: 'Invalid request' })
    try {
      const result = enqueueAcquireRequest(parsed.data)
      req.log.info({ user: user.username, kind: parsed.data.kind, label: parsed.data.label }, 'music request')
      return { status: 'ok', result }
    } catch (err) {
      return fail(reply, err)
    }
  })
}
