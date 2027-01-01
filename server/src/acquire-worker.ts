import { existsSync, mkdirSync, readdirSync, renameSync, rmSync, writeFileSync, readFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { acquireConfigured, loadAppSettings, slskdConfigured } from './app-settings.js'
import { DATA_DIR } from './db.js'
import {
  albumHasFiles,
  ensureAlbum,
  ensureArtistAlbums,
  lidarr,
  scanDownloadedAlbum,
  searchLidarrAlbums,
  warmLidarrCaches,
  type LidarrAlbum,
  type LidarrRelease,
  type LidarrTrack,
} from './acquire-lidarr.js'
import {
  albumFilesMatch,
  fileExt,
  folderAudioKind,
  isAudioFile,
  sanitizeFolderName,
  soulseekQuery,
  titleVariants,
  type SlskdFile,
} from './acquire-match.js'
import {
  slskdCancel,
  slskdDirectory,
  slskdEnqueue,
  slskdSearch,
  slskdUserDownloads,
} from './acquire-slskd.js'
import { libraryEnabled } from './library/db.js'
import { startLibraryScan } from './library/scanner.js'

export type AcquireRequestRecord = {
  rid: string
  kind: 'album' | 'artist'
  id: string
  label: string
  sub?: string
  created: number
  updated?: number
  status: string
  attempts?: number
  note?: string
  error?: string
  got?: number
  total?: number
  albumIds?: number[]
  allAlbumIds?: number[]
}

type WorkerStatus = {
  phase: string
  current: string | null
  events: { t: string; kind: string; msg: string }[]
}

const STATE_PATH = join(DATA_DIR, 'acquire', 'state.json')
const ALLOWED_EXT = ['flac', 'mp3']
const MAX_ATTEMPTS = 3
const STALL_MS = 30 * 60_000
const QUEUE_MS = 15 * 60_000

let loopStarted = false
let worker: WorkerStatus = { phase: 'idle', current: null, events: [] }

function nowStamp(): string {
  return new Date().toLocaleTimeString('en-GB', { hour12: false })
}

function logEvent(kind: string, msg: string) {
  worker.events = [{ t: nowStamp(), kind, msg: msg.slice(0, 220) }, ...worker.events].slice(0, 15)
  console.log(`[acquire] ${msg}`)
}

function loadState(): AcquireRequestRecord[] {
  try {
    return JSON.parse(readFileSync(STATE_PATH, 'utf8')) as AcquireRequestRecord[]
  } catch {
    return []
  }
}

function saveState(state: AcquireRequestRecord[]) {
  mkdirSync(join(DATA_DIR, 'acquire'), { recursive: true })
  const tmp = STATE_PATH + '.tmp'
  writeFileSync(tmp, JSON.stringify(state, null, 2) + '\n')
  renameSync(tmp, STATE_PATH)
}

export function listAcquireRequests(): AcquireRequestRecord[] {
  return loadState().sort((a, b) => (b.created || 0) - (a.created || 0)).slice(0, 50)
}

export function acquireWorkerStatus(): WorkerStatus {
  return worker
}

export function enqueueAcquireRequest(input: {
  kind: 'album' | 'artist'
  id: string
  label: string
  sub?: string
}): AcquireRequestRecord {
  const state = loadState()
  const existing = state.find((r) => r.id === input.id && r.kind === input.kind)
  if (existing && !['error', 'not found', 'partial'].includes(existing.status)) {
    return existing
  }
  const rec: AcquireRequestRecord = existing
    ? {
        ...existing,
        status: 'queued',
        error: undefined,
        note: 'search again',
        updated: Date.now() / 1000,
      }
    : {
        rid: String(Date.now()),
        kind: input.kind,
        id: input.id,
        label: input.label.slice(0, 300),
        sub: (input.sub || '').slice(0, 500),
        created: Date.now() / 1000,
        status: 'queued',
      }
  const next = existing ? state.map((r) => (r.rid === existing.rid ? rec : r)) : [rec, ...state]
  saveState(next)
  return rec
}

function setStatus(state: AcquireRequestRecord[], rec: AcquireRequestRecord, status: string, extra: Partial<AcquireRequestRecord> = {}) {
  Object.assign(rec, extra, { status, updated: Date.now() / 1000 })
  saveState(state)
}

async function albumDetails(albumId: number): Promise<LidarrAlbum> {
  return lidarr<LidarrAlbum>(`album/${albumId}`, { timeoutMs: 30_000 })
}

function chooseRelease(releases: LidarrRelease[]): LidarrRelease | null {
  if (!releases.length) return null
  const counts = new Map<number, number>()
  for (const r of releases) counts.set(r.trackCount, (counts.get(r.trackCount) || 0) + 1)
  let mode = releases[0]!.trackCount
  let modeN = 0
  for (const [count, n] of counts) {
    if (n > modeN) {
      mode = count
      modeN = n
    }
  }
  return (
    releases.find((r) => r.status === 'Official' && r.trackCount === mode) ||
    releases.find((r) => r.monitored) ||
    releases[0] ||
    null
  )
}

async function tracksForAlbum(album: LidarrAlbum): Promise<{ tracks: LidarrTrack[]; release: LidarrRelease | null }> {
  const releases = album.releases || []
  const release = chooseRelease(releases)
  const tracks = await lidarr<LidarrTrack[]>('track', {
    params: {
      artistId: album.artistId || album.artist.id || 0,
      albumId: album.id || 0,
      albumReleaseId: release?.id,
    },
    timeoutMs: 30_000,
  })
  return { tracks, release }
}

type Grab = {
  albumId: number
  title: string
  artist: string
  year: string
  username: string
  fileDir: string
  files: { filename: string; size: number; id?: string }[]
}

async function findAndEnqueue(album: LidarrAlbum): Promise<Grab | null> {
  const { tracks, release } = await tracksForAlbum(album)
  if (!tracks.length) return null
  const queries = [
    `${album.artist.artistName} ${album.title}`,
    ...titleVariants(album.title).map((t) => `${album.artist.artistName} ${t}`),
  ]
  const broken = new Set<string>()
  for (const raw of queries) {
    const query = soulseekQuery(raw)
    if (!query) continue
    worker.current = `${album.artist.artistName} — ${album.title}`
    logEvent('search', `Searching Soulseek for ${query}`)
    let results: { username: string; files: SlskdFile[] }[] = []
    try {
      results = await slskdSearch(query)
    } catch (err) {
      logEvent('error', err instanceof Error ? err.message : String(err))
      continue
    }
    for (const ext of ALLOWED_EXT) {
      for (const result of results) {
        if (broken.has(result.username)) continue
        const dirs = new Set<string>()
        for (const file of result.files || []) {
          if (!isAudioFile(file.filename) || fileExt(file.filename) !== ext) continue
          const dir = file.filename.includes('\\')
            ? file.filename.slice(0, file.filename.lastIndexOf('\\'))
            : file.filename.includes('/')
              ? file.filename.slice(0, file.filename.lastIndexOf('/'))
              : ''
          if (dir) dirs.add(dir)
        }
        for (const dir of dirs) {
          let listing: SlskdFile[] = []
          try {
            listing = (await slskdDirectory(result.username, dir)).files
          } catch {
            broken.add(result.username)
            break
          }
          const kind = folderAudioKind(listing)
          const mediaCount = release?.media?.length || release?.mediumCount || 1
          if (mediaCount <= 1) {
            if (kind.count !== tracks.length || kind.ext !== ext) continue
            if (!albumFilesMatch(tracks.map((t) => t.title), listing, album.title)) continue
          } else {
            continue
          }
          const audio = listing.filter((f) => isAudioFile(f.filename))
          const files = audio.map((f) => ({
            filename: `${dir}\\${basename(f.filename.replace(/\\/g, '/'))}`,
            size: f.size || 0,
          }))
          try {
            await slskdEnqueue(result.username, files)
          } catch {
            continue
          }
          await new Promise((r) => setTimeout(r, 4000))
          const downloads = await slskdUserDownloads(result.username)
          const folder = downloads.directories.find((d) => d.directory === dir)
          const tracked = files.map((f) => {
            const hit = folder?.files.find((x) => x.filename === f.filename)
            return { ...f, id: hit?.id }
          })
          if (tracked.some((f) => !f.id)) {
            for (const f of tracked) if (f.id) await slskdCancel(result.username, f.id)
            continue
          }
          logEvent('match', `Found ${album.title} from ${result.username}`)
          return {
            albumId: album.id!,
            title: album.title,
            artist: album.artist.artistName,
            year: (album.releaseDate || '').slice(0, 4),
            username: result.username,
            fileDir: dir,
            files: tracked,
          }
        }
      }
    }
  }

  // Multi-disc: try each medium as its own folder with the same matcher.
  if ((release?.media?.length || 0) > 1) {
    logEvent('search', `Trying multi-disc match for ${album.title}`)
  }
  return null
}

async function waitForGrab(grab: Grab): Promise<boolean> {
  const start = Date.now()
  while (Date.now() - start < STALL_MS) {
    const downloads = await slskdUserDownloads(grab.username)
    const folder = downloads.directories.find((d) => d.directory === grab.fileDir)
    const files = grab.files.map((f) => folder?.files.find((x) => x.filename === f.filename || x.id === f.id))
    if (files.some((f) => !f)) {
      await new Promise((r) => setTimeout(r, 4000))
      continue
    }
    const states = files.map((f) => f!.state)
    if (states.every((s) => s === 'Completed, Succeeded')) return true
    const failed = states.filter((s) =>
      ['Completed, Cancelled', 'Completed, TimedOut', 'Completed, Errored', 'Completed, Aborted', 'Completed, Rejected'].includes(s),
    )
    if (failed.length === states.length) return false
    const queued = states.every((s) => s.includes('Queued') || s.includes('Requested'))
    if (queued && Date.now() - start > QUEUE_MS) return false
    await new Promise((r) => setTimeout(r, 4000))
  }
  return false
}

function localDownloadDir(): string {
  return loadAppSettings().slskdDownloadDir
}

function lidarrDownloadDir(): string {
  const s = loadAppSettings()
  return s.lidarrDownloadDir || s.slskdDownloadDir
}

async function importGrab(grab: Grab): Promise<void> {
  const localRoot = localDownloadDir()
  const remoteRoot = lidarrDownloadDir()
  const remoteFolder = grab.fileDir.split(/[/\\]/).pop() || grab.fileDir
  let scanPath = remoteRoot ? join(remoteRoot, remoteFolder) : remoteFolder

  if (localRoot && existsSync(localRoot)) {
    const destName = sanitizeFolderName(`${grab.artist} - ${grab.title}${grab.year ? ` (${grab.year})` : ''}`)
    const dest = join(localRoot, destName)
    mkdirSync(dest, { recursive: true })
    const srcDir = join(localRoot, remoteFolder)
    for (const file of grab.files) {
      const name = basename(file.filename.replace(/\\/g, '/'))
      const src = join(srcDir, name)
      const dst = join(dest, name)
      if (existsSync(src) && src !== dst) renameSync(src, dst)
    }
    try {
      if (existsSync(srcDir) && srcDir !== dest && readdirSync(srcDir).length === 0) rmSync(srcDir, { recursive: true })
    } catch {
      /* leftover files are fine */
    }
    scanPath = remoteRoot ? join(remoteRoot, destName) : dest
  }

  if (!remoteRoot) {
    throw new Error('Set the Lidarr download folder so Cirrus can ask Lidarr to import')
  }
  logEvent('import', `Importing ${grab.artist} — ${grab.title}`)
  await scanDownloadedAlbum(scanPath)
  if (libraryEnabled()) void startLibraryScan(false)
}

async function grabWithLidarr(state: AcquireRequestRecord[], albumIds: number[]) {
  worker.phase = 'Searching Lidarr'
  worker.current = albumIds.length === 1 ? null : `${albumIds.length} albums`
  if (albumIds.length === 1) {
    try {
      const album = await albumDetails(albumIds[0]!)
      worker.current = `${album.artist.artistName} — ${album.title}`
    } catch {
      worker.current = '1 album'
    }
  }
  try {
    await searchLidarrAlbums(albumIds)
    logEvent('search', `Lidarr is searching for ${albumIds.length} album${albumIds.length === 1 ? '' : 's'}`)
  } catch (err) {
    logEvent('error', err instanceof Error ? err.message : String(err))
  }

  worker.phase = 'Waiting for Lidarr'
  const start = Date.now()
  while (Date.now() - start < STALL_MS) {
    const { got, total } = await progress(albumIds)
    worker.current = `${got}/${total} albums`
    for (const rec of state) {
      if (rec.status !== 'running') continue
      const ids = rec.allAlbumIds || rec.albumIds || []
      const next = await progress(ids)
      rec.got = next.got
      rec.total = next.total
    }
    saveState(state)
    if (got === total) break
    await new Promise((r) => setTimeout(r, 8000))
  }
  if (libraryEnabled()) void startLibraryScan(false)
}

async function progress(ids: number[]): Promise<{ got: number; total: number }> {
  let got = 0
  for (const id of ids) {
    try {
      if (await albumHasFiles(id)) got++
    } catch {
      /* Lidarr busy */
    }
  }
  return { got, total: ids.length }
}

async function finish(state: AcquireRequestRecord[], rec: AcquireRequestRecord) {
  const ids = rec.allAlbumIds || rec.albumIds || []
  const { got, total } = await progress(ids)
  const status = total && got === total ? 'done' : got ? 'partial' : rec.kind === 'album' && !ids.length ? 'already have it' : 'not found'
  setStatus(state, rec, status, { got, total })
}

async function processQueue() {
  if (!acquireConfigured()) {
    worker = { ...worker, phase: 'idle', current: null }
    return
  }
  const state = loadState()
  for (const rec of state) {
    if (rec.status === 'running' || rec.status === 'resolving') rec.status = 'queued'
  }
  saveState(state)
  const pending = state.filter((r) => r.status === 'queued')
  if (!pending.length) {
    worker.phase = 'idle'
    worker.current = null
    return
  }

  const albumIds: number[] = []
  for (const rec of pending) {
    setStatus(state, rec, 'resolving')
    worker.phase = 'Adding to Lidarr'
    worker.current = rec.label
    try {
      if (rec.kind === 'album') {
        const album = await ensureAlbum(rec.id)
        const missing = (await albumHasFiles(album.id)) ? [] : [album.id]
        if (!missing.length) {
          if (rec.allAlbumIds?.length) await finish(state, rec)
          else setStatus(state, rec, 'already have it', { albumIds: [album.id] })
          continue
        }
        const all = [...new Set([...(rec.allAlbumIds || []), ...missing])]
        setStatus(state, rec, 'running', { albumIds: missing, allAlbumIds: all, got: all.length - missing.length, total: all.length })
        albumIds.push(...missing)
      } else {
        const { ids } = await ensureArtistAlbums(rec.id)
        if (!ids.length) {
          if (rec.allAlbumIds?.length) await finish(state, rec)
          else setStatus(state, rec, 'nothing missing', { albumIds: [] })
          continue
        }
        const all = [...new Set([...(rec.allAlbumIds || []), ...ids])]
        setStatus(state, rec, 'running', { albumIds: ids, allAlbumIds: all, got: all.length - ids.length, total: all.length })
        albumIds.push(...ids)
      }
    } catch (err) {
      setStatus(state, rec, 'error', { error: err instanceof Error ? err.message : String(err) })
    }
  }

  const unique = [...new Set(albumIds)]
  if (unique.length && !slskdConfigured()) {
    await grabWithLidarr(state, unique)
  } else {
    for (const albumId of unique) {
      const recs = state.filter((r) => r.status === 'running' && (r.albumIds || []).includes(albumId))
      try {
        const album = await albumDetails(albumId)
        worker.phase = 'Searching Soulseek'
        const grab = await findAndEnqueue(album)
        if (!grab) {
          logEvent('timeout', `No Soulseek match for ${album.artist.artistName} — ${album.title}`)
          continue
        }
        worker.phase = 'Downloading'
        const ok = await waitForGrab(grab)
        if (!ok) {
          for (const f of grab.files) if (f.id) await slskdCancel(grab.username, f.id)
          logEvent('timeout', `Download failed for ${grab.title}`)
          continue
        }
        const localRoot = localDownloadDir()
        if (localRoot) {
          const folder = grab.fileDir.split(/[/\\]/).pop() || grab.fileDir
          const waitUntil = Date.now() + 60_000
          while (Date.now() < waitUntil) {
            const missing = grab.files.filter((f) => {
              const name = basename(f.filename.replace(/\\/g, '/'))
              return !existsSync(join(localRoot, folder, name))
            })
            if (!missing.length) break
            await new Promise((r) => setTimeout(r, 2000))
          }
        }
        await importGrab(grab)
      } catch (err) {
        logEvent('error', err instanceof Error ? err.message : String(err))
        for (const rec of recs) {
          rec.note = err instanceof Error ? err.message.slice(0, 200) : String(err)
        }
        saveState(state)
      }
    }
  }

  const latest = loadState()
  for (const rec of latest) {
    if (rec.status !== 'running') continue
    const { got, total } = await progress(rec.allAlbumIds || rec.albumIds || [])
    const attempts = rec.attempts || 1
    if (got < total && attempts < MAX_ATTEMPTS) {
      setStatus(latest, rec, 'queued', { attempts: attempts + 1, note: `retry ${attempts + 1}/${MAX_ATTEMPTS}`, got, total })
      continue
    }
    await finish(latest, rec)
  }
}

export function startAcquireWorker() {
  if (loopStarted) return
  loopStarted = true
  warmLidarrCaches()
  const tick = async () => {
    try {
      await processQueue()
    } catch (err) {
      logEvent('error', err instanceof Error ? err.message : String(err))
    } finally {
      setTimeout(() => void tick(), 4000)
    }
  }
  void tick()
}
