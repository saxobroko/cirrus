/**
 * Runs recommendation scoring on one worker thread. The catalogue and sound
 * index are copied over in small chunks and kept there between jobs.
 */
import { Worker } from 'node:worker_threads'
import { DATA_DIR } from './db.js'
import type { CatalogSong, DailyMix, MixId, Recommendation, TasteProfile } from './recommend-model.js'
import type { SoundFeatures, SoundJobItem } from './sound.js'

export type MixJob =
  | { kind: 'mix'; mix: MixId; count: number }
  | { kind: 'daily' | 'moods'; count: number }

export type MixResult = {
  profile: TasteProfile
  picks: Recommendation[]
  mixes: DailyMix[]
  enoughSignal: boolean
}

export type WorkerRequest =
  | { type: 'catalog'; key: string; reset: boolean; songs: CatalogSong[] }
  | { type: 'sound'; key: string; start: boolean; entries: [string, SoundFeatures | null][] }
  | { type: 'rating'; key: string; songId: string; rating: number }
  | {
      type: 'job'
      key: string
      id: number
      userId: string
      historyVersion: number
      job: MixJob
      wantSoundQueue: boolean
    }

export type WorkerResponse =
  | { id: number; result: MixResult; soundQueue?: SoundJobItem[]; error?: undefined }
  | { id: number; error: string }

export type MixInput = {
  key: string
  userId: string
  historyVersion: number
  catalog: CatalogSong[]
  sound: Map<string, SoundFeatures | null>
}

const CHUNK = 2000
const tick = () => new Promise<void>((r) => setImmediate(r))

let worker: Worker | null = null
let nextId = 1
const waiting = new Map<number, { resolve: (r: WorkerResponse) => void; reject: (e: Error) => void }>()
const synced = new Map<string, { catalog: CatalogSong[] | null; sound: number }>()
/** One job at a time, so chunked uploads never interleave */
let chain: Promise<unknown> = Promise.resolve()

function getWorker(): Worker {
  if (worker) return worker
  const workerData = { dataDir: DATA_DIR }
  const w = import.meta.url.endsWith('.ts')
    ? new Worker(
        `import('tsx/esm/api').then((t) => t.tsImport(${JSON.stringify(new URL('./recommend-worker.ts', import.meta.url).href)}, ${JSON.stringify(import.meta.url)}))`,
        { eval: true, workerData },
      )
    : new Worker(new URL('./recommend-worker.js', import.meta.url), { workerData })
  w.on('message', (msg: WorkerResponse) => {
    waiting.get(msg.id)?.resolve(msg)
    waiting.delete(msg.id)
  })
  const fail = (err: Error) => {
    if (worker !== w) return
    console.warn('[recommend]', err.message)
    worker = null
    synced.clear()
    for (const p of waiting.values()) p.reject(err)
    waiting.clear()
  }
  w.on('error', fail)
  w.on('exit', (code) => fail(new Error(`Recommendation worker exited (${code})`)))
  w.unref()
  worker = w
  return w
}

function send(w: Worker, msg: WorkerRequest) {
  if (worker !== w) throw new Error('Recommendation worker stopped')
  w.postMessage(msg)
}

async function sync(w: Worker, input: MixInput): Promise<boolean> {
  let state = synced.get(input.key)
  if (!state) {
    state = { catalog: null, sound: 0 }
    synced.set(input.key, state)
  }
  const fresh = state.catalog !== input.catalog
  if (fresh) {
    for (let i = 0; i === 0 || i < input.catalog.length; i += CHUNK) {
      send(w, { type: 'catalog', key: input.key, reset: i === 0, songs: input.catalog.slice(i, i + CHUNK) })
      await tick()
    }
    state.catalog = input.catalog
  }
  if (input.sound.size > state.sound) {
    // Map iteration is insertion order, so new fingerprints are at the end
    let seen = 0
    let start = true
    let batch: [string, SoundFeatures | null][] = []
    for (const entry of input.sound) {
      if (seen++ < state.sound) continue
      batch.push(entry)
      if (batch.length === CHUNK) {
        send(w, { type: 'sound', key: input.key, start, entries: batch })
        start = false
        batch = []
        await tick()
      }
    }
    if (batch.length) send(w, { type: 'sound', key: input.key, start, entries: batch })
    state.sound = seen
  }
  return fresh
}

export function runMixJob(
  input: MixInput,
  job: MixJob,
): Promise<{ result: MixResult; soundQueue?: SoundJobItem[] }> {
  const run = async () => {
    const w = getWorker()
    const wantSoundQueue = await sync(w, input)
    const id = nextId++
    const done = new Promise<WorkerResponse>((resolve, reject) => waiting.set(id, { resolve, reject }))
    send(w, {
      type: 'job',
      key: input.key,
      id,
      userId: input.userId,
      historyVersion: input.historyVersion,
      job,
      wantSoundQueue,
    })
    const res = await done
    if (res.error !== undefined) throw new Error(res.error)
    return { result: res.result, soundQueue: res.soundQueue }
  }
  const out = chain.then(run)
  chain = out.catch(() => {})
  return out
}

export function patchWorkerRating(key: string, songId: string, rating: number) {
  if (worker && synced.has(key)) worker.postMessage({ type: 'rating', key, songId, rating } satisfies WorkerRequest)
}
