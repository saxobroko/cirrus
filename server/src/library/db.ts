/**
 * Local music library index (SQLite via node:sqlite).
 * Shared library; stars/playlists are per Cirrus user.
 */
import { DatabaseSync } from 'node:sqlite'
import { existsSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { DATA_DIR, ensureDataDir } from '../db.js'
import { splitArtistCreditNames } from './artist-credits.js'

export const MUSIC_PATHS = (process.env.CIRRUS_MUSIC_PATH || '/music')
  .split(/[:;]/)
  .map((p) => p.trim())
  .filter(Boolean)

export const COVERS_DIR = join(DATA_DIR, 'covers')

let db: DatabaseSync | null = null

export function libraryEnabled(): boolean {
  return MUSIC_PATHS.some((p) => {
    try {
      return existsSync(p)
    } catch {
      return false
    }
  })
}

export function getLibraryDb(): DatabaseSync {
  if (db) return db
  ensureDataDir()
  mkdirSync(COVERS_DIR, { recursive: true })
  const path = join(DATA_DIR, 'library.db')
  db = new DatabaseSync(path)
  db.exec('PRAGMA journal_mode = WAL;')
  db.exec('PRAGMA foreign_keys = ON;')
  migrate(db)
  return db
}

function migrate(d: DatabaseSync) {
  d.exec(`
    CREATE TABLE IF NOT EXISTS meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS artists (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      sort_name TEXT NOT NULL,
      album_count INTEGER NOT NULL DEFAULT 0,
      cover_art_id TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_artists_sort ON artists(sort_name);

    CREATE TABLE IF NOT EXISTS albums (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      sort_name TEXT NOT NULL,
      artist_id TEXT,
      artist_name TEXT,
      year INTEGER,
      genre TEXT,
      song_count INTEGER NOT NULL DEFAULT 0,
      duration INTEGER NOT NULL DEFAULT 0,
      created TEXT,
      cover_art_id TEXT,
      play_count INTEGER NOT NULL DEFAULT 0,
      last_played TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_albums_artist ON albums(artist_id);
    CREATE INDEX IF NOT EXISTS idx_albums_sort ON albums(sort_name);
    CREATE INDEX IF NOT EXISTS idx_albums_created ON albums(created);
    CREATE INDEX IF NOT EXISTS idx_albums_play ON albums(play_count);

    CREATE TABLE IF NOT EXISTS songs (
      id TEXT PRIMARY KEY,
      path TEXT NOT NULL UNIQUE,
      mtime INTEGER NOT NULL,
      size INTEGER NOT NULL,
      title TEXT NOT NULL,
      album_id TEXT,
      album_name TEXT,
      artist_id TEXT,
      artist_name TEXT,
      track INTEGER,
      disc INTEGER,
      year INTEGER,
      genre TEXT,
      duration INTEGER NOT NULL DEFAULT 0,
      bit_rate INTEGER,
      content_type TEXT,
      suffix TEXT,
      cover_art_id TEXT,
      play_count INTEGER NOT NULL DEFAULT 0,
      created TEXT,
      last_played TEXT,
      lyrics TEXT,
      lyrics_synced INTEGER NOT NULL DEFAULT 0,
      lyrics_source TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_songs_album ON songs(album_id);
    CREATE INDEX IF NOT EXISTS idx_songs_artist ON songs(artist_id);
    CREATE INDEX IF NOT EXISTS idx_songs_title ON songs(title);

    CREATE TABLE IF NOT EXISTS stars (
      user_id TEXT NOT NULL,
      entity_type TEXT NOT NULL,
      entity_id TEXT NOT NULL,
      created TEXT NOT NULL,
      PRIMARY KEY (user_id, entity_type, entity_id)
    );

    CREATE TABLE IF NOT EXISTS playlists (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      name TEXT NOT NULL,
      comment TEXT,
      created TEXT NOT NULL,
      changed TEXT NOT NULL,
      cover_art_id TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_playlists_user ON playlists(user_id);

    CREATE TABLE IF NOT EXISTS playlist_songs (
      playlist_id TEXT NOT NULL,
      song_id TEXT NOT NULL,
      position INTEGER NOT NULL,
      PRIMARY KEY (playlist_id, position)
    );
    CREATE INDEX IF NOT EXISTS idx_ps_song ON playlist_songs(song_id);
  `)

  // Additive columns for existing installs (CREATE TABLE IF NOT EXISTS won't alter)
  ensureColumn(d, 'songs', 'lyrics', 'TEXT')
  ensureColumn(d, 'songs', 'lyrics_synced', 'INTEGER NOT NULL DEFAULT 0')
  ensureColumn(d, 'songs', 'lyrics_source', 'TEXT')
  ensureColumn(d, 'songs', 'sample_rate', 'INTEGER')
  ensureColumn(d, 'songs', 'bit_depth', 'INTEGER')
  ensureColumn(d, 'songs', 'channels', 'INTEGER')
  ensureColumn(d, 'songs', 'rg_track_gain', 'REAL')
  ensureColumn(d, 'songs', 'rg_track_peak', 'REAL')
  ensureColumn(d, 'songs', 'rg_album_gain', 'REAL')
  ensureColumn(d, 'songs', 'rg_album_peak', 'REAL')
}

function ensureColumn(
  d: DatabaseSync,
  table: string,
  column: string,
  definition: string,
) {
  const cols = d.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]
  if (cols.some((c) => c.name === column)) return
  d.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`)
}

export function metaGet(key: string): string | null {
  const row = getLibraryDb()
    .prepare('SELECT value FROM meta WHERE key = ?')
    .get(key) as { value: string } | undefined
  return row?.value ?? null
}

export function metaSet(key: string, value: string) {
  getLibraryDb()
    .prepare(
      `INSERT INTO meta(key, value) VALUES(?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    )
    .run(key, value)
}

