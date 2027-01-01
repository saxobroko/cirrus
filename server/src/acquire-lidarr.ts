import { loadAppSettings } from './app-settings.js'
import { AcquireError, fetchJson } from './acquire-http.js'

export type LidarrArtist = {
  id?: number
  artistName: string
  foreignArtistId: string
  disambiguation?: string
  artistType?: string
  qualityProfileId?: number
  metadataProfileId?: number
  rootFolderPath?: string
  monitored?: boolean
  monitorNewItems?: string
  addOptions?: Record<string, unknown>
}

export type LidarrAlbum = {
  id?: number
  title: string
  foreignAlbumId: string
  albumType?: string
  secondaryTypes?: unknown[]
  releaseDate?: string
  artistId?: number
  artist: LidarrArtist
  monitored?: boolean
  anyReleaseOk?: boolean
  addOptions?: Record<string, unknown>
  statistics?: { trackFileCount?: number }
  releases?: LidarrRelease[]
}

export type LidarrRelease = {
  id: number
  monitored?: boolean
  trackCount: number
  format: string
  status: string
  country?: string[]
  mediumCount?: number
  media?: { mediumNumber: number }[]
}

export type LidarrTrack = {
  title: string
  albumId: number
  mediumNumber?: number
}

function creds() {
  const s = loadAppSettings()
  if (!s.lidarrUrl || !s.lidarrApiKey) throw new AcquireError('Lidarr is not configured', 404)
  return s
}

export async function lidarr<T>(
  path: string,
  opts: {
    params?: Record<string, string | number | boolean | undefined>
    body?: unknown
    method?: string
    timeoutMs?: number
  } = {},
): Promise<T> {
  const s = creds()
  const q = new URLSearchParams()
  for (const [k, v] of Object.entries(opts.params || {})) {
    if (v === undefined) continue
    q.set(k, String(v))
  }
  const url = `${s.lidarrUrl}/api/v1/${path}${q.size ? `?${q}` : ''}`
  return fetchJson<T>(url, {
    method: opts.method || (opts.body !== undefined ? 'POST' : 'GET'),
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/json',
      'X-Api-Key': s.lidarrApiKey,
    },
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    timeoutMs: opts.timeoutMs ?? 30_000,
  })
}

export async function probeLidarr(url: string, apiKey: string): Promise<void> {
  const base = url.replace(/\/+$/, '')
  await fetchJson(`${base}/api/v1/system/status`, {
    headers: { Accept: 'application/json', 'X-Api-Key': apiKey },
    timeoutMs: 10_000,
  })
}

export async function lidarrRootFolder(): Promise<string> {
  const configured = loadAppSettings().lidarrRootFolder
  if (configured) return configured
  const roots = await lidarr<{ path: string }[]>('rootfolder')
  const path = roots[0]?.path
  if (!path) throw new AcquireError('Lidarr has no root folder', 502)
  return path
}

export async function lidarrProfiles(): Promise<{ quality: number; metadata: number }> {
  const s = loadAppSettings()
  let quality = s.qualityProfileId
  let metadata = s.metadataProfileId
  if (!quality) {
    const list = await lidarr<{ id: number }[]>('qualityprofile')
    quality = list[0]?.id || 1
  }
  if (!metadata) {
    const list = await lidarr<{ id: number }[]>('metadataprofile')
    metadata = list[0]?.id || 1
  }
  return { quality, metadata }
}

export async function lookupAlbum(mbid: string): Promise<LidarrAlbum> {
  const res = await lidarr<LidarrAlbum[]>('album/lookup', {
    params: { term: `lidarr:${mbid}` },
    timeoutMs: 30_000,
  })
  if (!res[0]) throw new AcquireError('Album not found in Lidarr metadata', 404)
  return res[0]
}

export async function lookupArtist(mbid: string): Promise<LidarrArtist> {
  const res = await lidarr<LidarrArtist[]>('artist/lookup', {
    params: { term: `lidarr:${mbid}` },
    timeoutMs: 30_000,
  })
  if (!res[0]) throw new AcquireError('Artist not found in Lidarr metadata', 404)
  return res[0]
}

export async function albumHasFiles(albumId: number): Promise<boolean> {
  const album = await lidarr<LidarrAlbum>(`album/${albumId}`, { timeoutMs: 20_000 })
  return (album.statistics?.trackFileCount || 0) > 0
}

async function waitFor<T>(fn: () => Promise<T | null | undefined>, timeoutMs: number, everyMs: number): Promise<T | null> {
  const end = Date.now() + timeoutMs
  while (Date.now() < end) {
    const v = await fn()
    if (v) return v
    await new Promise((r) => setTimeout(r, everyMs))
  }
  return null
}

