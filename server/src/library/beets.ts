/**
 * beets (https://beets.io) runner for the admin "Library tools" page.
 *
 * Cirrus never passes free-form arguments to beets: the client picks an
 * action id from ACTIONS and the server builds the argv. One job at a time,
 * because beets holds an exclusive lock on its library.db.
 */
import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { accessSync, constants, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { DATA_DIR } from '../db.js'
import { MUSIC_PATHS, libraryEnabled } from './db.js'
import { startLibraryScan } from './scanner.js'

const BEETS_CMD = splitCmd(process.env.CIRRUS_BEETS_CMD || 'beet')
const BEETS_DIR = process.env.CIRRUS_BEETS_DIR || join(DATA_DIR, 'beets')
const BEETS_LIBRARY = process.env.CIRRUS_BEETS_LIBRARY || MUSIC_PATHS[0] || '/music'
const BEETS_INBOX = process.env.CIRRUS_BEETS_INBOX || '/inbox'
const LRCSMITH_CMD = process.env.CIRRUS_LRCSMITH_CMD
  ? splitCmd(process.env.CIRRUS_LRCSMITH_CMD)
  : null
const CONFIG_PATH = join(BEETS_DIR, 'config.yaml')

const MAX_LINES = 5000
const MAX_JOBS = 12

function splitCmd(raw: string): string[] {
  return raw.trim().split(/\s+/).filter(Boolean)
}

function defaultConfig(): string {
  return `# beets config managed from Cirrus → You → Library tools.
# Docs: https://beets.readthedocs.io/en/stable/reference/config.html
directory: ${BEETS_LIBRARY}
library: ${join(BEETS_DIR, 'library.db')}

import:
  move: yes
  write: yes
  log: ${join(BEETS_DIR, 'import.log')}

paths:
  default: $albumartist/$album%aunique{}%if{$year, ($year)}/$track $title
  singleton: $artist/Singles/$title
  comp: Compilations/$album%aunique{}%if{$year, ($year)}/$track $artist - $title

plugins: musicbrainz fetchart embedart lastgenre replaygain lyrics

fetchart:
  auto: yes
embedart:
  auto: yes
lastgenre:
  auto: yes
replaygain:
  backend: ffmpeg
  auto: yes
lyrics:
  auto: yes
  synced: yes
  sources: [lrclib]
`
}

function ensureConfig() {
  if (existsSync(CONFIG_PATH)) return
  mkdirSync(BEETS_DIR, { recursive: true })
  writeFileSync(CONFIG_PATH, defaultConfig(), 'utf8')
}

// ── Actions ─────────────────────────────────────────────

interface ActionOptions {
  asis?: boolean
}

interface ActionDef {
  id: string
  label: string
  description: string
  group: 'import' | 'metadata' | 'files' | 'report'
  /** Changes tags or moves files — client asks before running */
  destructive: boolean
  /** Kick a Cirrus library scan when the job succeeds */
  rescan: boolean
  available?: () => string | null
  steps: (opts: ActionOptions) => string[][]
}

const beet = (...args: string[]) => [...BEETS_CMD, ...args]

// Trailing `beet write` steps: replaygain (auto during import, and when it
// skips already-analysed albums) only updates library.db, not the file tags.

const ACTIONS: ActionDef[] = [
  {
    id: 'import',
    label: 'Import new music',
    description: `Tag from MusicBrainz, fetch art, lyrics and ReplayGain, then file into the library. Reads ${BEETS_INBOX}.`,
    group: 'import',
    destructive: true,
    rescan: true,
    available: () => (existsSync(BEETS_INBOX) ? null : `Inbox ${BEETS_INBOX} is not mounted`),
    steps: (o) => [
      beet('import', '-q', ...(o.asis ? ['--quiet-fallback=asis'] : []), BEETS_INBOX),
      beet('write'),
    ],
  },
  {
    id: 'adopt',
    label: 'Tag existing library',
    description:
      'Match everything already in the library against MusicBrainz and reorganise folders. Resumable — finished folders are skipped.',
    group: 'import',
    destructive: true,
    rescan: true,
    steps: () => [
      beet('import', '-q', '--incremental', '--quiet-fallback=asis', BEETS_LIBRARY),
      beet('write'),
    ],
  },
  {
    id: 'update',
    label: 'Sync beets with files',
    description: 'Pick up tag edits and deleted files made outside beets.',
    group: 'import',
    destructive: false,
    rescan: false,
    steps: () => [beet('update')],
  },
  {
    id: 'mbsync',
    label: 'Refresh metadata',
    description: 'Re-pull MusicBrainz data for matched albums and write it to the files.',
    group: 'metadata',
    destructive: true,
    rescan: true,
    steps: () => [beet('mbsync')],
  },
  {
    id: 'art',
    label: 'Fetch & embed cover art',
    description: 'Download missing covers and embed them in the files.',
    group: 'metadata',
    destructive: true,
    rescan: true,
    steps: () => [beet('fetchart'), beet('embedart', '-y')],
  },
  {
    id: 'lyrics',
    label: 'Fetch lyrics',
    description: 'Embed lyrics from LRCLIB (synced when available) for tracks without them.',
    group: 'metadata',
    destructive: true,
    rescan: true,
    steps: () => [beet('lyrics')],
  },
  {
    id: 'genres',
    label: 'Fill genres',
    description: 'Set genres from Last.fm tags.',
    group: 'metadata',
    destructive: true,
    rescan: true,
    steps: () => [beet('lastgenre')],
  },
  {
    id: 'replaygain',
    label: 'Calculate ReplayGain',
    description: 'Analyse loudness and write track + album gain for anything missing it.',
    group: 'metadata',
    destructive: true,
    rescan: true,
    steps: () => [
      beet('replaygain', '-a'),
      beet('replaygain', 'singleton:true'),
      beet('write'),
    ],
  },
  {
    id: 'lrcsmith',
    label: 'Generate synced lyrics (lrcsmith)',
    description: 'Write .lrc files for tracks with no synced lyrics anywhere, using vocal alignment.',
    group: 'metadata',
    destructive: true,
    rescan: true,
    available: () => (LRCSMITH_CMD ? null : 'Set CIRRUS_LRCSMITH_CMD on the server'),
    steps: () => [[...(LRCSMITH_CMD ?? []), BEETS_LIBRARY]],
  },
  {
    id: 'move-preview',
    label: 'Preview folder changes',
    description: 'Show which files would move to match the path format. Nothing is changed.',
    group: 'files',
    destructive: false,
    rescan: false,
    steps: () => [beet('move', '-p')],
  },
  {
    id: 'move',
    label: 'Organise folders',
    description: 'Move and rename files to match the path format.',
    group: 'files',
    destructive: true,
    rescan: true,
    steps: () => [beet('move')],
  },
  {
    id: 'unmatched',
    label: 'Albums without a match',
    description: 'List albums beets imported as-is (no MusicBrainz ID).',
    group: 'report',
    destructive: false,
    rescan: false,
    steps: () => [
      beet('ls', '-a', '-f', '$albumartist — $album  [$path]', 'mb_albumid::^$'),
    ],
  },
  {
    id: 'stats',
    label: 'Library stats',
    description: 'Track count, size and total time as beets sees it.',
    group: 'report',
    destructive: false,
    rescan: false,
    steps: () => [beet('stats')],
  },
]

// ── Jobs ────────────────────────────────────────────────

type JobStatus = 'running' | 'done' | 'failed' | 'cancelled'

interface Job {
  id: string
  action: string
  label: string
  status: JobStatus
  startedAt: string
  endedAt: string | null
  exitCode: number | null
  lines: string[]
  /** Lines dropped from the front once MAX_LINES is hit */
  dropped: number
}

const jobs: Job[] = []
let current: { job: Job; child: ChildProcess | null; cancelled: boolean } | null = null

function jobSummary(j: Job) {
  return {
    id: j.id,
    action: j.action,
    label: j.label,
    status: j.status,
    startedAt: j.startedAt,
    endedAt: j.endedAt,
    exitCode: j.exitCode,
    lineCount: j.dropped + j.lines.length,
  }
}

function pushLine(job: Job, line: string) {
  job.lines.push(line)
  if (job.lines.length > MAX_LINES) {
    job.lines.shift()
    job.dropped++
  }
}

function pipeLines(job: Job, stream: NodeJS.ReadableStream | null) {
  if (!stream) return
  let buf = ''
  stream.setEncoding('utf8')
  stream.on('data', (chunk: string) => {
    buf += chunk
    const parts = buf.split(/\r?\n|\r/)
    buf = parts.pop() ?? ''
    for (const p of parts) if (p.trim()) pushLine(job, p)
  })
  stream.on('end', () => {
    if (buf.trim()) pushLine(job, buf)
  })
}

function runStep(argv: string[], job: Job): Promise<number> {
  return new Promise((resolve) => {
    pushLine(job, `$ ${argv.join(' ')}`)
    const child = spawn(argv[0], argv.slice(1), {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, BEETSDIR: BEETS_DIR, PYTHONUNBUFFERED: '1' },
    })
    if (current) current.child = child
    pipeLines(job, child.stdout)
    pipeLines(job, child.stderr)
    child.on('error', (err) => {
      pushLine(job, `Failed to start: ${err.message}`)
      resolve(127)
    })
    child.on('close', (code, signal) => resolve(code ?? (signal ? 130 : 1)))
  })
}

