import Fastify from 'fastify'
import cors from '@fastify/cors'
import fastifyStatic from '@fastify/static'
import bcrypt from 'bcryptjs'
import jwt from 'jsonwebtoken'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Readable } from 'node:stream'
import { z } from 'zod'
import {
  adminCount,
  adminListUser,
  createUser,
  decryptServerConfig,
  deleteUser,
  encryptServerConfig,
  ensureDataDir,
  findUserById,
  findUserByUsername,
  isAdmin,
  listUsers,
  mutate,
  publicUser,
  setUserPasswordHash,
  setUserRole,
  userCount,
  type ServerConfigStored,
  type UserRecord,
  type UserRole,
} from './db.js'
import { registerBeetsRoutes } from './library/beets.js'
import { getLibraryDb, libraryEnabled, libraryStats } from './library/db.js'
import { suggestCorrections, warmWordIndex } from './library/word-index.js'
import { importFromNavidrome } from './library/import-navidrome.js'
import { getArtistPopularTracks } from './library/popular-tracks.js'
import { getScanProgress, startLibraryScan } from './library/scanner.js'
import { registerSubsonicRoutes } from './library/subsonic.js'
import { translateLyricLines } from './library/translate.js'
import { requestLyricsGeneration } from './library/lyrics-queue.js'
import { diagLog, serverDiag } from './diag-log.js'
import { registerListenRoutes } from './listen-routes.js'
import { registerAcquireRoutes } from './acquire.js'
import { loadAppSettings, publicAdminSettings, updateAppSettings } from './app-settings.js'
import { probeLidarr } from './acquire-lidarr.js'
import { probeSlskd } from './acquire-slskd.js'
import { registerNavidromeRoutes } from './navidrome-native.js'
import { registerRecommendRoutes } from './recommend.js'
import { insertListens, setPlayingNow } from './listens.js'
import {
  enqueueCommand,
  getDevice,
  listDevices,
  pollCommands,
  registerDevice,
  removeDevice,
  startPresenceSweeper,
  subscribeCommands,
  enqueueCast,
  subscribeLyrics,
  subscribeState,
  updateDeviceLyrics,
  updateDeviceState,
  type PresenceCastPayload,
  type PresenceCommandType,
  type PresencePlatform,
  type PresenceSong,
} from './presence.js'
import { getRenderer, listRenderers, startRendererDiscovery } from './renderers.js'
import {
  ensureRendererSession,
  getRendererSession,
  matchSong,
  probeLiveStream,
  type SubsonicResponse,
  rendererDeviceId,
  rendererSessionSummary,
  type RendererContext,
} from './renderer-session.js'
import {
  createOffsetStream,
  offsetStreamsAvailable,
  registerOffsetStreamRoute,
} from './renderer-stream.js'
import {
  deleteUserQueue,
  normalizeSyncedQueue,
  putUserQueue,
  readUserQueue,
} from './queue-sync.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const PORT = Number(process.env.PORT || 9180)
const HOST = process.env.HOST || '0.0.0.0'
const STARTED_AT = new Date().toISOString()

/**
 * Fingerprint of the bundled web UI — the content hash Vite bakes into the
 * asset filename. Lets `/api/health` prove which UI build this server ships,
 * so "stale image" vs "stale browser cache" is a one-curl diagnosis.
 */
function readWebBuild(distDir: string): string {
  try {
    const html = readFileSync(join(distDir, 'index.html'), 'utf8')
    const m = html.match(/\/assets\/index-([A-Za-z0-9_-]+)\.js/)
    return m?.[1] ?? 'unknown'
  } catch {
    return 'missing'
  }
}
const JWT_SECRET =
  process.env.CIRRUS_SECRET || process.env.JWT_SECRET || 'change-me-in-production'
/**
 * Open self-service signup. Default OFF for security.
 * First account on an empty instance is always allowed (becomes admin).
 * Set CIRRUS_ALLOW_REGISTER=true only if you intentionally want public signups.
 */
const ALLOW_REGISTER = process.env.CIRRUS_ALLOW_REGISTER === 'true'
const BOOTSTRAP_ADMIN_USER = (process.env.CIRRUS_ADMIN_USER || '').trim()
const BOOTSTRAP_ADMIN_PASSWORD = process.env.CIRRUS_ADMIN_PASSWORD || ''

if (JWT_SECRET === 'change-me-in-production') {
  console.warn(
    '[cirrus] WARNING: using default CIRRUS_SECRET. Set CIRRUS_SECRET in production.',
  )
}

function canPublicRegister(): boolean {
  // Empty instance: always allow creating the first (admin) account
  if (userCount() === 0) return true
  return ALLOW_REGISTER
}

function requireAdmin(req: {
  headers: { authorization?: string; cookie?: string }
  query?: unknown
}): UserRecord | { error: string; status: number } {
  const user = authUser(req)
  if (!user) return { error: 'Unauthorized', status: 401 }
  if (!isAdmin(user)) return { error: 'Admin access required', status: 403 }
  return user
}

function normalizeUsername(raw: string): string | { error: string } {
  const username = raw.trim()
  if (username.length < 2 || username.length > 64) {
    return { error: 'Username must be 2–64 characters.' }
  }
  if (!/^[a-zA-Z0-9._-]+$/.test(username)) {
    return {
      error:
        'Username can only use letters, numbers, dots, underscores, and hyphens (no spaces or @).',
    }
  }
  return username
}

type JwtPayload = { sub: string; username: string }

function signToken(user: UserRecord): string {
  return jwt.sign(
    { sub: user.id, username: user.username } satisfies JwtPayload,
    JWT_SECRET,
    { expiresIn: '30d' },
  )
}

function tokenFromRequest(req: {
  headers: { authorization?: string; cookie?: string }
  query?: unknown
}): string | null {
  const header = req.headers.authorization
  if (header?.startsWith('Bearer ')) return header.slice(7)

  // Cookie so <audio>/<img> same-origin requests authenticate without custom headers
  const cookie = req.headers.cookie || ''
  const m = /(?:^|;\s*)cirrus_token=([^;]+)/.exec(cookie)
  if (m?.[1]) return decodeURIComponent(m[1])

  const q = req.query as { access_token?: string } | undefined
  if (q?.access_token) return q.access_token

  return null
}

function authUser(req: {
  headers: { authorization?: string; cookie?: string }
  query?: unknown
}): UserRecord | null {
  const token = tokenFromRequest(req)
  if (!token) return null
  try {
    const payload = jwt.verify(token, JWT_SECRET) as JwtPayload
    return findUserById(payload.sub) ?? null
  } catch {
    return null
  }
}

/** Headers Cloudflare Access expects for a Service Token (or JWT mode). */
function cloudflareUpstreamHeaders(cf: ServerConfigStored['cloudflare']): Record<string, string> {
  const headers: Record<string, string> = {}
  const mode = cf.mode
  if (mode === 'service-token') {
    const id = (cf.clientId || '').trim()
    const secret = (cf.clientSecret || '').trim()
    if (id) headers['CF-Access-Client-Id'] = id
    if (secret) headers['CF-Access-Client-Secret'] = secret
  }
  if (mode === 'jwt' && cf.jwt) {
    const jwtVal = cf.jwt.trim()
    headers['Cf-Access-Jwt-Assertion'] = jwtVal
    headers['Cookie'] = `CF_Authorization=${jwtVal}`
  }
  if (cf.customHeaders) {
    for (const [k, v] of Object.entries(cf.customHeaders)) {
      if (k && v) headers[k] = v
    }
  }
  return headers
}

const lanReachability = new Map<string, { ok: boolean; at: number }>()
const LAN_CACHE_MS = 30_000

async function lanReachable(lanUrl: string): Promise<boolean> {
  const cached = lanReachability.get(lanUrl)
  if (cached && Date.now() - cached.at < LAN_CACHE_MS) return cached.ok
  let ok = false
  try {
    const res = await fetch(`${lanUrl}/rest/ping.view?f=json`, {
      signal: AbortSignal.timeout(1500),
    })
    ok = (await res.text()).includes('subsonic-response')
  } catch {
    ok = false
  }
  lanReachability.set(lanUrl, { ok, at: Date.now() })
  return ok
}

/** A LAN URL that answers — tries plain http on the same host when https doesn't */
async function reachableLanBase(lanUrl: string): Promise<string | null> {
  if (await lanReachable(lanUrl)) return lanUrl
  const plain = lanUrl.replace(/^https:/i, 'http:')
  if (plain !== lanUrl && (await lanReachable(plain))) return plain
  return null
}

/** Music server base + headers: LAN (no Access headers) when reachable, else public URL */
async function resolveUpstream(cfg: Pick<ServerConfigStored, 'url' | 'lanUrl' | 'cloudflare'>) {
  const configured = (cfg.lanUrl || '').replace(/\/+$/, '')
  const lan = configured ? await reachableLanBase(configured) : null
  if (lan) return { base: lan, headers: {} as Record<string, string> }
  return {
    base: cfg.url.replace(/\/+$/, ''),
    headers: cloudflareUpstreamHeaders(cfg.cloudflare),
  }
}

