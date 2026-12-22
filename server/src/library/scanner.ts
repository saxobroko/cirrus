/**
 * Filesystem music scanner — tags via music-metadata, index in SQLite.
 */
import { existsSync, promises as fs } from 'node:fs'
import { dirname, extname, join, resolve, sep } from 'node:path'
import {
  FOLDER_COVER_NAMES,
  parseAudioFile,
  tryEmbeddedCover,
} from './audio-meta.js'
import {
  COVERS_DIR,
  getLibraryDb,
  idFrom,
  libraryEnabled,
  metaGet,
  metaSet,
  MUSIC_PATHS,
} from './db.js'
import {
  extractEmbeddedLyrics,
  readSidecarLyrics,
  type StoredLyrics,
} from './lyrics.js'
import { splitArtistCreditNames } from './artist-credits.js'
import { warmWordIndex } from './word-index.js'

const AUDIO_EXT = new Set([
  '.mp3',
  '.flac',
  '.m4a',
  '.aac',
  '.ogg',
  '.opus',
  '.wav',
  '.aiff',
  '.aif',
  '.wma',
  '.alac',
])

const IGNORE_DIR = new Set([
  '@eadir',
  '.@eadir',
  '#recycle',
  '.trash',
  'node_modules',
  '.git',
  'cache',
])
/** Misidentified audio parked out of the library, e.g. `_quarantine-misID/`. */
const IGNORE_DIR_PREFIX = ['_quarantine']

export type ScanProgress = {
  status: 'idle' | 'scanning' | 'done' | 'error'
  startedAt: string | null
  finishedAt: string | null
  filesSeen: number
  filesIndexed: number
  filesRemoved: number
  error: string | null
}

let progress: ScanProgress = {
  status: 'idle',
  startedAt: null,
  finishedAt: null,
  filesSeen: 0,
  filesIndexed: 0,
  filesRemoved: 0,
  error: null,
}

let scanning = false

export function getScanProgress(): ScanProgress {
  return { ...progress }
}

export async function startLibraryScan(force = false): Promise<ScanProgress> {
  if (scanning) return getScanProgress()
  if (!libraryEnabled()) {
    progress = {
      status: 'error',
      startedAt: null,
      finishedAt: new Date().toISOString(),
      filesSeen: 0,
      filesIndexed: 0,
      filesRemoved: 0,
      error: `No music path found. Mount music at ${MUSIC_PATHS.join(' or ')}`,
    }
    metaSet('last_scan_status', 'error')
    metaSet('last_scan_error', progress.error || '')
    return getScanProgress()
  }

  scanning = true
  progress = {
    status: 'scanning',
    startedAt: new Date().toISOString(),
    finishedAt: null,
    filesSeen: 0,
    filesIndexed: 0,
    filesRemoved: 0,
    error: null,
  }
  metaSet('last_scan_status', 'scanning')
  metaSet('last_scan_error', '')

  try {
    await runScan(force)
    progress.status = 'done'
    progress.finishedAt = new Date().toISOString()
    metaSet('last_scan_status', 'done')
    metaSet('last_scan_at', progress.finishedAt)
    metaSet('last_scan_error', '')
    setTimeout(warmWordIndex, 0)
    console.log(
      `[cirrus-library] Scan done: seen=${progress.filesSeen} indexed=${progress.filesIndexed} removed=${progress.filesRemoved}`,
    )
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    progress.status = 'error'
    progress.error = msg
    progress.finishedAt = new Date().toISOString()
    metaSet('last_scan_status', 'error')
    metaSet('last_scan_error', msg)
    console.error('[cirrus-library] Scan failed', err)
  } finally {
    scanning = false
  }
  return getScanProgress()
}

const SCAN_SCHEMA_VERSION = '2'