async function runJob(def: ActionDef, opts: ActionOptions, job: Job) {
  let code = 0
  for (const argv of def.steps(opts)) {
    code = await runStep(argv, job)
    if (code !== 0 || current?.cancelled) break
  }
  const cancelled = Boolean(current?.cancelled)
  job.exitCode = code
  job.status = cancelled ? 'cancelled' : code === 0 ? 'done' : 'failed'
  job.endedAt = new Date().toISOString()
  current = null
  if (job.status === 'done' && def.rescan && libraryEnabled()) {
    pushLine(job, 'Starting Cirrus library rescan…')
    void startLibraryScan(false)
  }
}

function startJob(def: ActionDef, opts: ActionOptions): Job {
  ensureConfig()
  const job: Job = {
    id: randomUUID(),
    action: def.id,
    label: def.label,
    status: 'running',
    startedAt: new Date().toISOString(),
    endedAt: null,
    exitCode: null,
    lines: [],
    dropped: 0,
  }
  jobs.unshift(job)
  if (jobs.length > MAX_JOBS) jobs.length = MAX_JOBS
  current = { job, child: null, cancelled: false }
  void runJob(def, opts, job)
  return job
}

function cancelCurrent(): boolean {
  if (!current) return false
  const { child } = current
  current.cancelled = true
  if (child && child.exitCode === null) {
    child.kill('SIGINT')
    setTimeout(() => {
      if (child.exitCode === null) child.kill('SIGKILL')
    }, 5000).unref()
  }
  return true
}