async function main() {
  ensureDataDir()
  // Load DB early so migrations run before requests
  listUsers()

  // Optional headless bootstrap (Docker): create first admin if DB empty
  if (
    userCount() === 0 &&
    BOOTSTRAP_ADMIN_USER &&
    BOOTSTRAP_ADMIN_PASSWORD.length >= 8
  ) {
    const name = normalizeUsername(BOOTSTRAP_ADMIN_USER)
    if (typeof name === 'string') {
      const passwordHash = await bcrypt.hash(BOOTSTRAP_ADMIN_PASSWORD, 12)
      createUser(name, passwordHash, 'admin')
      console.log(
        `[cirrus] Bootstrap admin created from CIRRUS_ADMIN_USER: "${name}"`,
      )
    } else {
      console.warn('[cirrus] CIRRUS_ADMIN_USER invalid:', name.error)
    }
  } else if (userCount() === 0) {
    console.log(
      '[cirrus] No users yet — first signup becomes admin. Public registration is locked afterward unless CIRRUS_ALLOW_REGISTER=true.',
    )
  }

  const app = Fastify({
    logger: true,
    // Long media streams must not be killed mid-track
    connectionTimeout: 0,
    requestTimeout: 0,
  })
  await app.register(cors, {
    // capacitor:// and any browser origin that talks to a public Cirrus host
    origin: true,
    credentials: true,
    allowedHeaders: [
      'Content-Type',
      'Authorization',
      'Accept',
      'Range',
      'CF-Access-Client-Id',
      'CF-Access-Client-Secret',
      'Cf-Access-Jwt-Assertion',
      'X-Requested-With',
    ],
    exposedHeaders: ['Content-Range', 'Accept-Ranges', 'Content-Length'],
    methods: ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  })

  // Init local library DB early (even if music path empty)
  try {
    getLibraryDb()
  } catch (err) {
    console.warn('[cirrus] library db init failed', err)
  }

  // Background scan if music volume is mounted
  if (libraryEnabled()) {
    console.log('[cirrus] Local music library enabled — scanning in background…')
    void startLibraryScan(false)
  }

  app.get('/api/health', async () => {
    const empty = userCount() === 0
    const lib = libraryStats()
    return {
      ok: true,
      name: 'Cirrus',
      /** Content hash of the web UI this server ships (compare across deploys) */
      webBuild: readWebBuild(join(__dirname, '../../dist')),
      startedAt: STARTED_AT,
      allowRegister: canPublicRegister(),
      /** True when anyone may create the first admin account */
      bootstrap: empty,
      openRegistration: ALLOW_REGISTER,
      userCount: userCount(),
      /** Built-in media server (Navidrome alternative) */
      libraryEnabled: lib.enabled,
      libraryReady: lib.ready,
      library: {
        songs: lib.songs,
        albums: lib.albums,
        artists: lib.artists,
        lastScanAt: lib.lastScanAt,
        lastScanStatus: lib.lastScanStatus,
      },
    }
  })

  /** Public library status for setup UI */
  app.get('/api/library/status', async (req) => {
    const user = authUser(req)
    const lib = libraryStats()
    const scan = getScanProgress()
    return {
      ...lib,
      scan,
      // only admins see full path details
      musicPaths: user && isAdmin(user) ? lib.musicPaths : lib.musicPaths.map(() => '•'),
    }
  })

  /** Deezer top tracks for an artist, matched into the local library when possible */
  app.get('/api/library/artist-popular', async (req, reply) => {
    const user = authUser(req)
    if (!user) return reply.code(401).send({ error: 'Unauthorized' })
    const q = req.query as { artist?: string; count?: string }
    const artist = (q.artist || '').trim()
    if (!artist) return reply.code(400).send({ error: 'artist required' })
    const count = Math.min(Math.max(Number(q.count) || 10, 1), 25)
    try {
      return await getArtistPopularTracks(artist, count)
    } catch (err) {
      req.log.warn({ err, artist }, 'artist-popular failed')
      return reply.code(502).send({ error: 'Could not load popular tracks' })
    }
  })

  /** Spellcheck-style "did you mean" from the local library dictionary */
  app.get('/api/library/suggest', async (req, reply) => {
    const user = authUser(req)
    if (!user) return reply.code(401).send({ error: 'Unauthorized' })
    if (!libraryEnabled()) return { suggestions: [] as string[] }
    const q = ((req.query as { q?: string }).q || '').trim()
    if (!q) return { suggestions: [] as string[] }
    try {
      return { suggestions: suggestCorrections(q, 3) }
    } catch (err) {
      req.log.warn({ err, q }, 'library suggest failed')
      return { suggestions: [] as string[] }
    }
  })

  // ── Auth ───────────────────────────────────────────
  app.post('/api/auth/register', async (req, reply) => {
    if (!canPublicRegister()) {
      return reply.code(403).send({
        error:
          'Registration is closed. Ask an admin to create an account for you (You → Admin).',
      })
    }
    const parsed = z
      .object({
        username: z.string().min(2).max(64),
        password: z.string().min(8).max(128),
      })
      .safeParse(req.body)
    if (!parsed.success) {
      return reply.code(400).send({
        error:
          'Invalid username or password. Username 2–64 chars; password 8+ chars.',
      })
    }
    const username = normalizeUsername(parsed.data.username)
    if (typeof username !== 'string') {
      return reply.code(400).send({ error: username.error })
    }

    if (findUserByUsername(username)) {
      return reply.code(409).send({ error: 'Username already taken' })
    }

    const isFirst = userCount() === 0
    const passwordHash = await bcrypt.hash(parsed.data.password, 12)
    const user = createUser(username, passwordHash, isFirst ? 'admin' : 'user')
    if (isFirst) {
      console.log(`[cirrus] First user "${username}" is now admin`)
    }
    const token = signToken(user)
    return { token, user: publicUser(user) }
  })

  app.post('/api/auth/login', async (req, reply) => {
    const parsed = z
      .object({
        username: z.string().min(1),
        password: z.string().min(1),
      })
      .safeParse(req.body)
    if (!parsed.success) {
      return reply
        .code(400)
        .send({ error: 'Enter both username and password.' })
    }

    const user = findUserByUsername(parsed.data.username.trim())
    if (!user || !(await bcrypt.compare(parsed.data.password, user.passwordHash))) {
      return reply.code(401).send({ error: 'Invalid username or password' })
    }
    return { token: signToken(user), user: publicUser(user) }
  })

  app.get('/api/auth/me', async (req, reply) => {
    const user = authUser(req)
    if (!user) return reply.code(401).send({ error: 'Unauthorized' })
    return { user: publicUser(user) }
  })

  // ── Admin (account management) ─────────────────────
  app.get('/api/admin/users', async (req, reply) => {
    const admin = requireAdmin(req)
    if ('error' in admin) return reply.code(admin.status).send({ error: admin.error })
    return {
      users: listUsers().map(adminListUser),
      openRegistration: ALLOW_REGISTER,
    }
  })

  app.post('/api/admin/users', async (req, reply) => {
    const admin = requireAdmin(req)
    if ('error' in admin) return reply.code(admin.status).send({ error: admin.error })

    const parsed = z
      .object({
        username: z.string().min(2).max(64),
        password: z.string().min(8).max(128),
        role: z.enum(['admin', 'user']).optional().default('user'),
      })
      .safeParse(req.body)
    if (!parsed.success) {
      return reply.code(400).send({
        error:
          'Invalid input. Username 2–64 chars; password 8+ chars; role admin|user.',
      })
    }
    const username = normalizeUsername(parsed.data.username)
    if (typeof username !== 'string') {
      return reply.code(400).send({ error: username.error })
    }
    if (findUserByUsername(username)) {
      return reply.code(409).send({ error: 'Username already taken' })
    }

    const role: UserRole = parsed.data.role === 'admin' ? 'admin' : 'user'
    const passwordHash = await bcrypt.hash(parsed.data.password, 12)
    const user = createUser(username, passwordHash, role)
    return { user: adminListUser(user) }
  })

  app.patch('/api/admin/users/:id', async (req, reply) => {
    const admin = requireAdmin(req)
    if ('error' in admin) return reply.code(admin.status).send({ error: admin.error })

    const { id } = req.params as { id: string }
    const target = findUserById(id)
    if (!target) return reply.code(404).send({ error: 'User not found' })

    const parsed = z
      .object({
        role: z.enum(['admin', 'user']).optional(),
        password: z.string().min(8).max(128).optional(),
      })
      .safeParse(req.body)
    if (!parsed.success) {
      return reply.code(400).send({ error: 'Invalid update payload' })
    }

    if (parsed.data.role) {
      // Prevent demoting the last admin
      if (
        target.role === 'admin' &&
        parsed.data.role === 'user' &&
        adminCount() <= 1
      ) {
        return reply
          .code(400)
          .send({ error: 'Cannot demote the last admin account' })
      }
      setUserRole(id, parsed.data.role)
    }

    if (parsed.data.password) {
      const passwordHash = await bcrypt.hash(parsed.data.password, 12)
      setUserPasswordHash(id, passwordHash)
    }

    const updated = findUserById(id)
    if (!updated) return reply.code(404).send({ error: 'User not found' })
    return { user: adminListUser(updated) }
  })

  app.delete('/api/admin/users/:id', async (req, reply) => {
    const admin = requireAdmin(req)
    if ('error' in admin) return reply.code(admin.status).send({ error: admin.error })

    const { id } = req.params as { id: string }
    if (id === admin.id) {
      return reply.code(400).send({ error: 'You cannot delete your own account' })
    }
    const target = findUserById(id)
    if (!target) return reply.code(404).send({ error: 'User not found' })
    if (target.role === 'admin' && adminCount() <= 1) {
      return reply.code(400).send({ error: 'Cannot delete the last admin' })
    }
    deleteUserQueue(id)
    deleteUser(id)
    return { ok: true }
  })

  app.get('/api/admin/library', async (req, reply) => {
    const admin = requireAdmin(req)
    if ('error' in admin) return reply.code(admin.status).send({ error: admin.error })
    return { ...libraryStats(), scan: getScanProgress() }
  })

  app.post('/api/admin/library/scan', async (req, reply) => {
    const admin = requireAdmin(req)
    if ('error' in admin) return reply.code(admin.status).send({ error: admin.error })
    const body = (req.body || {}) as { force?: boolean }
    // Fire-and-forget long scan
    void startLibraryScan(Boolean(body.force))
    return { ok: true, scan: getScanProgress() }
  })

  app.get('/api/admin/settings', async (req, reply) => {
    const admin = requireAdmin(req)
    if ('error' in admin) return reply.code(admin.status).send({ error: admin.error })
    return publicAdminSettings()
  })

  app.put('/api/admin/settings', async (req, reply) => {
    const admin = requireAdmin(req)
    if ('error' in admin) return reply.code(admin.status).send({ error: admin.error })
    const optionalUrl = z
      .string()
      .trim()
      .max(300)
      .refine((v) => !v || /^https?:\/\/[^\s]+$/i.test(v), 'Must be empty or an http(s) URL')
    const parsed = z
      .object({
        musicbrainzUrl: optionalUrl.optional(),
        lidarrUrl: optionalUrl.optional(),
        lidarrApiKey: z.string().max(200).optional(),
        slskdUrl: optionalUrl.optional(),
        slskdApiKey: z.string().max(200).optional(),
        slskdDownloadDir: z.string().trim().max(500).optional(),
        lidarrDownloadDir: z.string().trim().max(500).optional(),
        lidarrRootFolder: z.string().trim().max(500).optional(),
        qualityProfileId: z.number().int().min(0).optional(),
        metadataProfileId: z.number().int().min(0).optional(),
      })
      .safeParse(req.body)
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.issues[0]?.message || 'Invalid settings' })
    }
    const patch: {
      musicbrainzUrl?: string
      lidarrUrl?: string
      lidarrApiKey?: string
      slskdUrl?: string
      slskdApiKey?: string
      slskdDownloadDir?: string
      lidarrDownloadDir?: string
      lidarrRootFolder?: string
      qualityProfileId?: number
      metadataProfileId?: number
    } = {}
    if (parsed.data.musicbrainzUrl !== undefined) {
      patch.musicbrainzUrl = parsed.data.musicbrainzUrl.replace(/\/+$/, '')
    }
    if (parsed.data.lidarrUrl !== undefined) patch.lidarrUrl = parsed.data.lidarrUrl.replace(/\/+$/, '')
    if (parsed.data.slskdUrl !== undefined) {
      const url = parsed.data.slskdUrl
      let end = url.length
      while (end > 0 && url[end - 1] === '/') end--
      patch.slskdUrl = url.slice(0, end)
    }
    if (parsed.data.lidarrApiKey !== undefined && parsed.data.lidarrApiKey.trim()) {
      patch.lidarrApiKey = parsed.data.lidarrApiKey.trim()
    }
    if (parsed.data.slskdApiKey !== undefined && parsed.data.slskdApiKey.trim()) {
      patch.slskdApiKey = parsed.data.slskdApiKey.trim()
    }
    if (parsed.data.slskdDownloadDir !== undefined) patch.slskdDownloadDir = parsed.data.slskdDownloadDir
    if (parsed.data.lidarrDownloadDir !== undefined) patch.lidarrDownloadDir = parsed.data.lidarrDownloadDir
    if (parsed.data.lidarrRootFolder !== undefined) patch.lidarrRootFolder = parsed.data.lidarrRootFolder
    if (parsed.data.qualityProfileId !== undefined) patch.qualityProfileId = parsed.data.qualityProfileId
    if (parsed.data.metadataProfileId !== undefined) patch.metadataProfileId = parsed.data.metadataProfileId
    updateAppSettings(patch)
    return publicAdminSettings()
  })

  app.post('/api/admin/settings/lidarr-probe', async (req, reply) => {
    const admin = requireAdmin(req)
    if ('error' in admin) return reply.code(admin.status).send({ error: admin.error })
    const parsed = z
      .object({
        url: z.string().trim().max(300).refine((v) => /^https?:\/\/[^\s]+$/i.test(v), 'Must be an http(s) URL'),
        apiKey: z.string().trim().max(200).optional(),
      })
      .safeParse(req.body)
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.issues[0]?.message || 'Invalid Lidarr settings' })
    }
    const key = parsed.data.apiKey || loadAppSettings().lidarrApiKey
    if (!key) return reply.code(400).send({ error: 'Lidarr API key required' })
    const t0 = Date.now()
    try {
      await probeLidarr(parsed.data.url, key)
      return { ok: true, ms: Date.now() - t0 }
    } catch (err) {
      return reply.code(502).send({
        ok: false,
        ms: Date.now() - t0,
        error: err instanceof Error ? err.message : String(err),
      })
    }
  })

  app.post('/api/admin/settings/slskd-probe', async (req, reply) => {
    const admin = requireAdmin(req)
    if ('error' in admin) return reply.code(admin.status).send({ error: admin.error })
    const parsed = z
      .object({
        url: z.string().trim().max(300).refine((v) => /^https?:\/\/[^\s]+$/i.test(v), 'Must be an http(s) URL'),
        apiKey: z.string().trim().max(200).optional(),
      })
      .safeParse(req.body)
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.issues[0]?.message || 'Invalid slskd settings' })
    }
    const key = parsed.data.apiKey || loadAppSettings().slskdApiKey
    if (!key) return reply.code(400).send({ error: 'slskd API key required' })
    const t0 = Date.now()
    try {
      await probeSlskd(parsed.data.url, key)
      return { ok: true, ms: Date.now() - t0 }
    } catch (err) {
      return reply.code(502).send({
        ok: false,
        ms: Date.now() - t0,
        error: err instanceof Error ? err.message : String(err),
      })
    }
  })

  app.post('/api/admin/settings/musicbrainz-probe', async (req, reply) => {
    const admin = requireAdmin(req)
    if ('error' in admin) return reply.code(admin.status).send({ error: admin.error })
    const parsed = z
      .object({
        url: z
          .string()
          .trim()
          .max(300)
          .refine((v) => /^https?:\/\/[^\s]+$/i.test(v), 'Must be an http(s) URL'),
      })
      .safeParse(req.body)
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.issues[0]?.message || 'Invalid URL' })
    }
    const base = parsed.data.url.replace(/\/+$/, '')
    const t0 = Date.now()
    try {
      const res = await fetch(
        `${base}/ws/2/recording?${new URLSearchParams({
          query: 'recording:"test"',
          fmt: 'json',
          limit: '1',
        })}`,
        {
          headers: {
            Accept: 'application/json',
            'User-Agent': 'Cirrus/1.0 (admin MusicBrainz probe)',
          },
          signal: AbortSignal.timeout(15_000),
        },
      )
      const ms = Date.now() - t0
      if (!res.ok) {
        return reply.code(502).send({ ok: false, ms, error: `HTTP ${res.status}` })
      }
      return { ok: true, ms }
    } catch (err) {
      return reply.code(502).send({
        ok: false,
        ms: Date.now() - t0,
        error: err instanceof Error ? err.message : String(err),
      })
    }
  })

  // ── Presence (remote now-playing) ──────────────────
  startPresenceSweeper()

  const presenceSongSchema = z
    .object({
      id: z.string().min(1),
      title: z.string(),
      artist: z.string().optional(),
      artistId: z.string().optional(),
      album: z.string().optional(),
      albumId: z.string().optional(),
      coverArt: z.string().optional(),
      duration: z.number().optional(),
      year: z.number().optional(),
      genre: z.string().optional(),
      userRating: z.number().optional(),
      starred: z.string().optional(),
      explicitStatus: z.string().optional(),
      bitRate: z.number().optional(),
      suffix: z.string().optional(),
      size: z.number().optional(),
      path: z.string().optional(),
    })
    .passthrough()

  function writeSse(
    reply: { raw: { write: (chunk: string) => boolean; writableEnded?: boolean } },
    event: string,
    data: unknown,
  ) {
    if (reply.raw.writableEnded) return
    reply.raw.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
  }

  /** Hijacked SSE skips Fastify CORS, so native EventSource from capacitor:// is blocked. */
  function sseHeaders(req: { headers: { origin?: string } }): Record<string, string> {
    const headers: Record<string, string> = {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    }
    const origin = req.headers.origin
    if (typeof origin === 'string' && origin) {
      headers['Access-Control-Allow-Origin'] = origin
      headers['Access-Control-Allow-Credentials'] = 'true'
      headers.Vary = 'Origin'
    }
    return headers
  }

  app.post('/api/presence/register', async (req, reply) => {
    const user = authUser(req)
    if (!user) return reply.code(401).send({ error: 'Unauthorized' })
    const parsed = z
      .object({
        deviceId: z.string().min(8).max(128),
        name: z.string().min(1).max(64).optional(),
        platform: z
          .enum(['ios', 'android', 'web', 'tvos', 'unknown'])
          .optional()
          .default('unknown'),
      })
      .safeParse(req.body)
    if (!parsed.success) {
      return reply.code(400).send({ error: 'Invalid device registration' })
    }
    const device = registerDevice({
      userId: user.id,
      deviceId: parsed.data.deviceId,
      name: parsed.data.name || 'Cirrus',
      platform: parsed.data.platform as PresencePlatform,
    })
    return { device }
  })

  app.get('/api/presence', async (req, reply) => {
    const user = authUser(req)
    if (!user) return reply.code(401).send({ error: 'Unauthorized' })
    return { devices: listDevices(user.id) }
  })

  /** Clock probe — clients estimate their offset to the server clock from the round trip */
  app.get('/api/presence/time', async () => ({ now: Date.now() }))

  app.post('/api/diagnostics/playback', async (req, reply) => {
    const user = authUser(req)
    if (!user) return reply.code(401).send({ error: 'Unauthorized' })
    const parsed = z
      .object({
        platform: z.string().max(20).optional(),
        events: z
          .array(
            z
              .object({
                at: z.number(),
                event: z.string().min(1).max(60),
                id: z.string().min(1).max(80).optional(),
              })
              .passthrough(),
          )
          .max(200),
      })
      .safeParse(req.body)
    if (!parsed.success) return reply.code(400).send({ error: 'Invalid diagnostics' })
    const source = parsed.data.platform || 'client'
    diagLog(
      parsed.data.events
        .filter((e) => JSON.stringify(e).length <= 4000)
        .map((e) => ({ ...e, source, user: user.username })),
    )
    return { ok: true }
  })

  app.get('/api/presence/:deviceId', async (req, reply) => {
    const user = authUser(req)
    if (!user) return reply.code(401).send({ error: 'Unauthorized' })
    const { deviceId } = req.params as { deviceId: string }
    const device = getDevice(user.id, deviceId)
    if (!device) return reply.code(404).send({ error: 'Device offline' })
    // Lets clients age `state.updatedAt` without trusting their own clock
    return { device, now: Date.now() }
  })

  app.put('/api/presence/:deviceId/state', async (req, reply) => {
    const user = authUser(req)
    if (!user) return reply.code(401).send({ error: 'Unauthorized' })
    const { deviceId } = req.params as { deviceId: string }
    const parsed = z
      .object({
        song: presenceSongSchema.nullable(),
        isPlaying: z.boolean(),
        currentTime: z.number().min(0),
        duration: z.number().min(0),
        volume: z.number().min(0).max(1),
        muted: z.boolean(),
        shuffle: z.boolean(),
        repeat: z.enum(['off', 'all', 'one']),
        queuePreview: z.array(presenceSongSchema).max(8).optional(),
        /** When `currentTime` was sampled, already converted to the server clock */
        sampledAt: z.number().optional(),
      })
      .safeParse(req.body)
    if (!parsed.success) {
      return reply.code(400).send({ error: 'Invalid playback state' })
    }
    const now = Date.now()
    const { sampledAt, ...state } = parsed.data
    // Bound a bad offset estimate; never stamp a sample in the future
    const updatedAt =
      sampledAt != null && Number.isFinite(sampledAt)
        ? Math.min(now, Math.max(now - 10_000, Math.round(sampledAt)))
        : now
    const previous = getDevice(user.id, deviceId)?.state
    // Separate requests can arrive out of order over a flaky uplink
    if (previous && updatedAt < previous.updatedAt) {
      return { ok: true, updatedAt: previous.updatedAt, now, stale: true }
    }
    // Auto-register if the player forgot (e.g. after server restart)
    if (!getDevice(user.id, deviceId)) {
      registerDevice({
        userId: user.id,
        deviceId,
        name: 'Cirrus',
        platform: 'unknown',
      })
    }
    const device = updateDeviceState(user.id, deviceId, {
      ...state,
      song: state.song as PresenceSong | null,
      queuePreview: state.queuePreview as PresenceSong[] | undefined,
      updatedAt,
    })
    if (!device) return reply.code(404).send({ error: 'Device offline' })
    return { ok: true, updatedAt: device.state?.updatedAt, now }
  })

  app.put('/api/presence/:deviceId/lyrics', async (req, reply) => {
    const user = authUser(req)
    if (!user) return reply.code(401).send({ error: 'Unauthorized' })
    const { deviceId } = req.params as { deviceId: string }
    const parsed = z
      .object({
        songId: z.string().min(1),
        synced: z.boolean(),
        lines: z
          .array(
            z.object({
              start: z.number().optional(),
              text: z.string().max(2000),
              translation: z.string().max(2000).optional(),
              words: z
                .array(z.object({ text: z.string(), start: z.number(), end: z.number() }))
                .max(200)
                .optional(),
            }),
          )
          .max(800),
      })
      .safeParse(req.body)
    if (!parsed.success) {
      return reply.code(400).send({ error: 'Invalid lyrics' })
    }
    if (!updateDeviceLyrics(user.id, deviceId, parsed.data)) {
      return reply.code(404).send({ error: 'Device offline' })
    }
    return { ok: true }
  })

  app.post('/api/presence/:deviceId/command', async (req, reply) => {
    const user = authUser(req)
    if (!user) return reply.code(401).send({ error: 'Unauthorized' })
    const { deviceId } = req.params as { deviceId: string }
    const parsed = z
      .object({
        type: z.enum([
          'play',
          'pause',
          'toggle',
          'next',
          'prev',
          'seek',
          'volume',
          'mute',
          'shuffle',
          'repeat',
          'rate',
          'cast',
        ]),
        value: z.union([z.number(), z.boolean(), z.string()]).optional(),
      })
      .safeParse(req.body)
    if (!parsed.success) {
      return reply.code(400).send({ error: 'Invalid command' })
    }
    if (!getDevice(user.id, deviceId)) {
      return reply.code(404).send({ error: 'Device offline' })
    }
    // `cast` via command uses value as JSON string of the cast payload
    if (parsed.data.type === 'cast') {
      let castPayload: PresenceCastPayload | undefined
      if (typeof parsed.data.value === 'string') {
        try {
          const raw = JSON.parse(parsed.data.value) as {
            songs?: PresenceSong[]
            index?: number
            startTime?: number
            playing?: boolean
            repeat?: 'off' | 'all' | 'one'
            shuffle?: boolean
          }
          if (Array.isArray(raw.songs) && raw.songs.length) {
            castPayload = {
              songs: raw.songs,
              index: Math.max(0, Number(raw.index) || 0),
              startTime: Math.max(0, Number(raw.startTime) || 0),
              playing: raw.playing !== false,
              repeat: raw.repeat === 'off' || raw.repeat === 'one' ? raw.repeat : 'all',
              shuffle: Boolean(raw.shuffle),
            }
          }
        } catch {
          return reply.code(400).send({ error: 'Invalid cast JSON' })
        }
      }
      if (!castPayload) return reply.code(400).send({ error: 'Cast payload required' })
      const cmd = enqueueCast(user.id, deviceId, castPayload)
      if (!cmd) return reply.code(404).send({ error: 'Device offline' })
      return { ok: true, command: cmd }
    }
    const cmd = enqueueCommand(
      user.id,
      deviceId,
      parsed.data.type as PresenceCommandType,
      parsed.data.value,
    )
    if (!cmd) return reply.code(404).send({ error: 'Device offline' })
    return { ok: true, command: cmd }
  })

  /** Hand queue + position to another Cirrus player (Apple TV). */
  app.post('/api/presence/:deviceId/cast', async (req, reply) => {
    const user = authUser(req)
    if (!user) return reply.code(401).send({ error: 'Unauthorized' })
    const { deviceId } = req.params as { deviceId: string }
    const parsed = z
      .object({
        songs: z.array(presenceSongSchema).min(1).max(1000),
        index: z.number().int().min(0),
        startTime: z.number().min(0).optional().default(0),
        playing: z.boolean().optional().default(true),
        repeat: z.enum(['off', 'all', 'one']).optional().default('all'),
        shuffle: z.boolean().optional().default(false),
      })
      .safeParse(req.body)
    if (!parsed.success) {
      return reply.code(400).send({ error: 'Invalid cast payload' })
    }
    if (!getDevice(user.id, deviceId)) {
      return reply.code(404).send({ error: 'Device offline' })
    }
    const { songs, index, startTime, playing, repeat, shuffle } = parsed.data
    if (index >= songs.length) {
      return reply.code(400).send({ error: 'Cast index out of range' })
    }
    const cmd = enqueueCast(user.id, deviceId, {
      songs: songs as PresenceSong[],
      index,
      startTime,
      playing,
      repeat,
      shuffle,
    })
    if (!cmd) return reply.code(404).send({ error: 'Device offline' })
    return { ok: true, command: cmd }
  })

  app.delete('/api/presence/:deviceId', async (req, reply) => {
    const user = authUser(req)
    if (!user) return reply.code(401).send({ error: 'Unauthorized' })
    const { deviceId } = req.params as { deviceId: string }
    removeDevice(user.id, deviceId)
    return { ok: true }
  })

  /** Live playback state for remotes (token via query for EventSource). */
  app.get('/api/presence/:deviceId/stream', async (req, reply) => {
    const user = authUser(req)
    if (!user) return reply.code(401).send({ error: 'Unauthorized' })
    const { deviceId } = req.params as { deviceId: string }
    if (!getDevice(user.id, deviceId)) {
      return reply.code(404).send({ error: 'Device offline' })
    }

    reply.hijack()
    reply.raw.writeHead(200, sseHeaders(req))
    reply.raw.write(': ok\n\n')

    const unsub = subscribeState(user.id, deviceId, (state) => {
      writeSse(reply, 'state', { state })
    })
    if (!unsub) {
      reply.raw.end()
      return
    }
    const unsubLyrics = subscribeLyrics(user.id, deviceId, (lyrics) => {
      writeSse(reply, 'lyrics', { lyrics })
    })

    const heartbeat = setInterval(() => {
      if (reply.raw.writableEnded) return
      reply.raw.write(': ping\n\n')
    }, 15_000)

    const onClose = () => {
      clearInterval(heartbeat)
      unsub()
      unsubLyrics?.()
    }
    req.raw.on('close', onClose)
  })

  /** Command channel for the player device (SSE — browsers). */
  app.get('/api/presence/:deviceId/commands', async (req, reply) => {
    const user = authUser(req)
    if (!user) return reply.code(401).send({ error: 'Unauthorized' })
    const { deviceId } = req.params as { deviceId: string }
    if (!getDevice(user.id, deviceId)) {
      registerDevice({
        userId: user.id,
        deviceId,
        name: 'Cirrus',
        platform: 'unknown',
      })
    }

    reply.hijack()
    reply.raw.writeHead(200, sseHeaders(req))
    reply.raw.write(': ok\n\n')

    const unsub = subscribeCommands(user.id, deviceId, (command) => {
      writeSse(reply, 'command', { command })
    })
    if (!unsub) {
      reply.raw.end()
      return
    }

    const heartbeat = setInterval(() => {
      if (reply.raw.writableEnded) return
      reply.raw.write(': ping\n\n')
    }, 15_000)

    const onClose = () => {
      clearInterval(heartbeat)
      unsub()
    }
    req.raw.on('close', onClose)
  })

  /**
   * Long-poll command channel — required for iOS/Android.
   * CapacitorHttp cannot stream SSE; EventSource can't send CF Access headers.
   */
  app.get('/api/presence/:deviceId/commands/poll', async (req, reply) => {
    const user = authUser(req)
    if (!user) return reply.code(401).send({ error: 'Unauthorized' })
    const { deviceId } = req.params as { deviceId: string }
    if (!getDevice(user.id, deviceId)) {
      registerDevice({
        userId: user.id,
        deviceId,
        name: 'Cirrus',
        platform: 'unknown',
      })
    }
    const q = req.query as { wait?: string }
    const wait = Math.min(30_000, Math.max(0, Number(q.wait) || 25_000))
    const commands = await pollCommands(user.id, deviceId, wait)
    return { commands }
  })

  // ── Renderers (DLNA receivers) — server-driven playback ──────
  startRendererDiscovery()
  registerOffsetStreamRoute(app)

  /** Formats renderers take as-is; anything else is transcoded to MP3 */
  const RENDERER_NATIVE_MIME: Record<string, string> = {
    flac: 'audio/flac',
    mp3: 'audio/mpeg',
    wav: 'audio/wav',
    aif: 'audio/aiff',
    aiff: 'audio/aiff',
    m4a: 'audio/mp4',
    alac: 'audio/mp4',
    aac: 'audio/aac',
    dsf: 'audio/x-dsf',
    dff: 'audio/x-dff',
    wma: 'audio/x-ms-wma',
  }
  /** How LAN devices reach this Cirrus server (built-in library streams) */
  const LAN_BASE = (process.env.CIRRUS_LAN_URL || '').trim().replace(/\/+$/, '')

  const randomKey = () => Math.random().toString(36).slice(2, 14)

  async function rendererContext(
    user: UserRecord,
  ): Promise<RendererContext | { error: string }> {
    if (!user.serverConfig) return { error: 'Connect a music server first' }
    const cfg = decryptServerConfig(user.serverConfig, JWT_SECRET)
    const { createHash } = await import('node:crypto')
    const local = cfg.kind === 'local'

    let base: string
    let auth: () => { params: Record<string, string>; key: string }
    if (local) {
      if (!LAN_BASE) {
        return { error: 'Set CIRRUS_LAN_URL so the receiver can reach this server' }
      }
      base = LAN_BASE
      const token = signToken(user)
      auth = () => {
        const key = randomKey()
        return { params: { access_token: token, n: key }, key }
      }
    } else {
      const configuredLan = (cfg.lanUrl || '').replace(/\/+$/, '')
      const lan = configuredLan ? await reachableLanBase(configuredLan) : null
      if (!lan && cfg.cloudflare?.mode && cfg.cloudflare.mode !== 'none') {
        return {
          error: configuredLan
            ? `Your music server's local network URL (${configuredLan}) isn't answering`
            : "The receiver can't get through Cloudflare Access — add your music server's local network URL in settings",
        }
      }
      base = lan || cfg.url.replace(/\/+$/, '')
      auth = (): { params: Record<string, string>; key: string } => {
        const salt = randomKey()
        if (cfg.legacyAuth) {
          return {
            params: {
              u: cfg.username,
              p: `enc:${Buffer.from(cfg.password).toString('hex')}`,
              n: salt,
            },
            key: salt,
          }
        }
        return {
          params: {
            u: cfg.username,
            t: createHash('md5').update(cfg.password + salt).digest('hex'),
            s: salt,
          },
          key: salt,
        }
      }
    }

    const restUrl = (root: string, endpoint: string, params: Record<string, string>) => {
      const u = new URL(`${root}/rest/${endpoint}`)
      for (const [k, v] of Object.entries({ ...params, v: '1.16.1', c: 'Cirrus' })) {
        u.searchParams.set(k, v)
      }
      return u.toString()
    }

    const coverUrl = (song: PresenceSong) => {
      const coverId = song.coverArt || song.albumId
      return coverId
        ? restUrl(base, 'getCoverArt.view', { ...auth().params, id: coverId, size: '600' })
        : undefined
    }

    const offsetSeek = Boolean(LAN_BASE) && offsetStreamsAvailable()

    const subsonicJson = async (endpoint: string, params: Record<string, string>) => {
      const query = { ...auth().params, ...params, f: 'json' }
      const upstream = local
        ? { base: `http://127.0.0.1:${PORT}`, headers: {} as Record<string, string> }
        : await resolveUpstream(cfg)
      const res = await fetch(restUrl(upstream.base, endpoint, query), {
        headers: upstream.headers,
        signal: AbortSignal.timeout(5000),
      })
      const body = (await res.json()) as { 'subsonic-response'?: SubsonicResponse }
      return body['subsonic-response'] ?? null
    }

    return {
      userId: user.id,
      offsetSeek,
      relink: async (song) => {
        try {
          const found = await subsonicJson('getSong.view', { id: song.id })
          if (found?.status === 'ok' || found?.error?.code !== 70) return song
          const search = (query: string) =>
            subsonicJson('search3.view', {
              query,
              songCount: '40',
              artistCount: '0',
              albumCount: '0',
            }).then((r) => r?.searchResult3?.song ?? [])
          const match =
            matchSong(song, await search(`${song.title} ${song.artist ?? ''}`.trim())) ??
            matchSong(song, await search(song.title))
          if (match) {
            console.log(`[renderer] ${song.title}: id ${song.id} → ${match.id}`)
          }
          return match
        } catch {
          // Can't tell — let the renderer try the id it has
          return song
        }
      },
      media: (song) => {
        const suffix = (song.suffix || '').toLowerCase()
        const nativeMime = RENDERER_NATIVE_MIME[suffix]
        const { params, key } = auth()
        const url = restUrl(base, 'stream.view', {
          ...params,
          id: song.id,
          ...(nativeMime || local ? { format: 'raw' } : { format: 'mp3', maxBitRate: '320' }),
        })
        return {
          url,
          key,
          mime: nativeMime || (local ? 'application/octet-stream' : 'audio/mpeg'),
          raw: Boolean(nativeMime || local),
          offset: 0,
          coverUrl: coverUrl(song),
        }
      },
      offsetMedia: (song, offset) => {
        if (!offsetSeek) return null
        const source = restUrl(local ? `http://127.0.0.1:${PORT}` : base, 'stream.view', {
          ...auth().params,
          id: song.id,
          format: 'raw',
        })
        const key = createOffsetStream(source, offset)
        return {
          url: `${LAN_BASE}/api/renderers/stream/${key}.wav`,
          key,
          mime: 'audio/wav',
          raw: false,
          offset,
          coverUrl: coverUrl(song),
        }
      },
      scrobble: async (song, submission) => {
        const params = { ...auth().params, id: song.id, submission: String(submission), f: 'json' }
        // Built-in library records listens in its own scrobble.view
        if (!local && song.artist) {
          const listen = {
            listenedAt: Math.floor(Date.now() / 1000),
            trackName: song.title,
            artistName: song.artist,
            releaseName: song.album,
            durationMs: song.duration ? song.duration * 1000 : null,
            songId: song.id,
            client: 'cirrus-renderer',
          }
          if (submission) insertListens(user.id, [listen], 'cirrus')
          else setPlayingNow(user.id, listen)
        }
        if (local) {
          await fetch(restUrl(`http://127.0.0.1:${PORT}`, 'scrobble.view', params), {
            signal: AbortSignal.timeout(5000),
          })
          return
        }
        const upstream = await resolveUpstream(cfg)
        await fetch(restUrl(upstream.base, 'scrobble.view', params), {
          headers: upstream.headers,
          signal: AbortSignal.timeout(5000),
        })
      },
    }
  }

  app.get('/api/renderers', async (req, reply) => {
    const user = authUser(req)
    if (!user) return reply.code(401).send({ error: 'Unauthorized' })
    const q = req.query as { refresh?: string }
    const list = await listRenderers(q.refresh === '1')
    return {
      renderers: list.map((r) => ({
        id: r.id,
        name: r.name,
        model: r.model,
        manufacturer: r.manufacturer,
        host: r.host,
        deviceId: rendererDeviceId(r),
        session: rendererSessionSummary(r.id, user.id),
      })),
    }
  })

  /** Hand a queue to a renderer (or update it without restarting the current track) */
  app.post('/api/renderers/:id/session', async (req, reply) => {
    const user = authUser(req)
    if (!user) return reply.code(401).send({ error: 'Unauthorized' })
    const { id } = req.params as { id: string }
    const parsed = z
      .object({
        songs: z.array(presenceSongSchema).min(1).max(1000),
        index: z.number().int().min(0),
        startTime: z.number().min(0).optional(),
        playing: z.boolean().optional(),
        repeat: z.enum(['off', 'all', 'one']).optional(),
        /** Track the client last saw playing — a mismatch means its view is stale */
        expectSongId: z.string().optional(),
        /**
         * Pick up a Cirrus stream the receiver is already playing instead of
         * loading this queue's track. `require`: do nothing if there isn't one.
         */
        join: z.enum(['prefer', 'require']).optional(),
      })
      .safeParse(req.body)
    if (!parsed.success || parsed.data.index >= parsed.data.songs.length) {
      return reply.code(400).send({ error: 'Invalid queue' })
    }
    const { songs, index, startTime, playing, repeat, expectSongId, join } = parsed.data
    const existing = getRendererSession(id)
    if (existing && existing.ctx.userId === user.id && expectSongId) {
      const current = existing.queue[existing.index]?.id
      if (current && current !== expectSongId) {
        return reply.code(409).send({
          error: 'Receiver moved on',
          deviceId: existing.deviceId,
          state: getDevice(user.id, existing.deviceId)?.state ?? null,
        })
      }
    }
    const renderer = await getRenderer(id)
    if (!renderer) return reply.code(404).send({ error: 'Receiver not found on the network' })
    const ctx = await rendererContext(user)
    if ('error' in ctx) return reply.code(400).send({ error: ctx.error })

    const orphaned = !existing || (existing.ctx.userId === user.id && !existing.loadedOnRenderer)
    const probe = () => probeLiveStream(renderer)
    const found =
      join && orphaned
        ? await (existing ? existing.exec(probe) : probe()).catch(() => null)
        : null
    // A stale id is the receiver stuck on "Unable to play" — nothing to join
    const live = found && (await ctx.relink(found.song))?.id === found.song.id ? found : null
    if (join === 'require' && !live) {
      return reply.code(409).send({ error: `Nothing to pick up on ${renderer.name}` })
    }

    const session = ensureRendererSession(renderer, ctx)
    try {
      await session.exec(() =>
        live
          ? session.adopt(live, songs as PresenceSong[], index, repeat)
          : session.setQueue(songs as PresenceSong[], index, { startTime, playing, repeat }),
      )
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      return reply.code(502).send({ error: `${renderer.name}: ${msg}` })
    }
    return {
      deviceId: session.deviceId,
      joined: Boolean(live),
      state: getDevice(user.id, session.deviceId)?.state ?? null,
    }
  })

  app.delete('/api/renderers/:id/session', async (req, reply) => {
    const user = authUser(req)
    if (!user) return reply.code(401).send({ error: 'Unauthorized' })
    const { id } = req.params as { id: string }
    const session = getRendererSession(id)
    if (session && session.ctx.userId === user.id) {
      await session.exec(() => session.stop()).catch(() => {})
    }
    return { ok: true }
  })

  // Local OpenSubsonic API (replaces Navidrome when music is mounted)
  registerListenRoutes(app, { authUser })
  registerAcquireRoutes(app, { authUser })
  const musicServerDeps = {
    authUser,
    serverConfig: (user: UserRecord) =>
      user.serverConfig ? decryptServerConfig(user.serverConfig, JWT_SECRET) : null,
    resolveUpstream,
  }
  registerNavidromeRoutes(app, musicServerDeps)
  registerRecommendRoutes(app, musicServerDeps)

  registerSubsonicRoutes(app, {
    jwtSecret: JWT_SECRET,
    jwtVerify: (token) => {
      try {
        return jwt.verify(token, JWT_SECRET) as { sub: string }
      } catch {
        return null
      }
    },
  })

  const serverConfigSchema = z.object({
    name: z.string().min(1),
    // http(s) URL, or __cirrus_local__ for built-in library
    url: z.string().min(1),
    lanUrl: z.string().optional(),
    username: z.string().min(1),
    password: z.string().min(1),
    legacyAuth: z.boolean().optional().default(false),
    kind: z.enum(['local', 'external']).optional(),
    cloudflare: z
      .object({
        mode: z.enum(['none', 'service-token', 'jwt', 'custom']),
        clientId: z.string().optional().default(''),
        clientSecret: z.string().optional().default(''),
        jwt: z.string().optional().default(''),
        customHeaders: z.record(z.string(), z.string()).optional().default({}),
      })
      .optional(),
  })

  function isLocalLibraryCfg(body: {
    url: string
    kind?: string
  }): boolean {
    return body.kind === 'local' || body.url.trim() === '__cirrus_local__'
  }

  function normalizeServerBody(body: z.infer<typeof serverConfigSchema>) {
    const local = isLocalLibraryCfg(body)
    if (!local) {
      const u = body.url.trim()
      if (!/^https?:\/\/.+/i.test(u)) {
        throw new Error('URL must start with http:// or https://')
      }
    }
    const lanUrl = local ? '' : (body.lanUrl ?? '').trim().replace(/\/+$/, '')
    if (lanUrl && !/^https?:\/\/.+/i.test(lanUrl)) {
      throw new Error('Local network URL must start with http:// or https://')
    }
    return {
      name: body.name.trim(),
      url: local ? '__cirrus_local__' : body.url.trim().replace(/\/+$/, ''),
      lanUrl,
      username: body.username.trim(),
      password: body.password,
      legacyAuth: body.legacyAuth ?? false,
      kind: local ? ('local' as const) : ('external' as const),
      cloudflare: {
        mode: local ? ('none' as const) : (body.cloudflare?.mode ?? ('none' as const)),
        clientId: (body.cloudflare?.clientId ?? '').trim(),
        clientSecret: (body.cloudflare?.clientSecret ?? '').trim(),
        jwt: (body.cloudflare?.jwt ?? '').trim(),
        customHeaders: body.cloudflare?.customHeaders ?? {},
      },
    }
  }

  /** Ping a music server with CF headers applied server-side (for setup / test). */
  async function pingMusicServer(cfg: ReturnType<typeof normalizeServerBody>) {
    if (cfg.kind === 'local' || cfg.url === '__cirrus_local__') {
      const lib = libraryStats()
      if (!lib.enabled) {
        throw new Error(
          'Local library is not available. Mount your music folder (CIRRUS_MUSIC_PATH=/music) and restart.',
        )
      }
      if (!lib.ready) {
        // Trigger scan and allow connect — UI can show empty until scan finishes
        void startLibraryScan(false)
        return {
          type: 'cirrus',
          version: '1.16.1',
          serverVersion: '1.0.0',
          openSubsonic: true,
        }
      }
      return {
        type: 'cirrus',
        version: '1.16.1',
        serverVersion: '1.0.0',
        openSubsonic: true,
      }
    }
    const salt = Math.random().toString(36).slice(2, 14)
    // Simple token auth: md5(password + salt) — same as Subsonic clients
    const { createHash } = await import('node:crypto')
    const token = createHash('md5').update(cfg.password + salt).digest('hex')
    const upstreamRoute = await resolveUpstream(cfg)
    const url = new URL(`${upstreamRoute.base}/rest/ping.view`)
    if (cfg.legacyAuth) {
      url.searchParams.set('u', cfg.username)
      url.searchParams.set('p', cfg.password)
    } else {
      url.searchParams.set('u', cfg.username)
      url.searchParams.set('t', token)
      url.searchParams.set('s', salt)
    }
    url.searchParams.set('v', '1.16.1')
    url.searchParams.set('c', 'Cirrus')
    url.searchParams.set('f', 'json')

    const headers = upstreamRoute.headers
    const upstream = await fetch(url.toString(), {
      method: 'GET',
      headers,
      redirect: 'manual',
    })

    if (upstream.status === 302 || upstream.status === 401 || upstream.status === 403) {
      throw new Error(
        'Cloudflare Access blocked the request (HTTP ' +
          upstream.status +
          '). Check Client ID / Client Secret and that an Access policy allows this Service Token.',
      )
    }
    if (!upstream.ok) {
      throw new Error(`Music server returned HTTP ${upstream.status}`)
    }
    const ct = upstream.headers.get('content-type') || ''
    if (ct.includes('text/html')) {
      throw new Error(
        'Got a Cloudflare login page instead of Subsonic JSON. Service token is missing, wrong, or not allowed by policy.',
      )
    }
    const json = (await upstream.json()) as {
      'subsonic-response'?: {
        status: string
        type?: string
        version?: string
        serverVersion?: string
        openSubsonic?: boolean
        error?: { message?: string }
      }
    }
    const body = json['subsonic-response']
    if (!body) throw new Error('Invalid Subsonic response')
    if (body.status === 'failed') {
      throw new Error(body.error?.message || 'Subsonic authentication failed')
    }
    return {
      type: body.type,
      version: body.version,
      serverVersion: body.serverVersion,
      openSubsonic: body.openSubsonic,
    }
  }

  // ── Per-user music server config ───────────────────
  app.get('/api/me/server', async (req, reply) => {
    const user = authUser(req)
    if (!user) return reply.code(401).send({ error: 'Unauthorized' })
    if (!user.serverConfig) return { server: null }
    return {
      server: decryptServerConfig(user.serverConfig, JWT_SECRET),
    }
  })

  /** Test connection with the form values (does not require a prior save). */
  app.post('/api/me/server/test', async (req, reply) => {
    const user = authUser(req)
    if (!user) return reply.code(401).send({ error: 'Unauthorized' })
    try {
      const body = serverConfigSchema.parse(req.body)
      const cfg = normalizeServerBody(body)
      const info = await pingMusicServer(cfg)
      return { ok: true, ...info }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      return reply.code(400).send({ error: msg })
    }
  })

  app.put('/api/me/server', async (req, reply) => {
    const user = authUser(req)
    if (!user) return reply.code(401).send({ error: 'Unauthorized' })

    let body: z.infer<typeof serverConfigSchema>
    try {
      body = serverConfigSchema.parse(req.body)
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Invalid server config'
      return reply.code(400).send({ error: msg })
    }

    const cfg = normalizeServerBody(body)

    // Verify credentials (incl. CF token) before saving
    try {
      await pingMusicServer(cfg)
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      return reply.code(400).send({ error: msg })
    }

    const stored = encryptServerConfig(cfg, JWT_SECRET)

    mutate((db) => {
      const u = db.users.find((x) => x.id === user.id)
      if (u) u.serverConfig = stored
    })

    return {
      server: decryptServerConfig(stored, JWT_SECRET),
    }
  })

  app.delete('/api/me/server', async (req, reply) => {
    const user = authUser(req)
    if (!user) return reply.code(401).send({ error: 'Unauthorized' })
    mutate((db) => {
      const u = db.users.find((x) => x.id === user.id)
      if (u) u.serverConfig = null
    })
    return { ok: true }
  })

  /**
   * Import liked songs + playlists from a remote Navidrome/Subsonic server
   * into this user's local Cirrus library (metadata match).
   */
  app.post('/api/me/import/navidrome', async (req, reply) => {
    const user = authUser(req)
    if (!user) return reply.code(401).send({ error: 'Unauthorized' })

    if (!libraryEnabled() || !libraryStats().ready) {
      return reply.code(400).send({
        error:
          'Local Cirrus library is empty or disabled. Mount music, rescan, then import.',
      })
    }

    const parsed = z
      .object({
        url: z.string().min(1),
        username: z.string().min(1),
        password: z.string().min(1),
        legacyAuth: z.boolean().optional(),
        importStars: z.boolean().optional(),
        importPlaylists: z.boolean().optional(),
        replacePlaylists: z.boolean().optional(),
        cloudflare: z
          .object({
            mode: z.enum(['none', 'service-token', 'jwt', 'custom']).optional(),
            clientId: z.string().optional(),
            clientSecret: z.string().optional(),
            jwt: z.string().optional(),
            customHeaders: z.record(z.string(), z.string()).optional(),
          })
          .optional(),
      })
      .safeParse(req.body)

    if (!parsed.success) {
      return reply.code(400).send({
        error:
          'Provide remote Navidrome URL, username, and password (optional CF Access fields).',
      })
    }

    try {
      const report = await importFromNavidrome(
        user.id,
        {
          url: parsed.data.url,
          username: parsed.data.username,
          password: parsed.data.password,
          legacyAuth: parsed.data.legacyAuth,
          cloudflare: parsed.data.cloudflare,
        },
        {
          importStars: parsed.data.importStars,
          importPlaylists: parsed.data.importPlaylists,
          replacePlaylists: parsed.data.replacePlaylists,
        },
      )
      return { report }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      return reply.code(400).send({ error: msg })
    }
  })

  // ── Preferences (theme, player, etc.) — synced across devices via account ──
  app.get('/api/me/preferences', async (req, reply) => {
    const user = authUser(req)
    if (!user) return reply.code(401).send({ error: 'Unauthorized' })
    return { preferences: user.preferences || {} }
  })

  // ── Shared playback queue (durable, per account) ──
  app.get('/api/me/queue', async (req, reply) => {
    const user = authUser(req)
    if (!user) return reply.code(401).send({ error: 'Unauthorized' })
    return { queue: readUserQueue(user.id) }
  })

  app.put(
    '/api/me/queue',
    { bodyLimit: 8 * 1024 * 1024 },
    async (req, reply) => {
      const user = authUser(req)
      if (!user) return reply.code(401).send({ error: 'Unauthorized' })
      const normalized = normalizeSyncedQueue(req.body)
      if (!normalized) {
        return reply.code(400).send({ error: 'Invalid queue payload' })
      }
      const result = putUserQueue(user.id, normalized)
      if (!result.accepted) {
        return reply
          .code(409)
          .send({ error: 'Stale queue', queue: result.queue })
      }
      return { queue: result.queue }
    },
  )

  app.delete('/api/me/queue', async (req, reply) => {
    const user = authUser(req)
    if (!user) return reply.code(401).send({ error: 'Unauthorized' })
    deleteUserQueue(user.id)
    return { ok: true }
  })

  /**
   * Translate lyric lines into the listener’s language for under-line display.
   * Auth required to limit abuse of the upstream free translators.
   */
  app.post('/api/lyrics/translate', async (req, reply) => {
    const user = authUser(req)
    if (!user) return reply.code(401).send({ error: 'Unauthorized' })
    const parsed = z
      .object({
        lines: z.array(z.string().max(800)).max(400),
        targetLang: z.string().min(2).max(16).optional(),
      })
      .safeParse(req.body)
    if (!parsed.success) {
      return reply.code(400).send({ error: 'Invalid lyrics payload' })
    }
    try {
      const result = await translateLyricLines(
        parsed.data.lines,
        parsed.data.targetLang,
      )
      return result
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      return reply.code(502).send({ error: msg || 'Translation failed' })
    }
  })

  /** Queue a track with no synced lyrics anywhere for lrcsmith to generate. */
  app.post('/api/lyrics/generate', async (req, reply) => {
    const user = authUser(req)
    if (!user) return reply.code(401).send({ error: 'Unauthorized' })
    const parsed = z
      .object({
        title: z.string().min(1).max(300),
        artist: z.string().max(300).optional(),
        duration: z.number().nonnegative().max(24 * 3600).optional(),
      })
      .safeParse(req.body)
    if (!parsed.success) {
      return reply.code(400).send({ error: 'Invalid song' })
    }
    return { status: requestLyricsGeneration(parsed.data) }
  })

  app.put('/api/me/preferences', async (req, reply) => {
    const user = authUser(req)
    if (!user) return reply.code(401).send({ error: 'Unauthorized' })
    const body = z.object({ preferences: z.record(z.string(), z.unknown()) }).parse(req.body)
    const stamp = new Date().toISOString()
    mutate((db) => {
      const u = db.users.find((x) => x.id === user.id)
      if (u) {
        u.preferences = {
          ...u.preferences,
          ...body.preferences,
          lastSyncedAt: stamp,
        }
      }
    })
    const updated = findUserById(user.id)!
    return { preferences: updated.preferences, user: publicUser(updated) }
  })

  /** Update display name / profile fields stored on the account */
  app.put('/api/me/profile', async (req, reply) => {
    const user = authUser(req)
    if (!user) return reply.code(401).send({ error: 'Unauthorized' })
    const body = z
      .object({
        displayName: z.string().max(64).optional(),
      })
      .parse(req.body)
    mutate((db) => {
      const u = db.users.find((x) => x.id === user.id)
      if (!u) return
      u.preferences = {
        ...u.preferences,
        ...(body.displayName !== undefined
          ? { displayName: body.displayName.trim() }
          : {}),
        lastSyncedAt: new Date().toISOString(),
      }
    })
    const updated = findUserById(user.id)!
    return { user: publicUser(updated) }
  })

  /** Change password for the Cirrus account (not the music server) */
  app.post('/api/me/password', async (req, reply) => {
    const user = authUser(req)
    if (!user) return reply.code(401).send({ error: 'Unauthorized' })
    const body = z
      .object({
        currentPassword: z.string().min(1),
        newPassword: z.string().min(8).max(128),
      })
      .parse(req.body)

    if (!(await bcrypt.compare(body.currentPassword, user.passwordHash))) {
      return reply.code(401).send({ error: 'Current password is incorrect' })
    }
    const passwordHash = await bcrypt.hash(body.newPassword, 12)
    mutate((db) => {
      const u = db.users.find((x) => x.id === user.id)
      if (u) u.passwordHash = passwordHash
    })
    return { ok: true }
  })

  /** Self-service account deletion (App Store Guideline 5.1.1) */
  app.delete('/api/me', async (req, reply) => {
    const user = authUser(req)
    if (!user) return reply.code(401).send({ error: 'Unauthorized' })
    if (user.role === 'admin' && adminCount() <= 1) {
      return reply
        .code(400)
        .send({
          error:
            'Cannot delete the last admin account. Promote another admin first, or wipe the server data directory.',
        })
    }
    deleteUserQueue(user.id)
    deleteUser(user.id)
    return { ok: true }
  })

  /**
   * Music-server proxy — required for Cloudflare Zero Trust service tokens.
   * Browsers cannot reliably attach CF-Access-* headers to <audio>/<img>, and
   * cross-origin SW injection often fails CORS ("TypeError: Load failed").
   * The API injects tokens server-side; media stays same-origin to Cirrus.
   *
   *   Browser → /api/proxy/rest/stream.view?...
   *          → https://navidrome.../rest/stream.view?...  (+ CF headers)
   */
  app.route({
    method: ['GET', 'HEAD'],
    url: '/api/proxy/*',
    handler: async (req, reply) => {
      // Long media streams must not be killed mid-track
      req.raw.setTimeout?.(0)
      reply.raw.setTimeout?.(0)

      const user = authUser(req)
      if (!user) return reply.code(401).send({ error: 'Unauthorized' })
      if (!user.serverConfig) {
        return reply.code(400).send({ error: 'No music server configured' })
      }

      const cfg = decryptServerConfig(user.serverConfig, JWT_SECRET)
      const rawUrl = req.raw.url || ''
      const suffix = rawUrl.replace(/^\/api\/proxy/, '') || '/'
      const upstreamRoute = await resolveUpstream(cfg)
      const targetUrl = new URL(suffix, upstreamRoute.base + '/')
      targetUrl.searchParams.delete('access_token')

      // Binary / long media → stream. JSON Subsonic API → buffer fully
      // (re-streaming JSON with transfer-encoding caused truncated album payloads).
      const pathLower = targetUrl.pathname.toLowerCase()
      const isMedia =
        pathLower.includes('stream') ||
        pathLower.includes('download') ||
        pathLower.includes('getcoverart') ||
        pathLower.includes('hls') ||
        pathLower.includes('getavatar')

      const upstreamHeaders: Record<string, string> = {
        ...upstreamRoute.headers,
        Accept: isMedia
          ? (req.headers.accept as string) || '*/*'
          : 'application/json, text/javascript, */*',
        Connection: 'keep-alive',
      }
      if (isMedia && req.headers.range) {
        upstreamHeaders.Range = req.headers.range as string
      }

      let upstream: Response
      try {
        upstream = await fetch(targetUrl.toString(), {
          method: req.method,
          headers: upstreamHeaders,
          redirect: 'manual',
        })
      } catch (err) {
        req.log.error({ err, target: targetUrl.origin }, 'proxy upstream failed')
        if (isMedia) {
          serverDiag('proxy-upstream-failed', {
            user: user.username,
            target: targetUrl.origin,
            path: targetUrl.pathname,
            error: err instanceof Error ? err.message : String(err),
          })
        }
        lanReachability.delete(upstreamRoute.base)
        return reply.code(502).send({
          error:
            'Could not reach music server (network error). Check the server URL and Cloudflare tunnel.',
        })
      }

      if (upstream.status === 302 || upstream.status === 401 || upstream.status === 403) {
        return reply.code(502).send({
          error:
            'Cloudflare Access blocked the request. Check Client ID / Client Secret, and that an Access policy allows this Service Token.',
        })
      }

      const ct = upstream.headers.get('content-type') || ''
      if (ct.includes('text/html') && suffix.includes('/rest/')) {
        return reply.code(502).send({
          error:
            'Got Cloudflare Access login page instead of API data. Service token is missing or invalid.',
        })
      }

      reply.header('X-Cirrus-Proxy', '1')

      // ── JSON / API: buffer entire body so clients never see truncated JSON
      if (!isMedia) {
        const buf = Buffer.from(await upstream.arrayBuffer())
        reply.code(upstream.status)
        reply.header(
          'Content-Type',
          ct.includes('json') ? ct : 'application/json; charset=utf-8',
        )
        reply.header('Content-Length', buf.length)
        return reply.send(buf)
      }

      // ── Media: stream with range support
      reply.code(upstream.status)
      for (const h of [
        'content-type',
        'content-length',
        'content-range',
        'accept-ranges',
        'cache-control',
      ]) {
        const v = upstream.headers.get(h)
        if (v) reply.header(h, v)
      }
      // Covers are static per id+size — long cache so grids don't re-download
      if (pathLower.includes('getcoverart') && upstream.ok) {
        reply.header('Cache-Control', 'public, max-age=604800, immutable')
      }
      // Do NOT forward transfer-encoding — Node re-encodes the stream
      reply.header('X-Accel-Buffering', 'no')

      if (req.method === 'HEAD' || !upstream.body) {
        return reply.send()
      }

      const nodeStream = Readable.fromWeb(
        upstream.body as import('stream/web').ReadableStream,
      )
      req.raw.on('close', () => {
        try {
          nodeStream.destroy()
        } catch {
          /* ignore */
        }
      })
      return reply.send(nodeStream)
    },
  })

  registerBeetsRoutes(app, { requireAdmin })

  // Public privacy policy (required for App Store; must not depend on private GitHub).
  const privacyMdPath = join(__dirname, '../../PRIVACY.md')
  app.get('/privacy', async (_req, reply) => {
    if (!existsSync(privacyMdPath)) {
      return reply.code(404).type('text/plain').send('Privacy policy not found')
    }
    const md = readFileSync(privacyMdPath, 'utf8')
    const esc = md
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
    const withLinks = esc.replace(
      /\[([^\]]+)\]\((https?:\/\/[^)]+)\)/g,
      '<a href="$2" rel="noopener noreferrer">$1</a>',
    )
    const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Cirrus Privacy Policy</title>
  <style>
    :root { color-scheme: light dark; }
    body { font-family: ui-sans-serif, system-ui, -apple-system, Segoe UI, sans-serif;
      line-height: 1.55; max-width: 40rem; margin: 2rem auto; padding: 0 1.25rem;
      color: #e8e6e3; background: #121212; white-space: pre-wrap; }
    @media (prefers-color-scheme: light) {
      body { color: #1a1a1a; background: #fafafa; }
    }
    a { color: #7aa2ff; }
  </style>
</head>
<body>${withLinks}</body>
</html>`
    return reply
      .type('text/html; charset=utf-8')
      .header('Cache-Control', 'public, max-age=3600')
      .send(html)
  })

  // Serve SPA in production.
  // Cache policy matters here: hashed /assets are immutable, but index.html
  // and sw.js must ALWAYS revalidate — otherwise browsers/CDNs (Cloudflare)
  // pin users to an old UI build long after the container updates.
  const webDist = join(__dirname, '../../dist')
  if (existsSync(webDist)) {
    await app.register(fastifyStatic, {
      root: webDist,
      wildcard: false,
      cacheControl: false,
      setHeaders: (res, filePath) => {
        if (/[\\/]assets[\\/]/.test(filePath)) {
          res.setHeader('Cache-Control', 'public, max-age=31536000, immutable')
        } else if (filePath.endsWith('.html') || filePath.endsWith('sw.js')) {
          res.setHeader('Cache-Control', 'no-cache')
        } else {
          res.setHeader('Cache-Control', 'public, max-age=3600')
        }
      },
    })
    app.setNotFoundHandler((req, reply) => {
      if (req.url.startsWith('/api') || req.url.startsWith('/rest')) {
        return reply.code(404).send({ error: 'Not found' })
      }
      return reply.sendFile('index.html')
    })
  }

  await app.listen({ port: PORT, host: HOST })
  serverDiag('server-started', { build: readWebBuild(webDist) })
  if (libraryEnabled()) setTimeout(warmWordIndex, 2000)
  const lib = libraryStats()
  console.log(`
  ╔══════════════════════════════════════╗
  ║         C I R R U S  A P I           ║
  ║   Accounts · local library · proxy   ║
  ╚══════════════════════════════════════╝
  → http://localhost:${PORT}
  UI build: ${readWebBuild(webDist)}  (started ${STARTED_AT})
  Register: ${ALLOW_REGISTER ? 'enabled' : 'disabled'}
  Data: ${process.env.CIRRUS_DATA || join(__dirname, '../../data')}
  Library: ${lib.enabled ? `enabled (${lib.songs} songs)` : 'disabled (mount CIRRUS_MUSIC_PATH)'}
  Subsonic: /rest/*
  `)
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