async function runScan(forceRequested: boolean) {
  const d = getLibraryDb()
  const seenIds = new Set<string>()
  const force = forceRequested || metaGet('scan_schema_version') !== SCAN_SCHEMA_VERSION

  const existing = d.prepare('SELECT id, path, mtime, size FROM songs').all() as {
    id: string
    path: string
    mtime: number
    size: number
  }[]
  const byPath = new Map(existing.map((r) => [r.path, r]))

  for (const root of MUSIC_PATHS) {
    if (!existsSync(root)) continue
    const rootAbs = resolve(root)
    await walk(rootAbs, async (filePath, st) => {
      progress.filesSeen++
      const ext = extname(filePath).toLowerCase()
      if (!AUDIO_EXT.has(ext)) return

      const abs = resolve(filePath)
      if (!abs.startsWith(rootAbs + sep) && abs !== rootAbs) return

      const prev = byPath.get(abs)
      const songId = idFrom('song', abs)
      seenIds.add(songId)

      if (
        !force &&
        prev &&
        prev.mtime === Math.floor(st.mtimeMs) &&
        prev.size === st.size
      ) {
        return
      }

      try {
        await indexFile(abs, st, songId)
        progress.filesIndexed++
      } catch (e) {
        console.warn(
          '[cirrus-library] skip',
          abs,
          e instanceof Error ? e.message : e,
        )
      }
    })
  }

  const del = d.prepare('DELETE FROM songs WHERE id = ?')
  for (const row of existing) {
    if (!seenIds.has(row.id)) {
      del.run(row.id)
      progress.filesRemoved++
    }
  }

  rebuildAggregates()
  metaSet('scan_schema_version', SCAN_SCHEMA_VERSION)
}

async function walk(
  dir: string,
  onFile: (path: string, st: { mtimeMs: number; size: number }) => Promise<void>,
) {
  let entries
  try {
    entries = await fs.readdir(dir, { withFileTypes: true })
  } catch {
    return
  }
  for (const ent of entries) {
    const name = ent.name
    if (name.startsWith('.') && name !== '.') continue
    const full = join(dir, name)
    if (ent.isDirectory()) {
      const lower = name.toLowerCase()
      if (IGNORE_DIR.has(lower) || IGNORE_DIR_PREFIX.some((p) => lower.startsWith(p))) continue
      await walk(full, onFile)
    } else if (ent.isFile()) {
      try {
        const st = await fs.stat(full)
        await onFile(full, st)
      } catch {
        /* ignore */
      }
    }
  }
}

function contentTypeFor(ext: string): string {
  switch (ext) {
    case '.mp3':
      return 'audio/mpeg'
    case '.flac':
      return 'audio/flac'
    case '.m4a':
    case '.alac':
      return 'audio/mp4'
    case '.aac':
      return 'audio/aac'
    case '.ogg':
    case '.opus':
      return 'audio/ogg'
    case '.wav':
      return 'audio/wav'
    case '.aiff':
    case '.aif':
      return 'audio/aiff'
    default:
      return 'application/octet-stream'
  }
}

