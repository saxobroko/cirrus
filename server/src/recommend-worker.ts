/** Worker thread that owns a copy of the catalogue and scores mixes. */
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { parentPort, workerData } from 'node:worker_threads'
import {
  dailyMixes,
  moodMixes,
  recommend,
  songPlays,
  type CatalogSong,
  type SongPlays,
} from './recommend-model.js'
import type { WorkerRequest, WorkerResponse } from './recommend-pool.js'
import type { SoundFeatures } from './sound.js'
import { titleCore } from './track-keys.js'

type Library = {
  catalog: CatalogSong[]
  sound: Map<string, SoundFeatures | null>
  historyVersion: number
  history: Map<string, SongPlays>
  plays: Map<string, SongPlays> | null
}

const libraries = new Map<string, Library>()
let listens: DatabaseSync | null = null

function library(key: string): Library {
  let lib = libraries.get(key)
  if (!lib) {
    lib = { catalog: [], sound: new Map(), historyVersion: -1, history: new Map(), plays: null }
    libraries.set(key, lib)
  }
  return lib
}

/** Mirrors listens.playsByTrack, read off the main thread */
function readHistory(userId: string): Map<string, SongPlays> {
  listens ??= new DatabaseSync(join((workerData as { dataDir: string }).dataDir, 'listens.db'), {
    readOnly: true,
  })
  const rows = listens
    .prepare(
      `SELECT artist_key, MAX(track_name) AS track_name, COUNT(*) AS n, MAX(listened_at) AS last
       FROM listens WHERE user_id = ? GROUP BY artist_key, track_key`,
    )
    .all(userId) as { artist_key: string; track_name: string; n: number; last: number }[]
  const data = new Map<string, SongPlays>()
  for (const r of rows) {
    const key = `${r.artist_key}|${titleCore(r.track_name)}`
    const prev = data.get(key)
    data.set(key, prev ? { plays: prev.plays + r.n, last: Math.max(prev.last, r.last) } : { plays: r.n, last: r.last })
  }
  return data
}

/** Fingerprint what the taste profile learns from first, then the rest of the library */
function soundQueue(lib: Library, plays: Map<string, SongPlays>) {
  const rank = (s: CatalogSong) =>
    (s.userRating ?? 0) * 1000 + (s.starred ? 500 : 0) + Math.min(499, plays.get(s.id)?.plays ?? 0)
  return lib.catalog
    .filter((s) => !lib.sound.has(s.id))
    .map((s) => ({ s, r: rank(s) }))
    .sort((a, b) => b.r - a.r)
    .map(({ s }) => ({ id: s.id, duration: s.duration }))
}

parentPort!.on('message', (msg: WorkerRequest) => {
  const lib = library(msg.key)
  switch (msg.type) {
    case 'catalog':
      if (msg.reset) lib.catalog = []
      for (const s of msg.songs) lib.catalog.push(s)
      lib.plays = null
      return
    case 'sound':
      // A new map identity invalidates the cached sound points
      if (msg.start) lib.sound = new Map(lib.sound)
      for (const [id, f] of msg.entries) lib.sound.set(id, f)
      return
    case 'rating': {
      const i = lib.catalog.findIndex((s) => s.id === msg.songId)
      if (i < 0) return
      const next: CatalogSong = { ...lib.catalog[i]!, userRating: msg.rating }
      if (!msg.rating) delete next.userRating
      lib.catalog[i] = next
      return
    }
    case 'job': {
      let res: WorkerResponse
      try {
        if (lib.historyVersion !== msg.historyVersion) {
          lib.history = readHistory(msg.userId)
          lib.historyVersion = msg.historyVersion
          lib.plays = null
        }
        lib.plays ??= songPlays(lib.catalog, lib.history)
        const opts = { count: msg.job.count, plays: lib.plays, sound: lib.sound }
        if (msg.job.kind === 'mix') {
          const { profile, picks, enoughSignal } = recommend(lib.catalog, { ...opts, mix: msg.job.mix })
          res = { id: msg.id, result: { profile, picks, mixes: [], enoughSignal } }
        } else {
          const r = msg.job.kind === 'daily' ? dailyMixes(lib.catalog, opts) : moodMixes(lib.catalog, opts)
          res = { id: msg.id, result: { ...r, picks: [] } }
        }
        if (msg.wantSoundQueue) res.soundQueue = soundQueue(lib, lib.plays)
      } catch (err) {
        res = { id: msg.id, error: err instanceof Error ? err.message : String(err) }
      }
      parentPort!.postMessage(res)
    }
  }
})
