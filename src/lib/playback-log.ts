/**
 * Playback diagnostics shipped to the Cirrus server, which appends them to a
 * dated log in its data dir (survives container restarts). Entries queue in
 * localStorage first so stalls on a bad connection still get reported later.
 */

import { Capacitor } from '@capacitor/core'
import { getToken } from '../api/account'
import { apiUrl } from './api-base'
import { cirrusFetch } from './cirrus-fetch'
import { isOffline, useNetworkStore } from './network'

export type PlaybackLogEntry = {
  at: number
  event: string
  [key: string]: unknown
}

const STORAGE_KEY = 'cirrus.playbackLog.pending'
const MAX_PENDING = 500
const BATCH = 100
const FLUSH_DELAY_MS = 5_000
const RETRY_DELAY_MS = 30_000

let pending: PlaybackLogEntry[] = loadPending()
let timer: ReturnType<typeof setTimeout> | null = null
let flushing = false

function loadPending(): PlaybackLogEntry[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    const parsed = raw ? (JSON.parse(raw) as unknown) : []
    return Array.isArray(parsed) ? (parsed as PlaybackLogEntry[]) : []
  } catch {
    return []
  }
}

function savePending() {
  try {
    if (pending.length) localStorage.setItem(STORAGE_KEY, JSON.stringify(pending))
    else localStorage.removeItem(STORAGE_KEY)
  } catch {
    /* storage full / unavailable */
  }
}

function platform(): string {
  try {
    return Capacitor.getPlatform()
  } catch {
    return 'web'
  }
}

export function logPlayback(event: string, details: Record<string, unknown> = {}) {
  // Wall-clock `at` must win — callers often pass `at` meaning media position,
  // which used to overwrite the timestamp and bury recovers in playback-1970-*.
  const { at: mediaPos, ...rest } = details
  const entry: PlaybackLogEntry = {
    ...rest,
    event,
    at: Date.now(),
    ...(mediaPos != null && rest.pos == null ? { pos: mediaPos } : {}),
    metered: useNetworkStore.getState().metered,
    hidden: typeof document !== 'undefined' && document.visibilityState === 'hidden',
  }
  console.info('[cirrus]', event, details)
  pending.push(entry)
  if (pending.length > MAX_PENDING) pending.splice(0, pending.length - MAX_PENDING)
  savePending()
  schedule(FLUSH_DELAY_MS)
}

function schedule(delay: number) {
  if (timer) return
  timer = setTimeout(() => {
    timer = null
    void flush()
  }, delay)
}

async function flush() {
  if (flushing || !pending.length) return
  const token = getToken()
  if (!token || isOffline()) {
    schedule(RETRY_DELAY_MS)
    return
  }
  flushing = true
  const batch = pending.slice(0, BATCH)
  try {
    const res = await cirrusFetch(apiUrl('/api/diagnostics/playback'), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ platform: platform(), events: batch }),
      credentials: 'omit',
      mode: 'cors',
      redirect: 'manual',
    })
    // 4xx won't get better by retrying — drop the batch rather than loop on it
    if (res.ok || (res.status >= 400 && res.status < 500)) {
      pending = pending.slice(batch.length)
      savePending()
    }
  } catch {
    /* network — retry later */
  } finally {
    flushing = false
  }
  if (pending.length) schedule(pending.length >= BATCH ? 1_000 : RETRY_DELAY_MS)
}

if (typeof window !== 'undefined') {
  window.addEventListener('online', () => schedule(2_000))
  if (pending.length) schedule(FLUSH_DELAY_MS)
}
