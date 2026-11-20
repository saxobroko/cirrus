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
  /** Client-generated; retries after a silent success reuse the same id */
  id?: string
  [key: string]: unknown
}

let chain: Promise<void> = Promise.resolve()
let lastPrune = 0

/** Recent client event ids — drop duplicates from flush retries */
const recentIds = new Map<string, number>()
const RECENT_ID_TTL_MS = 30 * 60_000
const RECENT_ID_MAX = 4_000

/** Local calendar day (container TZ) so files line up with "this morning" */
function dayOf(at: number): string {
  return new Date(at).toLocaleDateString('en-CA')
}

function rememberId(id: string, at: number): boolean {
  const now = Date.now()
  if (recentIds.size > RECENT_ID_MAX) {
    for (const [k, t] of recentIds) {
      if (now - t > RECENT_ID_TTL_MS) recentIds.delete(k)
    }
    if (recentIds.size > RECENT_ID_MAX) {
      const drop = recentIds.size - RECENT_ID_MAX
      let i = 0
      for (const k of recentIds.keys()) {
        recentIds.delete(k)
        if (++i >= drop) break
      }
    }
  }
  if (recentIds.has(id)) return false
  recentIds.set(id, at || now)
  return true
}

export function diagLog(entries: DiagEntry[]) {
  if (!entries.length) return
  const byDay = new Map<string, string[]>()
  for (const e of entries) {
    if (typeof e.id === 'string' && e.id && !rememberId(e.id, e.at)) continue
    const day = dayOf(e.at)
    const line = JSON.stringify({ time: new Date(e.at).toISOString(), ...e })
    byDay.set(day, [...(byDay.get(day) ?? []), line])
  }
  if (![...byDay.values()].some((lines) => lines.length)) return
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
