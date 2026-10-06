/**
 * beets (https://beets.io) runner for the admin "Library tools" page.
 *
 * Cirrus never passes free-form arguments to beets: the client picks an
 * action id from ACTIONS and the server builds the argv. One job at a time,
 * because beets holds an exclusive lock on its library.db.
 */
import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { accessSync, constants, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { readdir } from 'node:fs/promises'
import { extname, join } from 'node:path'
import { randomUUID } from 'node:crypto'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { DatabaseSync } from 'node:sqlite'
import { DATA_DIR } from '../db.js'
import { MUSIC_PATHS, getLibraryDb, libraryEnabled } from './db.js'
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

const AUDIO_EXT = new Set([
  '.mp3', '.flac', '.m4a', '.aac', '.ogg', '.oga', '.opus', '.wav', '.aiff', '.aif',
  '.wma', '.ape', '.wv', '.mpc', '.alac', '.dsf',
])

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

plugins: musicbrainz mbsync fetchart embedart lastgenre replaygain lyrics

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

// ── Progress helpers ────────────────────────────────────

async function countAudioFiles(dir: string): Promise<number> {
  let n = 0
  const stack = [dir]
  while (stack.length) {
    const d = stack.pop()!
    let entries
    try {
      entries = await readdir(d, { withFileTypes: true })
    } catch {
      continue
    }
    for (const e of entries) {
      if (e.isDirectory()) stack.push(join(d, e.name))
      else if (AUDIO_EXT.has(extname(e.name).toLowerCase())) n++
    }
  }
  return n
}

/** Count rows from `beet ls` (items, or albums with -a). */
function countBeets(albums: boolean): Promise<number | null> {
  return new Promise((resolve) => {
    let n = 0
    const child = spawn(
      BEETS_CMD[0],
      [...BEETS_CMD.slice(1), 'ls', ...(albums ? ['-a'] : []), '-f', '.'],
      { stdio: ['ignore', 'pipe', 'ignore'], env: { ...process.env, BEETSDIR: BEETS_DIR } },
    )
    child.stdout.on('data', (chunk: Buffer) => {
      for (const b of chunk) if (b === 10) n++
    })
    child.on('error', () => resolve(null))
    child.on('close', (code) => resolve(code === 0 ? n : null))
  })
}

// ── Actions ─────────────────────────────────────────────

interface ActionOptions {
  asis?: boolean
}

type Unit = 'songs' | 'albums'

interface StepProgress {
  unit: Unit
  /** Counted before the step starts */
  total?: () => Promise<number | null>
  /** Output line that announces the total, e.g. "Analyzing 12 albums" */
  totalFrom?: RegExp
  /** Each matching line advances `done` by 1, or by capture group 1 */
  tick?: RegExp
  /** Line carrying both counts, e.g. lrcsmith's "[3/40]" */
  absolute?: RegExp
}

interface Step {
  argv: string[]
  label: string
  progress?: StepProgress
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
  steps: (opts: ActionOptions) => Step[]
}

const beet = (...args: string[]) => [...BEETS_CMD, ...args]

// Trailing `beet write` steps: replaygain (auto during import, and when it
// skips already-analysed albums) only updates library.db, not the file tags.
const writeStep: Step = { argv: beet('write'), label: 'Writing tags to files' }

const IMPORT_TICK = /\((\d+) items?\)\s*$/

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
      {
        argv: beet('import', '-q', ...(o.asis ? ['--quiet-fallback=asis'] : []), BEETS_INBOX),
        label: 'Importing',
        progress: { unit: 'songs', total: () => countAudioFiles(BEETS_INBOX), tick: IMPORT_TICK },
      },
      writeStep,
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
      {
        argv: beet('import', '-q', '--incremental', '--quiet-fallback=asis', BEETS_LIBRARY),
        label: 'Importing',
        progress: { unit: 'songs', total: () => countAudioFiles(BEETS_LIBRARY), tick: IMPORT_TICK },
      },
      writeStep,
    ],
  },
  {
    id: 'update',
    label: 'Sync beets with files',
    description: 'Pick up tag edits and deleted files made outside beets.',
    group: 'import',
    destructive: false,
    rescan: false,
    steps: () => [{ argv: beet('update'), label: 'Checking files' }],
  },
  {
    id: 'mbsync',
    label: 'Refresh metadata',
    description: 'Re-pull MusicBrainz data for matched albums and write it to the files.',
    group: 'metadata',
    destructive: true,
    rescan: true,
    steps: () => [{ argv: beet('mbsync'), label: 'Refreshing from MusicBrainz' }],
  },
  {
    id: 'art',
    label: 'Fetch & embed cover art',
    description: 'Download missing covers and embed them in the files.',
    group: 'metadata',
    destructive: true,
    rescan: true,
    steps: () => [
      {
        argv: beet('fetchart'),
        label: 'Fetching covers',
        progress: {
          unit: 'albums',
          total: () => countBeets(true),
          tick: /^(?!fetchart:).+: (found album art|has album art|no art found)/,
        },
      },
      {
        argv: beet('embedart', '-y'),
        label: 'Embedding covers',
        progress: {
          unit: 'albums',
          total: () => countBeets(true),
          tick: /^embedart: Embedding album art into /,
        },
      },
    ],
  },
  {
    id: 'lyrics',
    label: 'Fetch lyrics',
    description: 'Embed lyrics from LRCLIB (synced when available) for tracks without them.',
    group: 'metadata',
    destructive: true,
    rescan: true,
    steps: () => [
      {
        argv: beet('lyrics'),
        label: 'Fetching lyrics',
        progress: {
          unit: 'songs',
          total: () => countBeets(false),
          tick: /Fetching lyrics for |Lyrics already present: /,
        },
      },
    ],
  },
  {
    id: 'genres',
    label: 'Fill genres',
    description: 'Set genres from Last.fm tags.',
    group: 'metadata',
    destructive: true,
    rescan: true,
    steps: () => [
      {
        argv: beet('lastgenre'),
        label: 'Looking up genres',
        progress: { unit: 'albums', total: () => countBeets(true), tick: /^lastgenre: / },
      },
    ],
  },
  {
    id: 'replaygain',
    label: 'Calculate ReplayGain',
    description: 'Analyse loudness and write track + album gain for anything missing it.',
    group: 'metadata',
    destructive: true,
    rescan: true,
    steps: () => [
      {
        argv: beet('replaygain', '-a'),
        label: 'Analysing albums',
        progress: {
          unit: 'albums',
          totalFrom: /Analyzing (\d+) albums?/,
          tick: /^replaygain: (analyzing |Skipping )/,
        },
      },
      {
        argv: beet('replaygain', 'singleton:true'),
        label: 'Analysing singles',
        progress: {
          unit: 'songs',
          totalFrom: /Analyzing (\d+) tracks?/,
          tick: /^replaygain: (analyzing |Skipping )/,
        },
      },
      writeStep,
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
    steps: () => [
      {
        argv: [...(LRCSMITH_CMD ?? []), BEETS_LIBRARY],
        label: 'Generating synced lyrics',
        progress: {
          unit: 'songs',
          totalFrom: /(\d+) track\(s\) need synced lyrics/,
          absolute: /\[(\d+)\/(\d+)\]/,
        },
      },
    ],
  },
  {
    id: 'move-preview',
    label: 'Preview folder changes',
    description: 'Show which files would move to match the path format. Nothing is changed.',
    group: 'files',
    destructive: false,
    rescan: false,
    steps: () => [{ argv: beet('move', '-p'), label: 'Checking paths' }],
  },
  {
    id: 'move',
    label: 'Organise folders',
    description: 'Move and rename files to match the path format.',
    group: 'files',
    destructive: true,
    rescan: true,
    steps: () => [{ argv: beet('move'), label: 'Moving files' }],
  },
  {
    id: 'unmatched',
    label: 'Albums without a match',
    description: 'List albums beets imported as-is (no MusicBrainz ID).',
    group: 'report',
    destructive: false,
    rescan: false,
    steps: () => [
      {
        argv: beet('ls', '-a', '-f', '$albumartist — $album  [$path]', 'mb_albumid::^$'),
        label: 'Listing',
      },
    ],
  },
  {
    id: 'stats',
    label: 'Library stats',
    description: 'Track count, size and total time as beets sees it.',
    group: 'report',
    destructive: false,
    rescan: false,
    steps: () => [{ argv: beet('stats'), label: 'Counting' }],
  },
]

