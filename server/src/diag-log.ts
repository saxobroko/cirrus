/**
 * Playback diagnostics as JSON lines in `<data>/logs/playback-YYYY-MM-DD.jsonl`.
 * Lives in the data volume so it outlasts container restarts and redeploys
 * (docker logs don't). Phone events arrive via /api/diagnostics/playback;
 * the server adds its own (startup, renderer sessions, proxy failures).
 */

import { appendFile, mkdir, readdir, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { DATA_DIR } from './db.js'

export const DIAG_LOG_DIR = join(DATA_DIR, 'logs')
const KEEP_DAYS = 14
const PRUNE_EVERY_MS = 6 * 60 * 60_000

export type DiagEntry = {
  at: number
  source: string
  event: string
  [key: string]: unknown
}

let chain: Promise<void> = Promise.resolve()
let lastPrune = 0

/** Local calendar day (container TZ) so files line up with "this morning" */
function dayOf(at: number): string {
  return new Date(at).toLocaleDateString('en-CA')
}

export function diagLog(entries: DiagEntry[]) {
  if (!entries.length) return
  const byDay = new Map<string, string[]>()
  for (const e of entries) {
    const day = dayOf(e.at)
    const line = JSON.stringify({ time: new Date(e.at).toISOString(), ...e })
    byDay.set(day, [...(byDay.get(day) ?? []), line])
  }
  chain = chain
    .then(async () => {
      await mkdir(DIAG_LOG_DIR, { recursive: true })
      for (const [day, lines] of byDay) {
        await appendFile(join(DIAG_LOG_DIR, `playback-${day}.jsonl`), lines.join('\n') + '\n')
      }
      if (Date.now() - lastPrune > PRUNE_EVERY_MS) {
        lastPrune = Date.now()
        await prune()
      }
    })
    .catch((err) => console.warn('[cirrus] diag log write failed', err))
}

export function serverDiag(event: string, details: Record<string, unknown> = {}) {
  diagLog([{ at: Date.now(), source: 'server', event, ...details }])
}

async function prune() {
  const cutoff = dayOf(Date.now() - KEEP_DAYS * 24 * 60 * 60_000)
  for (const name of await readdir(DIAG_LOG_DIR)) {
    const m = /^playback-(\d{4}-\d{2}-\d{2})\.jsonl$/.exec(name)
    if (m && m[1] < cutoff) await unlink(join(DIAG_LOG_DIR, name)).catch(() => {})
  }
}
