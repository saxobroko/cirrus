import { api } from './account'

export type AcquireKind = 'song' | 'album' | 'artist'

export interface AcquireResult {
  /** Song searches resolve to the albums/singles that contain the song */
  kind: 'album' | 'artist'
  /** MusicBrainz release-group or artist id */
  id: string
  title: string
  sub: string
  inLibrary?: boolean
  /** Apple CDN ~40px starter (server-enriched) */
  coverTiny?: string
  /** Apple CDN ~200px upgrade (server-enriched) */
  coverFull?: string
}

export type RequestStatus =
  | 'queued'
  | 'resolving'
  | 'running'
  | 'done'
  | 'partial'
  | 'not found'
  | 'error'
  | 'already have it'
  | 'nothing missing'

export interface AcquireRequest {
  rid: string
  kind: 'album' | 'artist'
  id: string
  label: string
  sub?: string
  created: number
  updated?: number
  status: RequestStatus | string
  attempts?: number
  note?: string
  error?: string
  got?: number
  total?: number
  albumIds?: number[]
}

export interface AcquireDownload {
  user: string
  name: string
  files: number
  size: number
  done: number
  speed: number
  status: 'downloading' | 'queued' | 'done' | 'failed' | string
  latest: string
}

export interface AcquireEvent {
  t: string
  kind: string
  msg: string
}

export interface AcquireImport {
  t: string
  event: string
  artist: string
  album: string
}

export type AcquireState =
  | { enabled: false }
  | {
      enabled: true
      ts: number
      wanted: number | null
      /** slskd when Soulseek is configured, otherwise Lidarr download clients */
      grabber?: 'slskd' | 'lidarr'
      /** Local MusicBrainz mirror when configured in Admin settings */
      musicbrainzUrl?: string | null
      downloads: AcquireDownload[]
      soularr: { phase: string; current: string | null; events: AcquireEvent[] }
      imports: AcquireImport[]
      requests: {
        items: AcquireRequest[]
        worker: { phase: string; current: string | null; events: AcquireEvent[] } | null
        error: string | null
      }
    }

export function getAcquireState() {
  return api<AcquireState>('/api/acquire/state')
}

export function searchAcquire(kind: AcquireKind, q: string, artist = '') {
  const params = new URLSearchParams({ kind, q, artist })
  return api<{ results: AcquireResult[] }>(`/api/acquire/search?${params}`)
}

export function requestAcquire(item: Pick<AcquireResult, 'kind' | 'id' | 'title' | 'sub'>) {
  return api<{ status: 'ok' }>('/api/acquire/request', {
    method: 'POST',
    body: JSON.stringify({ kind: item.kind, id: item.id, label: item.title, sub: item.sub }),
  })
}