// ── Status ──────────────────────────────────────────────

let versionCache: { at: number; version: string | null; error: string | null } | null = null

function beetsVersion(): Promise<{ version: string | null; error: string | null }> {
  if (versionCache && Date.now() - versionCache.at < 60_000) return Promise.resolve(versionCache)
  return new Promise((resolve) => {
    execFile(
      BEETS_CMD[0],
      [...BEETS_CMD.slice(1), 'version'],
      { timeout: 20_000, env: { ...process.env, BEETSDIR: BEETS_DIR } },
      (err, stdout, stderr) => {
        const m = String(stdout).match(/beets version\s+(\S+)/i)
        const result = m
          ? { version: m[1], error: null }
          : { version: null, error: (err?.message || String(stderr) || 'beets not found').trim() }
        versionCache = { at: Date.now(), ...result }
        resolve(result)
      },
    )
  })
}

function writable(path: string): boolean {
  try {
    accessSync(path, constants.W_OK)
    return true
  } catch {
    return false
  }
}

// ── Routes ──────────────────────────────────────────────

type AdminCheck = (req: FastifyRequest) => { error: string; status: number } | object

export function registerBeetsRoutes(app: FastifyInstance, deps: { requireAdmin: AdminCheck }) {
  const guard = (req: FastifyRequest) => {
    const r = deps.requireAdmin(req)
    return 'error' in r ? (r as { error: string; status: number }) : null
  }

  app.get('/api/admin/beets', async (req, reply) => {
    const denied = guard(req)
    if (denied) return reply.code(denied.status).send({ error: denied.error })
    const { version, error } = await beetsVersion()
    return {
      available: Boolean(version),
      version,
      error,
      libraryDir: BEETS_LIBRARY,
      libraryWritable: writable(BEETS_LIBRARY),
      inbox: BEETS_INBOX,
      inboxExists: existsSync(BEETS_INBOX),
      configPath: CONFIG_PATH,
      actions: ACTIONS.map((a) => ({
        id: a.id,
        label: a.label,
        description: a.description,
        group: a.group,
        destructive: a.destructive,
        unavailable: a.available?.() ?? null,
      })),
      current: current ? jobSummary(current.job) : null,
      jobs: jobs.map(jobSummary),
    }
  })

  app.post('/api/admin/beets/run', async (req, reply) => {
    const denied = guard(req)
    if (denied) return reply.code(denied.status).send({ error: denied.error })
    const body = (req.body || {}) as { action?: string; options?: ActionOptions }
    const def = ACTIONS.find((a) => a.id === body.action)
    if (!def) return reply.code(400).send({ error: 'Unknown action' })
    const blocked = def.available?.()
    if (blocked) return reply.code(400).send({ error: blocked })
    if (current) {
      return reply.code(409).send({ error: `“${current.job.label}” is still running` })
    }
    const job = startJob(def, { asis: Boolean(body.options?.asis) })
    return { job: jobSummary(job) }
  })

  app.get('/api/admin/beets/jobs/:id', async (req, reply) => {
    const denied = guard(req)
    if (denied) return reply.code(denied.status).send({ error: denied.error })
    const { id } = req.params as { id: string }
    const job = jobs.find((j) => j.id === id)
    if (!job) return reply.code(404).send({ error: 'Job not found' })
    const since = Math.max(0, Number((req.query as { since?: string }).since) || 0)
    const start = Math.max(0, since - job.dropped)
    return {
      job: jobSummary(job),
      lines: job.lines.slice(start),
      next: job.dropped + job.lines.length,
    }
  })

  app.post('/api/admin/beets/cancel', async (req, reply) => {
    const denied = guard(req)
    if (denied) return reply.code(denied.status).send({ error: denied.error })
    return { ok: cancelCurrent() }
  })

  app.get('/api/admin/beets/config', async (req, reply) => {
    const denied = guard(req)
    if (denied) return reply.code(denied.status).send({ error: denied.error })
    ensureConfig()
    return { path: CONFIG_PATH, text: readFileSync(CONFIG_PATH, 'utf8') }
  })

  app.put('/api/admin/beets/config', async (req, reply) => {
    const denied = guard(req)
    if (denied) return reply.code(denied.status).send({ error: denied.error })
    if (current) return reply.code(409).send({ error: 'Wait for the running job to finish' })
    const text = (req.body as { text?: unknown })?.text
    if (typeof text !== 'string' || text.length > 200_000) {
      return reply.code(400).send({ error: 'Config text required' })
    }
    mkdirSync(BEETS_DIR, { recursive: true })
    writeFileSync(CONFIG_PATH, text, 'utf8')
    versionCache = null
    return { ok: true }
  })
}
