import type { Song } from './types'
import type { PresenceSong } from './presence'
import { songToPresence } from './presence'
import { api, getToken } from './account'
import { apiUrl } from '../lib/api-base'
import { cirrusFetch } from '../lib/cirrus-fetch'

export type SyncedQueuePayload = {
  updatedAt: string
  deviceId: string
  queue: PresenceSong[]
  queueIndex: number
  currentTime: number
  shuffle: boolean
  repeat: 'off' | 'all' | 'one'
  autoplay: boolean
  queueSource: string | null
  queueSourceLabel: string | null
  queueSourceId: string | null
}

export type SyncedQueueResult =
  | { ok: true; queue: SyncedQueuePayload }
  | { ok: false; stale: true; queue: SyncedQueuePayload }
  | { ok: false; stale: false; error: string }

export function songToSynced(song: Song): PresenceSong {
  return songToPresence(song)!
}

export async function fetchSyncedQueue(): Promise<SyncedQueuePayload | null> {
  const { queue } = await api<{ queue: SyncedQueuePayload | null }>('/api/me/queue')
  return queue
}

export async function saveSyncedQueue(
  payload: SyncedQueuePayload,
): Promise<SyncedQueueResult> {
  const token = getToken()
  if (!token) return { ok: false, stale: false, error: 'Unauthorized' }

  const res = await cirrusFetch(apiUrl('/api/me/queue'), {
    method: 'PUT',
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(payload),
    credentials: 'omit',
    mode: 'cors',
    redirect: 'manual',
  })
  const text = await res.text()
  let body: { queue?: SyncedQueuePayload; error?: string } = {}
  try {
    body = text ? (JSON.parse(text) as typeof body) : {}
  } catch {
    /* keep */
  }

  if (res.status === 409 && body.queue) {
    return { ok: false, stale: true, queue: body.queue }
  }
  if (!res.ok || !body.queue) {
    return {
      ok: false,
      stale: false,
      error: body.error || text.slice(0, 120) || `${res.status}`,
    }
  }
  return { ok: true, queue: body.queue }
}

export async function clearSyncedQueue(): Promise<void> {
  await api<{ ok: boolean }>('/api/me/queue', { method: 'DELETE' })
}
