/**
 * Sound fingerprints for recommendations — tempo, beat strength, rhythm pattern,
 * energy and timbre measured from a 30 s excerpt of each song.
 *
 * Excerpts are streamed from the music server (so file layout doesn't matter)
 * and decoded with ffmpeg. A background job works through the library a few
 * songs at a time, rated and much-played songs first, and resumes after restarts.
 */
import { spawn, spawnSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { ServerConfigStored } from './db.js'
import { DATA_DIR, ensureDataDir } from './db.js'
import type { Upstream } from './navidrome-native.js'

/** Bump when the analysis changes so old fingerprints are redone */
export const SOUND_VERSION = 1

export interface SoundFeatures {
  bpm: number
  /** How dominant the beat is (normalised onset autocorrelation at the beat), 0–1 */
  pulse: number
  /** Detected note/drum onsets per second */
  onsetRate: number
  /** Mean loudness, dBFS */
  energy: number
  /** Spread of loudness over the excerpt, dB */
  dynamics: number
  /** Spectral centroid, log2 Hz */
  brightness: number
  /** Share of power below 150 Hz */
  bass: number
  /** Spectral flatness — tonal (0) to noisy (1) */
  flatness: number
  /** Beat autocorrelation at ¼, ⅓, ½, ⅔, ¾, 1½ and 2 beats, relative to the beat */
  rhythm: number[]
}

// ── Analysis ──

const SR = 22050
const N = 1024
const HOP = 256
const FPS = SR / HOP
const EXCERPT_S = 30
const BANDS = 24
const RHYTHM_RATIOS = [0.25, 1 / 3, 0.5, 2 / 3, 0.75, 1.5, 2]

let fftTables: { cos: Float64Array; sin: Float64Array; rev: Uint32Array; hann: Float64Array } | null =
  null

function tables() {
  if (fftTables) return fftTables
  const cos = new Float64Array(N / 2)
  const sin = new Float64Array(N / 2)
  for (let i = 0; i < N / 2; i++) {
    cos[i] = Math.cos((2 * Math.PI * i) / N)
    sin[i] = -Math.sin((2 * Math.PI * i) / N)
  }
  const bits = Math.log2(N)
  const rev = new Uint32Array(N)
  for (let i = 0; i < N; i++) {
    let r = 0
    for (let b = 0; b < bits; b++) r |= ((i >> b) & 1) << (bits - 1 - b)
    rev[i] = r
  }
  const hann = new Float64Array(N)
  for (let i = 0; i < N; i++) hann[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / N)
  fftTables = { cos, sin, rev, hann }
  return fftTables
}

function fft(re: Float64Array, im: Float64Array) {
  const { cos, sin, rev } = tables()
  for (let i = 0; i < N; i++) {
    const j = rev[i]
    if (j > i) {
      ;[re[i], re[j]] = [re[j], re[i]]
      ;[im[i], im[j]] = [im[j], im[i]]
    }
  }
  for (let size = 2; size <= N; size <<= 1) {
    const half = size >> 1
    const step = N / size
    for (let start = 0; start < N; start += size) {
      for (let k = 0; k < half; k++) {
        const c = cos[k * step]
        const s = sin[k * step]
        const a = start + k
        const b = a + half
        const tr = re[b] * c - im[b] * s
        const ti = re[b] * s + im[b] * c
        re[b] = re[a] - tr
        im[b] = im[a] - ti
        re[a] += tr
        im[a] += ti
      }
    }
  }
}

/** Log-spaced bands 40 Hz–10 kHz for onset detection */
const bandOfBin = (() => {
  const out = new Int16Array(N / 2 + 1).fill(-1)
  const lo = Math.log2(40)
  const hi = Math.log2(10_000)
  for (let k = 1; k <= N / 2; k++) {
    const f = (k * SR) / N
    if (f < 40 || f > 10_000) continue
    out[k] = Math.min(BANDS - 1, Math.floor(((Math.log2(f) - lo) / (hi - lo)) * BANDS))
  }
  return out
})()

const mean = (a: ArrayLike<number>) => {
  let s = 0
  for (let i = 0; i < a.length; i++) s += a[i]
  return a.length ? s / a.length : 0
}

function interp(a: Float64Array, x: number) {
  const i = Math.floor(x)
  if (i < 0 || i + 1 >= a.length) return 0
  return a[i] + (a[i + 1] - a[i]) * (x - i)
}

/** Mono PCM at 22.05 kHz → features, or null if there's too little sound to judge */
export function analyzePcm(x: Float32Array): SoundFeatures | null {
  const frames = Math.floor((x.length - N) / HOP)
  if (frames < FPS * 8) return null
  const { hann } = tables()
  const re = new Float64Array(N)
  const im = new Float64Array(N)
  const band = new Float64Array(BANDS)
  const prev = new Float64Array(BANDS)
  const onset = new Float64Array(frames)
  const loud: number[] = []
  let centroid = 0
  let bass = 0
  let flat = 0
  let voiced = 0
  const norm = (N / 2) ** 2

  for (let f = 0; f < frames; f++) {
    const off = f * HOP
    let sq = 0
    for (let i = 0; i < N; i++) {
      const v = x[off + i]
      sq += v * v
      re[i] = v * hann[i]
      im[i] = 0
    }
    const db = 10 * Math.log10(sq / N + 1e-12)
    fft(re, im)
    band.fill(0)
    let total = 0
    let weighted = 0
    let low = 0
    let logSum = 0
    for (let k = 1; k <= N / 2; k++) {
      const p = (re[k] * re[k] + im[k] * im[k]) / norm
      const hz = (k * SR) / N
      total += p
      weighted += p * hz
      if (hz < 150) low += p
      logSum += Math.log(p + 1e-12)
      const b = bandOfBin[k]
      if (b >= 0) band[b] += p
    }
    let flux = 0
    for (let b = 0; b < BANDS; b++) {
      const l = Math.log1p(1000 * band[b])
      if (f > 0 && l > prev[b]) flux += l - prev[b]
      prev[b] = l
    }
    onset[f] = flux
    if (db > -60 && total > 0) {
      voiced++
      loud.push(db)
      centroid += weighted / total
      bass += low / total
      flat += Math.exp(logSum / (N / 2)) / (total / (N / 2))
    }
  }
  if (voiced < FPS * 5) return null

  // Onset envelope minus its local average, so sustained loudness isn't "rhythm"
  const W = 16
  const env = new Float64Array(frames)
  let run = 0
  for (let i = 0; i < frames; i++) {
    run += onset[i]
    if (i >= W) run -= onset[i - W]
    const avg = run / Math.min(i + 1, W)
    env[i] = Math.max(0, onset[i] - avg)
  }

  const minLag = Math.floor((FPS * 60) / 240)
  const maxLag = Math.ceil((FPS * 60) / 50)
  const lagCap = Math.min(frames - 1, Math.ceil(maxLag * 2.2))
  const ac = new Float64Array(lagCap + 1)
  for (let l = 0; l <= lagCap; l++) {
    let s = 0
    for (let t = 0; t + l < frames; t++) s += env[t] * env[t + l]
    ac[l] = s / (frames - l)
  }
  if (ac[0] <= 0) return null
  for (let l = lagCap; l >= 0; l--) ac[l] /= ac[0]

  // Tempo: strongest periodicity, gently preferring the 120 BPM region
  let best = minLag
  let bestVal = -Infinity
  for (let l = minLag; l <= maxLag && l <= lagCap; l++) {
    const bpm = (60 * FPS) / l
    const prior = Math.exp(-0.5 * Math.log2(bpm / 120) ** 2)
    const v = ac[l] * prior
    if (v > bestVal) {
      bestVal = v
      best = l
    }
  }
  let lag = best
  if (best > minLag && best < lagCap) {
    const a = ac[best - 1]
    const b = ac[best]
    const c = ac[best + 1]
    const d = a - 2 * b + c
    if (d < 0) lag = best + (0.5 * (a - c)) / d
  }
  const pulse = Math.max(0, ac[best])
  const rhythm = RHYTHM_RATIOS.map((r) =>
    pulse > 0 ? Math.max(0, Math.min(1.5, interp(ac, lag * r) / pulse)) : 0,
  )

  const m = mean(env)
  let v = 0
  for (let i = 0; i < frames; i++) v += (env[i] - m) ** 2
  const threshold = m + 0.5 * Math.sqrt(v / frames)
  let peaks = 0
  for (let i = 1; i + 1 < frames; i++) {
    if (env[i] > threshold && env[i] >= env[i - 1] && env[i] > env[i + 1]) peaks++
  }

  const loudMean = mean(loud)
  let spread = 0
  for (const d of loud) spread += (d - loudMean) ** 2

  const round = (n: number, p = 3) => Math.round(n * 10 ** p) / 10 ** p
  return {
    bpm: round((60 * FPS) / lag, 1),
    pulse: round(pulse),
    onsetRate: round(peaks / (frames / FPS), 2),
    energy: round(loudMean, 2),
    dynamics: round(Math.sqrt(spread / loud.length), 2),
    brightness: round(Math.log2(centroid / voiced)),
    bass: round(bass / voiced),
    flatness: round(flat / voiced),
    rhythm: rhythm.map((r) => round(r)),
  }
}

// ── Decoding ──

const NICE = (() => {
  try {
    return spawnSync('nice', ['-n', '15', 'true']).status === 0
  } catch {
    return false
  }
})()

function decodeExcerpt(url: string, start: number, length: number): Promise<Float32Array> {
  return new Promise((resolve, reject) => {
    const args = [
      '-nostdin',
      '-hide_banner',
      '-loglevel',
      'error',
      '-ss',
      String(start),
      '-t',
      String(length),
      '-i',
      url,
      '-vn',
      '-ac',
      '1',
      '-ar',
      String(SR),
      '-f',
      'f32le',
      'pipe:1',
    ]
    const proc = NICE
      ? spawn('nice', ['-n', '15', 'ffmpeg', ...args])
      : spawn('ffmpeg', args)
    const chunks: Buffer[] = []
    let err = ''
    const timer = setTimeout(() => proc.kill('SIGKILL'), 90_000)
    proc.stdout.on('data', (c: Buffer) => chunks.push(c))
    proc.stderr.on('data', (c: Buffer) => {
      err += c.toString()
    })
    proc.on('error', (e) => {
      clearTimeout(timer)
      reject(e)
    })
    proc.on('close', (code) => {
      clearTimeout(timer)
      const buf = Buffer.concat(chunks)
      if (code !== 0 && !buf.length) {
        reject(new Error(err.trim().split('\n').pop() || `ffmpeg exited ${code}`))
        return
      }
      const out = new Float32Array(Math.floor(buf.length / 4))
      for (let i = 0; i < out.length; i++) out[i] = buf.readFloatLE(i * 4)
      resolve(out)
    })
  })
}

// ── Storage ──

let db: DatabaseSync | null = null

function soundDb(): DatabaseSync {
  if (db) return db
  ensureDataDir()
  db = new DatabaseSync(join(DATA_DIR, 'sound.db'))
  db.exec('PRAGMA journal_mode = WAL;')
  db.exec(`
    CREATE TABLE IF NOT EXISTS sound_features (
      server TEXT NOT NULL,
      song_id TEXT NOT NULL,
      version INTEGER NOT NULL,
      analyzed_at INTEGER NOT NULL,
      data TEXT,
      error TEXT,
      PRIMARY KEY (server, song_id)
    );
  `)
  return db
}

/** song id → features (null = analysed but unusable, e.g. silence or a decode error) */
const loaded = new Map<string, Map<string, SoundFeatures | null>>()

export function soundFeatures(server: string): Map<string, SoundFeatures | null> {
  let map = loaded.get(server)
  if (map) return map
  map = new Map()
  const rows = soundDb()
    .prepare('SELECT song_id, data FROM sound_features WHERE server = ? AND version = ?')
    .all(server, SOUND_VERSION) as { song_id: string; data: string | null }[]
  for (const r of rows) map.set(r.song_id, r.data ? (JSON.parse(r.data) as SoundFeatures) : null)
  loaded.set(server, map)
  return map
}

const loading = new Map<string, Promise<Map<string, SoundFeatures | null>>>()

/** Same as `soundFeatures`, but reads a large index in pages so the event loop keeps turning */
export function loadSoundFeatures(server: string): Promise<Map<string, SoundFeatures | null>> {
  const have = loaded.get(server)
  if (have) return Promise.resolve(have)
  let pending = loading.get(server)
  if (pending) return pending
  pending = (async () => {
    const map = new Map<string, SoundFeatures | null>()
    const stmt = soundDb().prepare(
      `SELECT song_id, data FROM sound_features
       WHERE server = ? AND version = ? AND song_id > ? ORDER BY song_id LIMIT 4000`,
    )
    let after = ''
    for (;;) {
      const rows = stmt.all(server, SOUND_VERSION, after) as { song_id: string; data: string | null }[]
      for (const r of rows) map.set(r.song_id, r.data ? (JSON.parse(r.data) as SoundFeatures) : null)
      if (rows.length < 4000) break
      after = rows[rows.length - 1]!.song_id
      await new Promise((r) => setImmediate(r))
    }
    const raced = loaded.get(server)
    if (raced) return raced
    loaded.set(server, map)
    return map
  })().finally(() => loading.delete(server))
  loading.set(server, pending)
  return pending
}

function store(server: string, songId: string, data: SoundFeatures | null, error: string | null) {
  soundDb()
    .prepare(
      `INSERT INTO sound_features(server, song_id, version, analyzed_at, data, error)
       VALUES(?, ?, ?, ?, ?, ?)
       ON CONFLICT(server, song_id) DO UPDATE SET
         version = excluded.version, analyzed_at = excluded.analyzed_at,
         data = excluded.data, error = excluded.error`,
    )
    .run(server, songId, SOUND_VERSION, Date.now(), data ? JSON.stringify(data) : null, error)
  soundFeatures(server).set(songId, data)
}

// ── Background indexing ──

const CONCURRENCY = 3

export type SoundJobItem = { id: string; duration?: number }

type Job = {
  queue: SoundJobItem[]
  active: number
  up: Upstream
  cfg: ServerConfigStored
  failures: number
}

const jobs = new Map<string, Job>()

function streamUrl(up: Upstream, cfg: ServerConfigStored, id: string) {
  const u = new URL(`${up.base}/rest/stream.view`)
  const salt = randomBytes(6).toString('hex')
  const auth: Record<string, string> = cfg.legacyAuth
    ? { u: cfg.username, p: `enc:${Buffer.from(cfg.password).toString('hex')}` }
    : { u: cfg.username, t: createHash('md5').update(cfg.password + salt).digest('hex'), s: salt }
  for (const [k, v] of Object.entries({ ...auth, v: '1.16.1', c: 'Cirrus', id, format: 'raw' })) {
    u.searchParams.set(k, v)
  }
  return u.toString()
}

async function analyzeOne(server: string, job: Job, item: SoundJobItem) {
  const dur = item.duration ?? 0
  // Skip intros: a window around a third of the way in
  const start = dur > EXCERPT_S + 10 ? Math.min(dur * 0.35, dur - EXCERPT_S - 2) : 0
  try {
    const pcm = await decodeExcerpt(streamUrl(job.up, job.cfg, item.id), Math.floor(start), EXCERPT_S)
    store(server, item.id, analyzePcm(pcm), null)
    job.failures = 0
  } catch (err) {
    job.failures++
    // Not persisted: an outage shouldn't mark songs as unanalysable for good
    soundFeatures(server).set(item.id, null)
    if (job.failures === 1) {
      console.warn(`[sound] ${item.id}: ${err instanceof Error ? err.message.slice(0, 300) : err}`)
    }
  }
}

function pump(server: string) {
  const job = jobs.get(server)
  if (!job) return
  // Repeated failures in a row usually mean the music server is down — back off
  if (job.failures >= 10) {
    job.failures = 0
    setTimeout(() => pump(server), 10 * 60_000)
    return
  }
  while (job.active < CONCURRENCY && job.queue.length) {
    const item = job.queue.shift()!
    job.active++
    void analyzeOne(server, job, item).finally(() => {
      job.active--
      if (job.queue.length) setImmediate(() => pump(server))
      else if (!job.active) jobs.delete(server)
    })
  }
}

/** Queue every song without a fingerprint, in the given priority order */
export function ensureSoundIndex(
  server: string,
  up: Upstream,
  cfg: ServerConfigStored,
  ordered: SoundJobItem[],
) {
  const have = soundFeatures(server)
  const pending = ordered.filter((s) => !have.has(s.id))
  const job = jobs.get(server)
  if (job) {
    job.up = up
    job.cfg = cfg
    job.queue = pending
    return
  }
  if (!pending.length) return
  jobs.set(server, { queue: pending, active: 0, up, cfg, failures: 0 })
  pump(server)
}

/** Keep a running job pointed at the current upstream */
export function refreshSoundIndex(server: string, up: Upstream, cfg: ServerConfigStored) {
  const job = jobs.get(server)
  if (!job) return
  job.up = up
  job.cfg = cfg
}

export function soundIndexStatus(server: string, librarySize: number) {
  const have = soundFeatures(server)
  let usable = 0
  for (const v of have.values()) if (v) usable++
  return { analyzed: have.size, usable, total: librarySize, running: jobs.has(server) }
}
