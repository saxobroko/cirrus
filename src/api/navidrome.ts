import { api } from './account'

/** Navidrome criteria JSON — the body of an .nsp file minus name/comment */
export interface SmartRules {
  all?: unknown[]
  any?: unknown[]
  sort?: string
  order?: 'asc' | 'desc'
  limit?: number
  limitPercent?: number
  refreshDelay?: string
}

/** Playlist as Navidrome's native API sees it (rules, refresh time, ownership) */
export interface NavidromePlaylist {
  id: string
  name: string
  comment: string
  public: boolean
  owner: string
  ownerId: string
  songCount: number
  duration: number
  createdAt: string | null
  updatedAt: string | null
  smart: boolean
  rules: SmartRules | null
  evaluatedAt: string | null
  fileBacked: boolean
  sync: boolean
}

export async function getNavidromePlaylists() {
  const r = await api<{ playlists: NavidromePlaylist[] }>('/api/navidrome/playlists')
  return r.playlists
}

export async function getNavidromePlaylist(id: string) {
  const r = await api<{ playlist: NavidromePlaylist }>(
    `/api/navidrome/playlists/${encodeURIComponent(id)}`,
  )
  return r.playlist
}

export async function createSmartPlaylist(input: {
  name: string
  comment?: string
  public?: boolean
  rules: SmartRules
}) {
  const r = await api<{ playlist: NavidromePlaylist }>('/api/navidrome/playlists', {
    method: 'POST',
    body: JSON.stringify(input),
  })
  return r.playlist
}

export async function updateSmartPlaylist(
  id: string,
  input: { name?: string; comment?: string; public?: boolean; rules?: SmartRules },
) {
  const r = await api<{ playlist: NavidromePlaylist }>(
    `/api/navidrome/playlists/${encodeURIComponent(id)}`,
    { method: 'PUT', body: JSON.stringify(input) },
  )
  return r.playlist
}
