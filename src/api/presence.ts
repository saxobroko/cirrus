/**
 * Presence API — player heartbeats + remote/lyricstage consumers.
 *
 * ## Stable read-only payload for lyricstage
 * `PresencePlaybackState.song` always carries id, title, and when available
 * artist, album, duration (seconds) for LRCLIB / OpenSubsonic lyric lookup.
 * Interpolate clock: `currentTime + (now - updatedAt) / 1000` while isPlaying.
 */

import type { Song } from './types'
import type { LyricLine } from '../lib/lyrics'
import { getToken } from './account'
import { apiUrl, getHostAccessHeaders, isNativeShell } from '../lib/api-base'
import { cirrusFetch } from '../lib/cirrus-fetch'

export type PresencePlatform =
  | 'ios'
  | 'android'
  | 'web'
  | 'tvos'
  | 'renderer'
  | 'unknown'

export type PresenceSong = Pick<
  Song,
  | 'id'
  | 'title'
  | 'artist'
  | 'artistId'
  | 'album'
  | 'albumId'
  | 'coverArt'
  | 'duration'
  | 'year'
  | 'genre'
  | 'userRating'
  | 'starred'
  | 'explicitStatus'
  | 'bitRate'
  | 'suffix'
  | 'size'
  | 'path'
>

export type PresencePlaybackState = {
  song: PresenceSong | null
  isPlaying: boolean
  currentTime: number
  duration: number
  volume: number
  muted: boolean
  shuffle: boolean
  repeat: 'off' | 'all' | 'one'
  updatedAt: number
  queuePreview?: PresenceSong[]
  queueIndex?: number
}

/** Lyrics as shown on the playing device. */
export type PresenceLyrics = {
  songId: string
  synced: boolean
  lines: LyricLine[]
  updatedAt?: number
}

export type PresenceDevice = {
  deviceId: string
  userId: string
  name: string
  platform: PresencePlatform
  lastSeen: number
  state: PresencePlaybackState | null
}

export type PresenceCommandType =
  | 'play'
  | 'pause'
  | 'toggle'
  | 'next'
  | 'prev'
  | 'seek'
  | 'volume'
  | 'mute'
  | 'shuffle'
  | 'repeat'
  /** value: `${songId}:${rating}` — already saved to Navidrome by the sender */
  | 'rate'
  /** Queue hand-off to another Cirrus player (Apple TV) */
  | 'cast'

export type PresenceCastPayload = {
  songs: PresenceSong[]
  index: number
  startTime: number
  playing: boolean
  repeat: 'off' | 'all' | 'one'
  shuffle: boolean
}

export type PresenceCommand = {
  id: string
  type: PresenceCommandType
  value?: number | boolean | string
  cast?: PresenceCastPayload
  createdAt: number
}

