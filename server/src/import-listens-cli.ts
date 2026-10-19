/**
 * Import listening history into the local listen store.
 *
 *   node dist/import-listens-cli.js <cirrus-username> <export-dir>
 *
 * Accepts an extracted ListenBrainz export (`listens/<year>/<month>.jsonl`,
 * `feedback.jsonl`) or Spotify Extended Streaming History
 * (`Streaming_History_Audio_*.json`). Safe to re-run: duplicates are skipped.
 */
import { createReadStream, existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { basename, join } from 'node:path'
import { createInterface } from 'node:readline'
import { findUserByUsername } from './db.js'
import {
  fromLbListen,
  fromSpotifyRow,
  insertFeedback,
  insertListens,
  type ListenInput,
} from './listens.js'

function filesUnder(dir: string, test: (name: string) => boolean): string[] {
  const out: string[] = []
  for (const name of readdirSync(dir)) {
    const p = join(dir, name)
    if (statSync(p).isDirectory()) out.push(...filesUnder(p, test))
    else if (test(name)) out.push(p)
  }
  return out.sort()
}

async function* lines(file: string): AsyncGenerator<unknown> {
  const rl = createInterface({ input: createReadStream(file), crlfDelay: Infinity })
  for await (const line of rl) {
    if (!line.trim()) continue
    try {
      yield JSON.parse(line)
    } catch {
      /* skip malformed line */
    }
  }
}

const isSpotifyFile = (name: string) => /^Streaming_History_Audio_.*\.json$/i.test(name)

async function importSpotify(userId: string, files: string[]) {
  let inserted = 0
  let skipped = 0
  let ignored = 0
  for (const file of files) {
    const rows = JSON.parse(readFileSync(file, 'utf8')) as unknown[]
    const listens = rows.map(fromSpotifyRow).filter((l): l is ListenInput => l !== null)
    ignored += rows.length - listens.length
    const r = insertListens(userId, listens, 'spotify')
    inserted += r.inserted
    skipped += r.skipped
    console.log(`${basename(file)}: +${r.inserted}`)
  }
  console.log(
    `spotify: ${inserted} imported, ${skipped} already present, ${ignored} skips/podcasts/incognito ignored`,
  )
}

async function importListenBrainz(userId: string, dir: string) {
  const listenDir = existsSync(join(dir, 'listens')) ? join(dir, 'listens') : dir
  let inserted = 0
  let skipped = 0
  for (const file of filesUnder(listenDir, (n) => n.endsWith('.jsonl') && n !== 'feedback.jsonl')) {
    const batch: ListenInput[] = []
    for await (const raw of lines(file)) {
      const l = fromLbListen(raw)
      if (l) batch.push(l)
    }
    const r = insertListens(userId, batch, 'import')
    inserted += r.inserted
    skipped += r.skipped
  }
  console.log(`listens: ${inserted} imported, ${skipped} already present`)

  const feedbackFile = join(dir, 'feedback.jsonl')
  if (existsSync(feedbackFile)) {
    const items = []
    for await (const raw of lines(feedbackFile)) {
      const f = raw as Record<string, unknown>
      if (typeof f.score !== 'number' || typeof f.created !== 'number') continue
      items.push({
        score: f.score,
        created: f.created,
        recordingMbid: (f.recording_mbid as string | null) ?? null,
        recordingMsid: (f.recording_msid as string | null) ?? null,
      })
    }
    console.log(`feedback: ${insertFeedback(userId, items)} stored`)
  }
}

async function main() {
  const [username, dir] = process.argv.slice(2)
  if (!username || !dir || !existsSync(dir)) {
    console.error('usage: import-listens-cli <cirrus-username> <export-dir>')
    process.exit(1)
  }
  const user = findUserByUsername(username)
  if (!user) throw new Error(`No Cirrus user “${username}”`)

  const spotify = filesUnder(dir, isSpotifyFile)
  if (spotify.length) await importSpotify(user.id, spotify)
  else await importListenBrainz(user.id, dir)
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : err)
  process.exit(1)
})