// ── Jobs ────────────────────────────────────────────────

type JobStatus = 'running' | 'done' | 'failed' | 'cancelled'

interface JobProgress {
  step: number
  steps: number
  label: string
  unit: Unit | null
  done: number
  /** null while counting or when the step has no countable output */
  total: number | null
  stepStartedAt: string
}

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
  progress: JobProgress | null
  /** Rules for the step currently running */
  rules: StepProgress | null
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
    progress: j.progress,
  }
}

function trackProgress(job: Job, line: string) {
  const p = job.progress
  const r = job.rules
  if (!p || !r) return
  if (r.absolute) {
    const m = line.match(r.absolute)
    if (m) {
      p.done = Number(m[1])
      p.total = Number(m[2])
      return
    }
  }
  if (r.totalFrom) {
    const m = line.match(r.totalFrom)
    if (m) {
      p.total = Number(m[1])
      return
    }
  }
  if (r.tick) {
    const m = line.match(r.tick)
    if (m) p.done += m[1] && /^\d+$/.test(m[1]) ? Number(m[1]) : 1
  }
  if (p.total !== null && p.done > p.total) p.total = p.done
}

function pushLine(job: Job, line: string) {
  job.lines.push(line)
  if (job.lines.length > MAX_LINES) {
    job.lines.shift()
    job.dropped++
  }
  trackProgress(job, line)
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
  const steps = def.steps(opts)
  let code = 0
  for (const [i, step] of steps.entries()) {
    const prev = job.progress
    job.rules = step.progress ?? null
    job.progress = {
      step: i + 1,
      steps: steps.length,
      label: step.label,
      unit: step.progress?.unit ?? null,
      done: 0,
      total: null,
      stepStartedAt: new Date().toISOString(),
    }
    // Uncounted follow-up steps (e.g. `beet write`) keep showing the last count.
    if (!step.progress && prev?.unit) {
      Object.assign(job.progress, { unit: prev.unit, done: prev.done, total: prev.total })
    }
    if (step.progress?.total) {
      const total = await step.progress.total()
      if (current?.cancelled) break
      job.progress.total = total
      job.progress.stepStartedAt = new Date().toISOString()
    }
    code = await runStep(step.argv, job)
    if (code !== 0 || current?.cancelled) break
    if (job.progress.total !== null) job.progress.done = job.progress.total
  }
  job.rules = null
  const cancelled = Boolean(current?.cancelled)
  job.exitCode = code
  job.status = cancelled ? 'cancelled' : code === 0 ? 'done' : 'failed'
  job.endedAt = new Date().toISOString()
  current = null
  needsCache = null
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
    progress: null,
    rules: null,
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

// ── What needs doing ────────────────────────────────────

interface Need {
  count: number
  of: number | null
  unit: Unit
  text: string
  /** Shown instead when count is 0 */
  clear?: string
}

interface Needs {
  computedAt: string
  beetsSongs: number | null
  beetsAlbums: number | null
  librarySongs: number | null
  items: Record<string, Need[]>
  error: string | null
}

let needsCache: { at: number; value: Needs } | null = null
const NEEDS_TTL = 30_000

function beetsDbPath(): string {
  try {
    const m = readFileSync(CONFIG_PATH, 'utf8').match(/^library:\s*(.+?)\s*$/m)
    if (m) return m[1].replace(/^['"]|['"]$/g, '')
  } catch {
    /* default below */
  }
  return join(BEETS_DIR, 'library.db')
}

function num(db: DatabaseSync, sql: string): number {
  const row = db.prepare(sql).get() as { n: number | null } | undefined
  return Number(row?.n ?? 0)
}

async function computeNeeds(): Promise<Needs> {
  const items: Record<string, Need[]> = {}
  const add = (id: string, need: Need) => (items[id] ??= []).push(need)
  let beetsSongs: number | null = null
  let beetsAlbums: number | null = null
  let librarySongs: number | null = null
  let error: string | null = null

  if (existsSync(BEETS_INBOX)) {
    const n = await countAudioFiles(BEETS_INBOX)
    add('import', { count: n, of: null, unit: 'songs', text: 'waiting in the inbox', clear: 'Inbox is empty' })
  }

  if (libraryEnabled()) {
    try {
      const lib = getLibraryDb()
      librarySongs = num(lib, 'SELECT COUNT(*) AS n FROM songs')
      const unsynced = num(lib, 'SELECT COUNT(*) AS n FROM songs WHERE lyrics_synced = 0')
      add('lrcsmith', {
        count: unsynced,
        of: librarySongs,
        unit: 'songs',
        text: 'have no synced lyrics from any source',
        clear: 'Every song has synced lyrics',
      })
    } catch (e) {
      error = `Cirrus index: ${e instanceof Error ? e.message : String(e)}`
    }
  }

  const dbPath = beetsDbPath()
  if (existsSync(dbPath)) {
    let db: DatabaseSync | null = null
    try {
      db = new DatabaseSync(dbPath, { readOnly: true })
      const albumCols = new Set(
        (db.prepare('PRAGMA table_info(albums)').all() as { name: string }[]).map((c) => c.name),
      )
      const genreCol = albumCols.has('genres') ? 'genres' : 'genre'
      beetsSongs = num(db, 'SELECT COUNT(*) AS n FROM items')
      beetsAlbums = num(db, 'SELECT COUNT(*) AS n FROM albums')
      const of = { songs: beetsSongs, albums: beetsAlbums }
      add('art', {
        count: num(db, "SELECT COUNT(*) AS n FROM albums WHERE artpath IS NULL OR artpath = ''"),
        of: of.albums,
        unit: 'albums',
        text: 'missing a cover',
        clear: 'Every album has a cover',
      })
      add('lyrics', {
        count: num(db, "SELECT COUNT(*) AS n FROM items WHERE lyrics IS NULL OR lyrics = ''"),
        of: of.songs,
        unit: 'songs',
        text: 'have no lyrics',
        clear: 'Every song has lyrics',
      })
      add('lyrics', {
        count: num(
          db,
          "SELECT COUNT(*) AS n FROM items WHERE lyrics IS NULL OR lyrics NOT GLOB '*[[][0-9][0-9]:[0-9][0-9]*'",
        ),
        of: of.songs,
        unit: 'songs',
        text: 'have no synced lyrics embedded',
        clear: 'Every song has synced lyrics embedded',
      })
      add('genres', {
        count: num(db, `SELECT COUNT(*) AS n FROM albums WHERE ${genreCol} IS NULL OR ${genreCol} = ''`),
        of: of.albums,
        unit: 'albums',
        text: 'have no genre',
        clear: 'Every album has a genre',
      })
      add('replaygain', {
        count: num(db, 'SELECT COUNT(*) AS n FROM items WHERE rg_track_gain IS NULL'),
        of: of.songs,
        unit: 'songs',
        text: 'missing ReplayGain',
        clear: 'Every song has ReplayGain',
      })
      const unmatched = num(
        db,
        "SELECT COUNT(*) AS n FROM albums WHERE mb_albumid IS NULL OR mb_albumid = ''",
      )
      add('unmatched', { count: unmatched, of: of.albums, unit: 'albums', text: 'have no MusicBrainz match', clear: 'Every album is matched' })
      add('mbsync', {
        count: beetsAlbums - unmatched,
        of: of.albums,
        unit: 'albums',
        text: 'matched and refreshable',
        clear: 'No matched albums to refresh',
      })
    } catch (e) {
      error = `beets library: ${e instanceof Error ? e.message : String(e)}`
    } finally {
      db?.close()
    }
  }

  if (librarySongs !== null) {
    add('adopt', {
      count: Math.max(0, librarySongs - (beetsSongs ?? 0)),
      of: librarySongs,
      unit: 'songs',
      text: 'not managed by beets yet',
      clear: 'beets manages the whole library',
    })
  }

  return { computedAt: new Date().toISOString(), beetsSongs, beetsAlbums, librarySongs, items, error }
}

async function getNeeds(force: boolean): Promise<Needs> {
  if (!force && needsCache && Date.now() - needsCache.at < NEEDS_TTL) return needsCache.value
  const value = await computeNeeds()
  needsCache = { at: Date.now(), value }
  return value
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

  app.get('/api/admin/beets/needs', async (req, reply) => {
    const denied = guard(req)
    if (denied) return reply.code(denied.status).send({ error: denied.error })
    return getNeeds((req.query as { refresh?: string }).refresh === '1')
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