async function presenceApi<T>(path: string, init?: RequestInit): Promise<T> {
  const token = getToken()
  if (!token) throw new Error('Sign in to use remote now playing')
  const res = await cirrusFetch(apiUrl(path), {
    ...init,
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
      ...(init?.headers as Record<string, string> | undefined),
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
    throw new Error(msg)
  }
  if (!text) return {} as T
  return JSON.parse(text) as T
}

export function songToPresence(song: Song | null | undefined): PresenceSong | null {
  if (!song) return null
  // Lyric clients depend on id + title; keep duration for LRCLIB matching.
  return {
    id: song.id,
    title: song.title || 'Unknown',
    artist: song.artist,
    artistId: song.artistId,
    album: song.album,
    albumId: song.albumId,
    coverArt: song.coverArt,
    duration: song.duration,
    year: song.year,
    genre: song.genre,
    userRating: song.userRating,
    starred: song.starred,
    explicitStatus: song.explicitStatus,
    bitRate: song.bitRate,
    suffix: song.suffix,
    size: song.size,
    // Weakly tagged files fall back to "Artist - Title" filename matching
    path: song.path,
  }
}

export function presenceSongToSong(song: PresenceSong): Song {
  return { ...song }
}

export function encodeRateCommand(songId: string, rating: number): string {
  return `${songId}:${rating}`
}

export function parseRateCommand(
  value: PresenceCommand['value'],
): { songId: string; rating: number } | null {
  if (typeof value !== 'string') return null
  const sep = value.lastIndexOf(':')
  if (sep <= 0) return null
  const rating = Number(value.slice(sep + 1))
  if (!Number.isInteger(rating) || rating < 0 || rating > 5) return null
  return { songId: value.slice(0, sep), rating }
}

export async function registerPresence(input: {
  deviceId: string
  name: string
  platform: PresencePlatform
}): Promise<PresenceDevice> {
  const res = await presenceApi<{ device: PresenceDevice }>(
    '/api/presence/register',
    {
      method: 'POST',
      body: JSON.stringify(input),
    },
  )
  return res.device
}

export async function listPresenceDevices(): Promise<PresenceDevice[]> {
  const res = await presenceApi<{ devices: PresenceDevice[] }>('/api/presence')
  return res.devices
}

export async function getPresenceDevice(
  deviceId: string,
): Promise<PresenceDevice> {
  const res = await presenceApi<{ device: PresenceDevice }>(
    `/api/presence/${encodeURIComponent(deviceId)}`,
  )
  return res.device
}

export async function publishPresenceState(
  deviceId: string,
  state: {
    song: PresenceSong | null
    isPlaying: boolean
    currentTime: number
    duration: number
    volume: number
    muted: boolean
    shuffle: boolean
    repeat: 'off' | 'all' | 'one'
    queuePreview?: PresenceSong[]
    /** Server-clock ms when `currentTime` was read */
    sampledAt?: number
  },
): Promise<{ now?: number }> {
  return presenceApi<{ now?: number }>(
    `/api/presence/${encodeURIComponent(deviceId)}/state`,
    {
      method: 'PUT',
      body: JSON.stringify(state),
    },
  )
}

export async function publishPresenceLyrics(
  deviceId: string,
  lyrics: Omit<PresenceLyrics, 'updatedAt'>,
): Promise<void> {
  await presenceApi(`/api/presence/${encodeURIComponent(deviceId)}/lyrics`, {
    method: 'PUT',
    body: JSON.stringify(lyrics),
  })
}

/** Server `Date.now()` for clock-offset sampling. */
export async function fetchPresenceServerTime(): Promise<number> {
  const res = await presenceApi<{ now: number }>('/api/presence/time')
  return res.now
}

export async function sendPresenceCommand(
  deviceId: string,
  type: PresenceCommandType,
  value?: number | boolean | string,
): Promise<void> {
  await presenceApi(`/api/presence/${encodeURIComponent(deviceId)}/command`, {
    method: 'POST',
    body: JSON.stringify({ type, value }),
  })
}

/** Hand the current queue to another Cirrus player (Apple TV). */
export async function castToPresenceDevice(
  deviceId: string,
  payload: PresenceCastPayload,
): Promise<void> {
  try {
    await presenceApi(`/api/presence/${encodeURIComponent(deviceId)}/cast`, {
      method: 'POST',
      body: JSON.stringify(payload),
    })
    return
  } catch (primary) {
    // Fallback for servers that only know command types (value = JSON cast payload)
    try {
      await presenceApi(`/api/presence/${encodeURIComponent(deviceId)}/command`, {
        method: 'POST',
        body: JSON.stringify({ type: 'cast', value: JSON.stringify(payload) }),
      })
    } catch {
      throw primary
    }
  }
}

export async function unregisterPresence(deviceId: string): Promise<void> {
  await presenceApi(`/api/presence/${encodeURIComponent(deviceId)}`, {
    method: 'DELETE',
  }).catch(() => {})
}

/** Long-poll for commands — works on Capacitor (unlike SSE). */
export async function pollPresenceCommands(
  deviceId: string,
  waitMs = 25_000,
): Promise<PresenceCommand[]> {
  const token = getToken()
  if (!token) return []
  const res = await cirrusFetch(
    apiUrl(
      `/api/presence/${encodeURIComponent(deviceId)}/commands/poll?wait=${waitMs}`,
    ),
    {
      method: 'GET',
      headers: {
        Accept: 'application/json',
        Authorization: `Bearer ${token}`,
      },
      credentials: 'omit',
      mode: 'cors',
      redirect: 'manual',
    },
  )
  const text = await res.text()
  if (!res.ok) {
    throw new Error(text.slice(0, 120) || `${res.status}`)
  }
  if (!text) return []
  const parsed = JSON.parse(text) as { commands?: PresenceCommand[] }
  return Array.isArray(parsed.commands) ? parsed.commands : []
}

/** EventSource URL with access_token (headers aren't allowed on EventSource). */
export function presenceEventSourceUrl(
  path: string,
  deviceId: string,
): string | null {
  const token = getToken()
  if (!token) return null
  const base = apiUrl(
    `/api/presence/${encodeURIComponent(deviceId)}${path}?access_token=${encodeURIComponent(token)}`,
  )
  // Same-origin EventSource works; cross-origin needs CF headers which
  // EventSource can't send — remotes on the NAS itself are same-origin.
  return base
}

export type PresenceSseHandlers = {
  onState?: (state: PresencePlaybackState | null) => void
  onLyrics?: (lyrics: PresenceLyrics | null) => void
  onCommand?: (command: PresenceCommand) => void
  onError?: (err: Event) => void
}

/**
 * Open an SSE stream. When host CF Access headers are required, fall back
 * to fetch streaming (EventSource cannot set custom headers).
 */
export function openPresenceSse(
  kind: 'stream' | 'commands',
  deviceId: string,
  handlers: PresenceSseHandlers,
): () => void {
  const path = kind === 'stream' ? '/stream' : '/commands'
  const cfHeaders = getHostAccessHeaders()
  const needsFetch = Object.keys(cfHeaders).length > 0

  // Native EventSource is cross-origin from capacitor:// and CapacitorHttp
  // cannot stream SSE. Poll the snapshot the same way commands already poll.
  if (isNativeShell() && kind === 'stream') {
    let stopped = false
    const tick = async () => {
      if (stopped) return
      try {
        const device = await getPresenceDevice(deviceId)
        if (!stopped) handlers.onState?.(device.state)
      } catch (err) {
        if (!stopped) handlers.onError?.(err as Event)
      }
    }
    void tick()
    const id = window.setInterval(() => void tick(), 1000)
    return () => {
      stopped = true
      window.clearInterval(id)
    }
  }

  if (!needsFetch) {
    const url = presenceEventSourceUrl(path, deviceId)
    if (!url) return () => {}
    const es = new EventSource(url)
    if (kind === 'stream') {
      es.addEventListener('state', (ev) => {
        try {
          const data = JSON.parse((ev as MessageEvent).data) as {
            state: PresencePlaybackState | null
          }
          handlers.onState?.(data.state)
        } catch {
          /* ignore */
        }
      })
      es.addEventListener('lyrics', (ev) => {
        try {
          const data = JSON.parse((ev as MessageEvent).data) as {
            lyrics: PresenceLyrics | null
          }
          handlers.onLyrics?.(data.lyrics)
        } catch {
          /* ignore */
        }
      })
    } else {
      es.addEventListener('command', (ev) => {
        try {
          const data = JSON.parse((ev as MessageEvent).data) as {
            command: PresenceCommand
          }
          handlers.onCommand?.(data.command)
        } catch {
          /* ignore */
        }
      })
    }
    es.onerror = (err) => handlers.onError?.(err)
    return () => es.close()
  }

  // Fetch-stream fallback for CF Access
  const token = getToken()
  if (!token) return () => {}
  const ac = new AbortController()
  const url = apiUrl(
    `/api/presence/${encodeURIComponent(deviceId)}${path}?access_token=${encodeURIComponent(token)}`,
  )

  void (async () => {
    try {
      const res = await cirrusFetch(url, {
        method: 'GET',
        headers: { Accept: 'text/event-stream' },
        signal: ac.signal,
        credentials: 'omit',
        mode: 'cors',
      })
      if (!res.ok || !res.body) {
        handlers.onError?.(new Event('error'))
        return
      }
      const reader = res.body.getReader()
      const decoder = new TextDecoder()
      let buf = ''
      while (!ac.signal.aborted) {
        const { done, value } = await reader.read()
        if (done) break
        buf += decoder.decode(value, { stream: true })
        const parts = buf.split('\n\n')
        buf = parts.pop() || ''
        for (const chunk of parts) {
          const lines = chunk.split('\n')
          let event = 'message'
          let data = ''
          for (const line of lines) {
            if (line.startsWith('event:')) event = line.slice(6).trim()
            else if (line.startsWith('data:')) data += line.slice(5).trim()
          }
          if (!data) continue
          try {
            const parsed = JSON.parse(data) as {
              state?: PresencePlaybackState | null
              lyrics?: PresenceLyrics | null
              command?: PresenceCommand
            }
            if (event === 'state') handlers.onState?.(parsed.state ?? null)
            if (event === 'lyrics') handlers.onLyrics?.(parsed.lyrics ?? null)
            if (event === 'command' && parsed.command) {
              handlers.onCommand?.(parsed.command)
            }
          } catch {
            /* ignore */
          }
        }
      }
    } catch (err) {
      if (!ac.signal.aborted) handlers.onError?.(err as Event)
    }
  })()

  return () => ac.abort()
}