async function indexFile(
  abs: string,
  st: { mtimeMs: number; size: number },
  songId: string,
) {
  const ext = extname(abs).toLowerCase()
  // skipCovers + FLAC block-walk fallback — see audio-meta.ts
  const meta = await parseAudioFile(abs)
  if (meta.recovered) {
    console.warn('[cirrus-library] recovered', abs)
  }
  const common = meta.common
  const format = meta.format

  const title =
    (common.title || '').trim() ||
    abs.split(sep).pop()?.replace(extname(abs), '') ||
    'Unknown'
  const albumName = (common.album || '').trim() || 'Unknown Album'
  // Album grouping stays on albumartist (stable album ids). Track display uses ARTIST.
  const albumArtistName =
    (common.albumartist || common.artist || '').trim() || 'Unknown Artist'
  const trackArtistDisplay =
    (common.artist || common.albumartist || '').trim() || albumArtistName
  const trackCredits = splitArtistCreditNames(trackArtistDisplay)
  const albumCredits = splitArtistCreditNames(albumArtistName)
  const primaryTrackArtist = trackCredits[0] || trackArtistDisplay
  const track = common.track?.no ?? null
  const disc = common.disk?.no ?? null
  const year = common.year ?? null
  const genre = common.genre?.[0] ?? null
  const duration = Math.round(format.duration || 0)
  const bitRate = format.bitrate ? Math.round(format.bitrate / 1000) : null
  const sampleRate = format.sampleRate ? Math.round(format.sampleRate) : null
  const bitDepth = format.bitsPerSample || null
  const channels = format.numberOfChannels || null
  const rgTrackGain = finiteOrNull(common.replaygain_track_gain?.dB ?? format.trackGain)
  const rgTrackPeak = positiveOrNull(common.replaygain_track_peak?.ratio)
  const rgAlbumGain = finiteOrNull(common.replaygain_album_gain?.dB ?? format.albumGain)
  const rgAlbumPeak = positiveOrNull(common.replaygain_album_peak?.ratio)

  const albumArtistId = idFrom('artist', albumArtistName.toLowerCase())
  const trackArtistId = idFrom('artist', primaryTrackArtist.toLowerCase())
  const albumId = idFrom(
    'album',
    albumArtistName.toLowerCase(),
    albumName.toLowerCase(),
  )

  let coverArtId: string | null = null
  // Folder art first (cheap); embedded cover in a separate try so a bad
  // PICTURE description never drops the whole track from the library.
  const folder = dirname(abs)
  for (const name of FOLDER_COVER_NAMES) {
    const p = join(folder, name)
    if (existsSync(p)) {
      coverArtId = idFrom('cover-file', p)
      const data = await fs.readFile(p)
      await fs.writeFile(join(COVERS_DIR, `${coverArtId}.bin`), data)
      await fs.writeFile(
        join(COVERS_DIR, `${coverArtId}.mime`),
        name.endsWith('.png') ? 'image/png' : 'image/jpeg',
      )
      break
    }
  }
  if (!coverArtId) {
    const pic = await tryEmbeddedCover(abs)
    if (pic?.data) {
      coverArtId = idFrom('cover', songId)
      await fs.writeFile(join(COVERS_DIR, `${coverArtId}.bin`), pic.data)
      await fs.writeFile(
        join(COVERS_DIR, `${coverArtId}.mime`),
        pic.format || 'image/jpeg',
      )
    }
  }

  const hints = { title, artist: common.artist || trackArtistDisplay }
  const embedded = extractEmbeddedLyrics(common.lyrics, hints)
  const sidecar = await readSidecarLyrics(abs, hints)
  const existingLyrics = getLibraryDb()
    .prepare(
      `SELECT lyrics, lyrics_synced, lyrics_source FROM songs WHERE id = ?`,
    )
    .get(songId) as
    | { lyrics: string | null; lyrics_synced: number; lyrics_source: string | null }
    | undefined
  const fetched: StoredLyrics | null =
    existingLyrics?.lyrics && existingLyrics.lyrics_source === 'lrclib'
      ? { text: existingLyrics.lyrics, synced: Boolean(existingLyrics.lyrics_synced), source: 'lrclib' }
      : null

  // Synced beats plain; among equals: sidecar file, embedded tag, LRCLIB cache.
  const candidates = [sidecar, embedded, fetched].filter(
    (c): c is StoredLyrics => c != null,
  )
  const best = candidates.find((c) => c.synced) ?? candidates[0] ?? null
  const lyrics: string | null = best?.text ?? null
  const lyricsSynced = best?.synced ? 1 : 0
  const lyricsSource: string | null = best?.source ?? null

  const d = getLibraryDb()
  const now = new Date().toISOString()

  const upsertArtist = d.prepare(
    `INSERT INTO artists(id, name, sort_name, album_count, cover_art_id)
     VALUES(?, ?, ?, 0, ?)
     ON CONFLICT(id) DO UPDATE SET
       name = excluded.name,
       cover_art_id = COALESCE(artists.cover_art_id, excluded.cover_art_id)`,
  )
  // Full album-artist string (keeps existing album pages) + each credited name.
  const artistNamesToUpsert = new Map<string, string>()
  artistNamesToUpsert.set(albumArtistId, albumArtistName)
  artistNamesToUpsert.set(trackArtistId, primaryTrackArtist)
  for (const name of [...albumCredits, ...trackCredits]) {
    artistNamesToUpsert.set(idFrom('artist', name.toLowerCase()), name)
  }
  for (const [id, name] of artistNamesToUpsert) {
    upsertArtist.run(id, name, name.toLowerCase(), coverArtId)
  }

  d.prepare(
    `INSERT INTO albums(id, name, sort_name, artist_id, artist_name, year, genre, song_count, duration, created, cover_art_id, play_count)
     VALUES(?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?, 0)
     ON CONFLICT(id) DO UPDATE SET
       year = COALESCE(excluded.year, albums.year),
       genre = COALESCE(excluded.genre, albums.genre),
       cover_art_id = COALESCE(albums.cover_art_id, excluded.cover_art_id)`,
  ).run(
    albumId,
    albumName,
    albumName.toLowerCase(),
    albumArtistId,
    albumArtistName,
    year,
    genre,
    now,
    coverArtId,
  )

  d.prepare(
    `INSERT INTO songs(
      id, path, mtime, size, title, album_id, album_name, artist_id, artist_name,
      track, disc, year, genre, duration, bit_rate, content_type, suffix, cover_art_id,
      play_count, created, last_played, lyrics, lyrics_synced, lyrics_source,
      sample_rate, bit_depth, channels,
      rg_track_gain, rg_track_peak, rg_album_gain, rg_album_peak
    ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,0,?,NULL,?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(id) DO UPDATE SET
      path=excluded.path, mtime=excluded.mtime, size=excluded.size, title=excluded.title,
      album_id=excluded.album_id, album_name=excluded.album_name,
      artist_id=excluded.artist_id, artist_name=excluded.artist_name,
      track=excluded.track, disc=excluded.disc, year=excluded.year, genre=excluded.genre,
      duration=excluded.duration, bit_rate=excluded.bit_rate,
      content_type=excluded.content_type, suffix=excluded.suffix,
      cover_art_id=COALESCE(excluded.cover_art_id, songs.cover_art_id),
      lyrics=excluded.lyrics,
      lyrics_synced=excluded.lyrics_synced,
      lyrics_source=excluded.lyrics_source,
      sample_rate=excluded.sample_rate, bit_depth=excluded.bit_depth,
      channels=excluded.channels,
      rg_track_gain=excluded.rg_track_gain, rg_track_peak=excluded.rg_track_peak,
      rg_album_gain=excluded.rg_album_gain, rg_album_peak=excluded.rg_album_peak`,
  ).run(
    songId,
    abs,
    Math.floor(st.mtimeMs),
    st.size,
    title,
    albumId,
    albumName,
    trackArtistId,
    trackArtistDisplay,
    track,
    disc,
    year,
    genre,
    duration,
    bitRate,
    contentTypeFor(ext),
    ext.replace('.', ''),
    coverArtId,
    now,
    lyrics,
    lyricsSynced,
    lyricsSource,
    sampleRate,
    bitDepth,
    channels,
    rgTrackGain,
    rgTrackPeak,
    rgAlbumGain,
    rgAlbumPeak,
  )
}