export function idFrom(...parts: string[]): string {
  return createHash('sha1').update(parts.join('\0')).digest('hex').slice(0, 16)
}

export function newId(): string {
  return randomUUID().replace(/-/g, '').slice(0, 16)
}

export function libraryStats() {
  const d = getLibraryDb()
  const songs = (d.prepare('SELECT COUNT(*) AS c FROM songs').get() as { c: number }).c
  const albums = (d.prepare('SELECT COUNT(*) AS c FROM albums').get() as { c: number }).c
  const artists = (d.prepare('SELECT COUNT(*) AS c FROM artists').get() as { c: number }).c
  const playlists = (d.prepare('SELECT COUNT(*) AS c FROM playlists').get() as { c: number })
    .c
  return {
    songs,
    albums,
    artists,
    playlists,
    lastScanAt: metaGet('last_scan_at'),
    lastScanStatus: metaGet('last_scan_status') || 'idle',
    lastScanError: metaGet('last_scan_error'),
    musicPaths: MUSIC_PATHS,
    enabled: libraryEnabled(),
    ready: songs > 0,
  }
}

export type SongRow = {
  id: string
  path: string
  mtime: number
  size: number
  title: string
  album_id: string | null
  album_name: string | null
  artist_id: string | null
  artist_name: string | null
  track: number | null
  disc: number | null
  year: number | null
  genre: string | null
  duration: number
  bit_rate: number | null
  content_type: string | null
  suffix: string | null
  cover_art_id: string | null
  play_count: number
  created: string | null
  last_played: string | null
  /** Plain or LRC lyrics text */
  lyrics: string | null
  lyrics_synced: number
  /** 'embedded' | 'sidecar' | 'lrclib' | null */
  lyrics_source: string | null
  sample_rate: number | null
  bit_depth: number | null
  channels: number | null
  /** ReplayGain dB */
  rg_track_gain: number | null
  /** ReplayGain linear peak */
  rg_track_peak: number | null
  rg_album_gain: number | null
  rg_album_peak: number | null
}

export type AlbumRow = {
  id: string
  name: string
  sort_name: string
  artist_id: string | null
  artist_name: string | null
  year: number | null
  genre: string | null
  song_count: number
  duration: number
  created: string | null
  cover_art_id: string | null
  play_count: number
  last_played: string | null
}

export type ArtistRow = {
  id: string
  name: string
  sort_name: string
  album_count: number
  cover_art_id: string | null
}

export function getSongById(id: string): SongRow | null {
  return (
    (getLibraryDb().prepare('SELECT * FROM songs WHERE id = ?').get(id) as SongRow | undefined) ??
    null
  )
}

export function getAlbumById(id: string): AlbumRow | null {
  return (
    (getLibraryDb().prepare('SELECT * FROM albums WHERE id = ?').get(id) as
      | AlbumRow
      | undefined) ?? null
  )
}

export function getArtistById(id: string): ArtistRow | null {
  return (
    (getLibraryDb()
      .prepare('SELECT * FROM artists WHERE id = ?')
      .get(id) as ArtistRow | undefined) ?? null
  )
}

export function songsForAlbum(albumId: string): SongRow[] {
  return getLibraryDb()
    .prepare(
      `SELECT * FROM songs WHERE album_id = ?
       ORDER BY COALESCE(disc, 1), COALESCE(track, 9999), title`,
    )
    .all(albumId) as SongRow[]
}

export function albumsForArtist(artistId: string): AlbumRow[] {
  const d = getLibraryDb()
  const owned = d
    .prepare(
      `SELECT * FROM albums WHERE artist_id = ?
       ORDER BY COALESCE(year, 9999), sort_name`,
    )
    .all(artistId) as AlbumRow[]

  const artist = getArtistById(artistId)
  if (!artist?.name?.trim()) return owned

  // Also surface albums where this artist is only on the track credit
  // (e.g. Halsey on "G‐Eazy & Halsey" while albumartist stays G‐Eazy).
  const escapeLike = (s: string) => s.replace(/[\\%_]/g, (c) => `\\${c}`)
  const candidates = d
    .prepare(
      `SELECT DISTINCT a.*
       FROM albums a
       JOIN songs s ON s.album_id = a.id
       WHERE (a.artist_id IS NULL OR a.artist_id != ?)
         AND (
           s.artist_id = ?
           OR s.artist_name LIKE ? ESCAPE '\\'
         )`,
    )
    .all(artistId, artistId, `%${escapeLike(artist.name)}%`) as AlbumRow[]

  if (!candidates.length) return owned

  const nameKey = artist.name.trim().toLowerCase()
  const featured: AlbumRow[] = []
  for (const album of candidates) {
    const songs = songsForAlbum(album.id)
    const creditsThisArtist = songs.some((s) => {
      if (s.artist_id === artistId) return true
      return splitArtistCreditNames(s.artist_name).some(
        (n) => n.trim().toLowerCase() === nameKey,
      )
    })
    if (creditsThisArtist) featured.push(album)
  }

  if (!featured.length) return owned

  const byId = new Map<string, AlbumRow>()
  for (const a of [...owned, ...featured]) byId.set(a.id, a)
  return [...byId.values()].sort((a, b) => {
    const ya = a.year ?? 9999
    const yb = b.year ?? 9999
    if (ya !== yb) return ya - yb
    return a.sort_name.localeCompare(b.sort_name)
  })
}
