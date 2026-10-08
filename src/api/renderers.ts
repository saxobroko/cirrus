/**
 * DLNA receivers the Cirrus server can drive directly (bit-perfect, no AirPlay).
 * Playback state + commands go through the presence API under `deviceId`.
 */

import { getToken } from './account'
import { apiUrl } from '../lib/api-base'
import { cirrusFetch } from '../lib/cirrus-fetch'
import type { PresenceDevice, PresencePlaybackState, PresenceSong } from './presence'

export type Renderer = {
  id: string
  name: string
  model: string
  manufacturer: string
  host: string
  deviceId: string
  session: { mine: boolean; isPlaying: boolean; songId: string | null } | null
}

async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const token = getToken()
  if (!token) throw new Error('Sign in to play on a receiver')
  const res = await cirrusFetch(apiUrl(path), {
    ...init,
    headers: {
      Accept: 'application/json',
      // Fastify rejects an empty body labelled as JSON (DELETE)
      ...(init?.body != null ? { 'Content-Type': 'application/json' } : {}),
      Authorization: `Bearer ${token}`,
    },
    credentials: 'omit',
    mode: 'cors',
    redirect: 'manual',
  })
  const text = await res.text()
  if (!res.ok) {
    let msg = text.slice(0, 160) || `${res.status}`
    try {
      const j = JSON.parse(text) as { error?: string }
      if (j.error) msg = j.error
    } catch {
      /* keep */
    }
    const err = new Error(msg) as Error & { status?: number }
    err.status = res.status
    throw err
  }
  return (text ? JSON.parse(text) : {}) as T
}

export async function listRenderers(refresh = false): Promise<Renderer[]> {
  const res = await api<{ renderers: Renderer[] }>(
    `/api/renderers${refresh ? '?refresh=1' : ''}`,
  )
  return res.renderers
}

export async function startRendererSession(
  rendererId: string,
  body: {
    songs: PresenceSong[]
    index: number
    startTime?: number
    playing?: boolean
    repeat?: 'off' | 'all' | 'one'
    expectSongId?: string
    /** Pick up what the receiver is already playing instead of loading `index` */
    join?: 'prefer' | 'require'
  },
): Promise<{ deviceId: string; joined?: boolean; state: PresencePlaybackState | null }> {
  return api(`/api/renderers/${encodeURIComponent(rendererId)}/session`, {
    method: 'POST',
    body: JSON.stringify(body),
  })
}

export async function stopRendererSession(rendererId: string): Promise<void> {
  await api(`/api/renderers/${encodeURIComponent(rendererId)}/session`, {
    method: 'DELETE',
  })
}

/** Device snapshot plus how old its state is (server clock, so skew-free). */
export async function getRendererDevice(
  deviceId: string,
): Promise<{ device: PresenceDevice; ageMs: number }> {
  const res = await api<{ device: PresenceDevice; now?: number }>(
    `/api/presence/${encodeURIComponent(deviceId)}`,
  )
  const updatedAt = res.device.state?.updatedAt
  const ageMs = res.now && updatedAt ? Math.max(0, res.now - updatedAt) : 0
  return { device: res.device, ageMs }
}