function finiteOrNull(n: number | undefined): number | null {
  return typeof n === 'number' && Number.isFinite(n) ? n : null
}

function positiveOrNull(n: number | undefined): number | null {
  return typeof n === 'number' && Number.isFinite(n) && n > 0 ? n : null
}

function rebuildAggregates() {
  const d = getLibraryDb()
  d.exec(`
    UPDATE albums SET
      song_count = (SELECT COUNT(*) FROM songs s WHERE s.album_id = albums.id),
      duration = (SELECT COALESCE(SUM(duration),0) FROM songs s WHERE s.album_id = albums.id),
      cover_art_id = COALESCE(
        albums.cover_art_id,
        (SELECT cover_art_id FROM songs s WHERE s.album_id = albums.id AND cover_art_id IS NOT NULL LIMIT 1)
      );

    UPDATE artists SET
      album_count = (SELECT COUNT(*) FROM albums a WHERE a.artist_id = artists.id),
      cover_art_id = COALESCE(
        artists.cover_art_id,
        (SELECT cover_art_id FROM albums a WHERE a.artist_id = artists.id AND cover_art_id IS NOT NULL LIMIT 1)
      );

    DELETE FROM albums WHERE song_count = 0;
    DELETE FROM artists WHERE album_count = 0;
  `)
}

export function isPathUnderMusicRoots(filePath: string): boolean {
  const abs = resolve(filePath)
  return MUSIC_PATHS.some((root) => {
    if (!existsSync(root)) return false
    const r = resolve(root)
    return abs === r || abs.startsWith(r + sep)
  })
}

export function recordPlay(songId: string) {
  const d = getLibraryDb()
  const now = new Date().toISOString()
  d.prepare(
    `UPDATE songs SET play_count = play_count + 1, last_played = ? WHERE id = ?`,
  ).run(now, songId)
  const song = d.prepare('SELECT album_id FROM songs WHERE id = ?').get(songId) as
    | { album_id: string | null }
    | undefined
  if (song?.album_id) {
    d.prepare(
      `UPDATE albums SET play_count = play_count + 1, last_played = ? WHERE id = ?`,
    ).run(now, song.album_id)
  }
}