export async function ensureAlbum(mbid: string): Promise<{ id: number; title: string; year: string; artist: string }> {
  let album = await lookupAlbum(mbid)
  if (!album.id) {
    const root = await lidarrRootFolder()
    const profiles = await lidarrProfiles()
    album.monitored = true
    album.anyReleaseOk = true
    album.addOptions = { searchForNewAlbum: false }
    if (!album.artist.id) {
      album.artist = {
        ...album.artist,
        qualityProfileId: profiles.quality,
        metadataProfileId: profiles.metadata,
        rootFolderPath: root,
        monitored: true,
        monitorNewItems: 'none',
        addOptions: { monitor: 'none', searchForMissingAlbums: false },
      }
    }
    album = await lidarr<LidarrAlbum>('album', { body: album, timeoutMs: 90_000 })
  }
  try {
    await lidarr('album/monitor', {
      method: 'PUT',
      body: { albumIds: [album.id], monitored: true },
      timeoutMs: 20_000,
    })
  } catch {
    /* hung Lidarr should not block the Soulseek search */
  }
  if (!album.releases?.length && album.id) {
    await waitFor(async () => {
      const fresh = await lidarr<LidarrAlbum>(`album/${album.id}`, { timeoutMs: 20_000 })
      return fresh.releases?.length ? fresh : null
    }, 60_000, 5_000)
  }
  return {
    id: album.id!,
    title: album.title,
    year: (album.releaseDate || '').slice(0, 4),
    artist: album.artist.artistName,
  }
}

const ARTIST_TYPES = new Set(['Album', 'EP'])
const MAX_ARTIST_ALBUMS = 60

export async function ensureArtistAlbums(mbid: string): Promise<{ ids: number[]; name: string }> {
  let artist = await lookupArtist(mbid)
  if (!artist.id) {
    const root = await lidarrRootFolder()
    const profiles = await lidarrProfiles()
    artist = await lidarr<LidarrArtist>('artist', {
      body: {
        ...artist,
        qualityProfileId: profiles.quality,
        metadataProfileId: profiles.metadata,
        rootFolderPath: root,
        monitored: true,
        monitorNewItems: 'all',
        addOptions: { monitor: 'all', searchForMissingAlbums: false },
      },
      timeoutMs: 90_000,
    })
  }
  const albums =
    (await waitFor(
      async () => {
        const list = await lidarr<LidarrAlbum[]>('album', { params: { artistId: artist.id! } })
        return list.length ? list : null
      },
      600_000,
      10_000,
    )) || []
  const wanted = albums
    .filter(
      (a) =>
        ARTIST_TYPES.has(a.albumType || '') &&
        !(a.secondaryTypes && a.secondaryTypes.length) &&
        (a.statistics?.trackFileCount || 0) === 0,
    )
    .sort((a, b) => (b.releaseDate || '').localeCompare(a.releaseDate || ''))
    .slice(0, MAX_ARTIST_ALBUMS)
  if (wanted.length) {
    await lidarr('album/monitor', {
      method: 'PUT',
      body: { albumIds: wanted.map((a) => a.id), monitored: true },
    })
  }
  return { ids: wanted.map((a) => a.id!).filter(Boolean), name: artist.artistName }
}

let wantedCache: { at: number; value: number | null } | null = null
let wantedInflight: Promise<void> | null = null

async function refreshWantedCount(): Promise<void> {
  try {
    const page = await lidarr<{ totalRecords?: number }>('wanted/missing', {
      params: { page: 1, pageSize: 1 },
      timeoutMs: 25_000,
    })
    wantedCache = { at: Date.now(), value: page.totalRecords ?? null }
  } catch {
    if (wantedCache) wantedCache = { ...wantedCache, at: Date.now() }
  }
}

/** Last known Lidarr wanted count. Refreshes in the background so Get music stays responsive. */
export function lidarrWantedCount(): number | null {
  if (!wantedCache || Date.now() - wantedCache.at >= 60_000) {
    if (!wantedInflight) {
      wantedInflight = refreshWantedCount().finally(() => {
        wantedInflight = null
      })
    }
  }
  return wantedCache?.value ?? null
}

type LidarrImportRow = { t: string; event: string; artist: string; album: string }

let importsCache: { at: number; value: LidarrImportRow[] } | null = null
let importsInflight: Promise<void> | null = null

async function fetchLidarrImports(): Promise<LidarrImportRow[]> {
  try {
    const history = await lidarr<{
      records?: {
        eventType?: string
        date?: string
        albumId?: number
        artist?: { artistName?: string }
        album?: { title?: string }
      }[]
    }>('history', {
      params: {
        page: 1,
        pageSize: 40,
        sortKey: 'date',
        sortDirection: 'descending',
        includeArtist: true,
        includeAlbum: true,
      },
      timeoutMs: 20_000,
    })
    const out: LidarrImportRow[] = []
    const seen = new Set<string>()
    for (const r of history.records || []) {
      const et = r.eventType || ''
      if (!['trackFileImported', 'albumImportIncomplete', 'downloadImported', 'downloadFailed'].includes(et)) {
        continue
      }
      const key = `${r.albumId}|${et}`
      if (seen.has(key)) continue
      seen.add(key)
      out.push({
        t: r.date || '',
        event: et,
        artist: r.artist?.artistName || '',
        album: r.album?.title || '',
      })
      if (out.length >= 15) break
    }
    return out
  } catch {
    return importsCache?.value ?? []
  }
}

async function refreshLidarrImports(): Promise<void> {
  importsCache = { at: Date.now(), value: await fetchLidarrImports() }
}

/** Recent Lidarr imports. Refreshes in the background so Get music stays responsive. */
export function lidarrImports(): LidarrImportRow[] {
  if (!importsCache || Date.now() - importsCache.at >= 30_000) {
    if (!importsInflight) {
      importsInflight = refreshLidarrImports().finally(() => {
        importsInflight = null
      })
    }
  }
  return importsCache?.value ?? []
}

export function warmLidarrCaches(): void {
  void lidarrWantedCount()
  void lidarrImports()
}

export async function searchLidarrAlbums(albumIds: number[]): Promise<void> {
  const ids = [...new Set(albumIds.filter((id) => id > 0))]
  if (!ids.length) return
  const command = await lidarr<{ id: number }>('command', {
    body: { name: 'AlbumSearch', albumIds: ids },
    timeoutMs: 30_000,
  })
  const end = Date.now() + 10 * 60_000
  while (Date.now() < end) {
    const current = await lidarr<{ status?: string; message?: string }>(`command/${command.id}`, {
      timeoutMs: 15_000,
    })
    const status = String(current.status || '').toLowerCase()
    if (status && !['queued', 'started'].includes(status)) {
      if (status.includes('fail') || (current.message || '').toLowerCase().includes('fail')) {
        throw new AcquireError(current.message || 'Lidarr album search failed', 502)
      }
      return
    }
    await new Promise((r) => setTimeout(r, 2000))
  }
}

type LidarrQueueRecord = {
  albumId?: number
  title?: string
  status?: string
  trackedDownloadState?: string
  size?: number
  sizeleft?: number
  downloadClient?: string
  estimatedCompletionTime?: string
  album?: { title?: string }
  artist?: { artistName?: string }
}

export type LidarrQueueDownload = {
  user: string
  name: string
  files: number
  size: number
  done: number
  speed: number
  status: string
  latest: string
}

function queueStatus(row: LidarrQueueRecord): string {
  const status = `${row.status ?? ''} ${row.trackedDownloadState ?? ''}`.toLowerCase()
  if (status.includes('fail')) return 'failed'
  if (status.includes('complet') || status.includes('import')) return 'done'
  if (status.includes('download')) return 'downloading'
  return 'queued'
}

/** Active Lidarr download-client queue, shaped like the Get music downloads list. */
export async function lidarrQueueDownloads(): Promise<LidarrQueueDownload[]> {
  try {
    let page: LidarrQueueRecord[] | { records?: LidarrQueueRecord[] }
    try {
      page = await lidarr<LidarrQueueRecord[] | { records?: LidarrQueueRecord[] }>('queue', {
        params: { page: 1, pageSize: 50, includeAlbum: true, includeArtist: true },
        timeoutMs: 15_000,
      })
    } catch {
      page = await lidarr<LidarrQueueRecord[] | { records?: LidarrQueueRecord[] }>('queue', {
        timeoutMs: 15_000,
      })
    }
    const records = Array.isArray(page) ? page : page.records || []
    return records.slice(0, 40).map((row) => {
      const size = row.size || 0
      const left = row.sizeleft || 0
      const album = row.album?.title || row.title || 'Download'
      const artist = row.artist?.artistName
      return {
        user: row.downloadClient || 'Lidarr',
        name: artist ? `${artist} — ${album}` : album,
        files: 1,
        size,
        done: Math.max(0, size - left),
        speed: 0,
        status: queueStatus(row),
        latest: row.estimatedCompletionTime || '',
      }
    })
  } catch {
    return []
  }
}

export async function scanDownloadedAlbum(path: string): Promise<void> {
  const command = await lidarr<{ id: number }>('command', {
    body: { name: 'DownloadedAlbumsScan', path },
    timeoutMs: 30_000,
  })
  const end = Date.now() + 10 * 60_000
  while (Date.now() < end) {
    const current = await lidarr<{ status?: string; message?: string }>(`command/${command.id}`, {
      timeoutMs: 15_000,
    })
    if (current.status && !['queued', 'started'].includes(current.status)) {
      if ((current.message || '').includes('Failed')) {
        throw new AcquireError(current.message || 'Lidarr import failed', 502)
      }
      return
    }
    await new Promise((r) => setTimeout(r, 2000))
  }
}
