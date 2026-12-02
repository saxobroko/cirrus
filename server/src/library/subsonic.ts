/**
 * OpenSubsonic-compatible API for the local Cirrus library.
 * Mounted at /rest/* — power the existing SPA without Navidrome.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { spawn, spawnSync } from 'node:child_process'
import { createReadStream, existsSync, promises as fs, statSync } from 'node:fs'
import { join } from 'node:path'
import bcrypt from 'bcryptjs'
import {
  findUserById,
  findUserByUsername,
  type UserRecord,
} from '../db.js'
import {
  albumsForArtist,
  COVERS_DIR,
  getAlbumById,
  getArtistById,
  getLibraryDb,
  getSongById,
  newId,
  songsForAlbum,
  type AlbumRow,
  type ArtistRow,
  type SongRow,
} from './db.js'
import { isPathUnderMusicRoots, recordPlay } from './scanner.js'
import {
  fetchLrclibLyrics,
  parseStoredToStructuredList,
  readSidecarLyrics,
  toPlainLyrics,
  type StoredLyrics,
} from './lyrics.js'
import { cleanLyricsText } from './lyrics-junk.js'
import { insertListens, setPlayingNow } from '../listens.js'
import { bucketCoverSize, loadCoverBytes } from './cover-art.js'
import { splitArtistCreditNames } from './artist-credits.js'
import { idFrom } from './db.js'
import {
  fieldFuzzyHasToken,
  fuzzyScore,
  fuzzyWords,
  isExactOnlyToken,
  tokenFuzzyOk,
} from './fuzzy-match.js'
import { expandSearchToken, scanFuzzyRows, suggestCorrections } from './word-index.js'

function saveSongLyrics(songId: string, stored: StoredLyrics) {
  getLibraryDb()
    .prepare(
      `UPDATE songs SET lyrics = ?, lyrics_synced = ?, lyrics_source = ? WHERE id = ?`,
    )
    .run(stored.text, stored.synced ? 1 : 0, stored.source, songId)
}

let ffmpegOk: boolean | null = null
function ffmpegAvailable(): boolean {
  if (ffmpegOk == null) {
    try {
      ffmpegOk = spawnSync('ffmpeg', ['-version'], { timeout: 5000 }).status === 0
    } catch {
      ffmpegOk = false
    }
  }
  return ffmpegOk
}

/** MP3 already under the bitrate cap can pass through without re-encode. */
function canPassthroughMp3(song: SongRow, maxBitRate: number): boolean {
  const suffix = (song.suffix || '').toLowerCase()
  const ctype = (song.content_type || '').toLowerCase()
  const isMp3 = suffix === 'mp3' || ctype.includes('mpeg') || ctype.includes('mp3')
  if (!isMp3) return false
  if (!maxBitRate || maxBitRate <= 0) return true
  const br = song.bit_rate || 0
  return br > 0 && br <= maxBitRate + 32
}

function transcodeToMp3(
  req: FastifyRequest,
  reply: FastifyReply,
  path: string,
  maxBitRate: number,
  timeOffset: number,
  songId: string,
) {
  const bitrate = Math.max(64, Math.min(320, maxBitRate > 0 ? maxBitRate : 320))
  const args = [
    '-nostdin',
    '-hide_banner',
    '-loglevel',
    'error',
    ...(timeOffset > 0 ? ['-ss', String(timeOffset)] : []),
    '-i',
    path,
    '-vn',
    '-map_metadata',
    '-1',
    '-codec:a',
    'libmp3lame',
    '-b:a',
    `${bitrate}k`,
    '-f',
    'mp3',
    'pipe:1',
  ]
  const proc = spawn('ffmpeg', args, { stdio: ['ignore', 'pipe', 'pipe'] })
  let stderr = ''
  proc.stderr?.on('data', (c: Buffer) => {
    if (stderr.length < 2000) stderr += c.toString()
  })
  const kill = () => {
    try {
      proc.kill('SIGKILL')
    } catch {
      /* already dead */
    }
  }
  req.raw.on('close', kill)
  reply.raw.on('close', kill)
  proc.on('error', (err) => {
    console.warn('[cirrus-library] ffmpeg spawn failed', err)
    kill()
  })
  proc.on('close', (code) => {
    if (code && code !== 0) {
      console.warn('[cirrus-library] ffmpeg exit', code, path, stderr.trim().slice(-200))
    }
  })
  reply.header('Content-Type', 'audio/mpeg')
  reply.header('Content-Disposition', `inline; filename="${songId}.mp3"`)
  reply.header('Cache-Control', 'private, no-store')
  reply.header('Accept-Ranges', 'none')
  reply.header('X-Accel-Buffering', 'no')
  // No Content-Length — live encode; clients use song duration for the seek bar.
  return reply.send(proc.stdout)
}

async function resolveSongLyrics(song: SongRow): Promise<StoredLyrics | null> {
  const hints = { title: song.title, artist: song.artist_name }
  let stored: StoredLyrics | null = null
  if (song.lyrics?.trim()) {
    const cleaned = cleanLyricsText(song.lyrics, hints)
    if (cleaned) {
      stored = {
        text: cleaned,
        synced: Boolean(song.lyrics_synced),
        source: (song.lyrics_source as StoredLyrics['source']) || 'embedded',
      }
      if (cleaned !== song.lyrics.trim()) saveSongLyrics(song.id, stored)
    } else {
      getLibraryDb()
        .prepare(
          `UPDATE songs SET lyrics = NULL, lyrics_synced = 0, lyrics_source = NULL WHERE id = ?`,
        )
        .run(song.id)
    }
  }
  if (stored?.synced) return stored

  // A .lrc can appear after the audio was indexed (lrcsmith), without an mtime bump.
  const sidecar = song.path ? await readSidecarLyrics(song.path, hints) : null
  if (sidecar && (sidecar.synced || !stored)) {
    saveSongLyrics(song.id, sidecar)
    return sidecar
  }
  if (stored) return stored

  const fetched = await fetchLrclibLyrics(
    song.title || '',
    song.artist_name || '',
    song.album_name || '',
    song.duration || 0,
  )
  if (fetched) saveSongLyrics(song.id, fetched)
  return fetched
}

type AuthResult = UserRecord | null

/** Lowercase, treat & as "and", collapse whitespace — so "Him and I" hits "Him & I". */
const normSearch = (s: string | null | undefined) =>
  (s || '')
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/\s+/g, ' ')
    .trim()

function likePattern(t: string) {
  return `%${t.replace(/[\\%_]/g, (c) => `\\${c}`)}%`
}

function searchWhere(
  columns: string[],
  tokenGroups: string[][],
): { where: string; args: string[] } {
  const colNorm = (c: string) => `replace(lower(${c}), '&', ' and ')`
  const colSpaceless = (c: string) =>
    `replace(replace(lower(${c}), '&', 'and'), ' ', '')`
  const where = tokenGroups
    .map((syns) => {
      const synClause = syns
        .map(
          () =>
            `(${columns
              .map(
                (c) =>
                  `${colNorm(c)} LIKE ? ESCAPE '\\' OR ${colSpaceless(c)} LIKE ? ESCAPE '\\'`,
              )
              .join(' OR ')})`,
        )
        .join(' OR ')
      return `(${synClause})`
    })
    .join(' AND ')
  const args = tokenGroups.flatMap((syns) =>
    syns.flatMap((t) =>
      columns.flatMap(() => [likePattern(t), likePattern(t.replace(/\s+/g, ''))]),
    ),
  )
  return { where, args }
}

/** How close content tokens are to words in the title (lower = better). */
function rowTypoScore(
  fieldVals: (string | null)[],
  tokens: string[],
): number {
  const content = tokens.filter((t) => !isExactOnlyToken(t))
  if (!content.length) return 0
  let total = 0
  for (const t of content) {
    let best = 40
    for (const f of fieldVals) {
      for (const w of fuzzyWords(f)) {
        if (w === t) {
          best = 0
          break
        }
        if (!tokenFuzzyOk(t, w)) continue
        best = Math.min(best, fuzzyScore(t, w))
      }
      if (best === 0) break
    }
    total += best
  }
  return total
}

function rankSearchRow<T>(
  row: T,
  q: string,
  tokens: string[],
  fields: (row: T) => (string | null)[],
): number {
  const fieldVals = fields(row)
  const [main, ...rest] = fieldVals.map(normSearch)
  if (main === q) return 0
  if (rest.some((r) => r && (`${r} ${main}` === q || `${main} ${r}` === q))) return 1
  // Dual titles ("Angel Numbers / Ten Toes") — segment equals the query.
  const segments = main.split(/\s*\/\s*/).map((s) => s.trim()).filter(Boolean)
  if (segments.some((s) => s === q)) return 2
  // Title starts with the query as a whole phrase; extra words rank worse
  // so "Ten Toes" / "Ten Toes (Remix)" beat "Ten Toes Down".
  if (main.startsWith(q)) {
    const restTitle = main.slice(q.length).trim()
    if (!restTitle || restTitle.startsWith('(') || restTitle.startsWith('[')) return 2
    return 3
  }
  // Whole-word / prefix / typo via fieldFuzzyHasToken (not mid-word LIKE noise).
  if (tokens.every((t) => fieldFuzzyHasToken(main, t))) return 4
  if (tokens.every((t) => fieldVals.some((f) => fieldFuzzyHasToken(f, t)))) {
    // Prefer title holding at least one content token.
    const content = tokens.filter((t) => t.length > 2)
    if (content.some((t) => fieldFuzzyHasToken(main, t))) return 5
    return 8
  }
  return 9
}

function runTokenSearch<T>(
  table: 'artists' | 'albums' | 'songs',
  columns: string[],
  query: string,
  tokens: string[],
  tokenGroups: string[][],
  count: number,
  fields: (row: T) => (string | null)[],
): T[] {
  const { where, args } = searchWhere(columns, tokenGroups)
  const q = normSearch(query)
  const primary = columns[0]
  const rows = getLibraryDb()
    .prepare(
      `SELECT * FROM ${table} WHERE ${where}
       ORDER BY (${primary} = ? COLLATE NOCASE) DESC, (${primary} LIKE ? ESCAPE '\\') DESC
       LIMIT ?`,
    )
    .all(
      ...args,
      query.trim(),
      `${query.trim().replace(/[\\%_]/g, (c) => `\\${c}`)}%`,
      Math.max(count * 10, 200),
    ) as T[]
  return rows
    .map((row) => {
      const fieldVals = fields(row)
      return {
        row,
        r: rankSearchRow(row, q, tokens, fields),
        typo: rowTypoScore(fieldVals, tokens),
        len: normSearch(fieldVals[0]).length,
      }
    })
    .sort((a, b) => a.r - b.r || a.typo - b.typo || a.len - b.len)
    .slice(0, count)
    .map((x) => x.row)
}

function mergeRanked<T extends { id: string }>(
  parts: T[][],
  q: string,
  tokens: string[],
  fields: (row: T) => (string | null)[],
  count: number,
): T[] {
  const byId = new Map<string, T>()
  for (const part of parts) {
    for (const row of part) {
      if (!byId.has(row.id)) byId.set(row.id, row)
    }
  }
  return [...byId.values()]
    .map((row) => {
      const fieldVals = fields(row)
      return {
        row,
        r: rankSearchRow(row, q, tokens, fields),
        typo: rowTypoScore(fieldVals, tokens),
        len: normSearch(fieldVals[0]).length,
      }
    })
    .sort((a, b) => a.r - b.r || a.typo - b.typo || a.len - b.len)
    .slice(0, count)
    .map((x) => x.row)
}

/**
 * Every word must appear in some column (so "arizona annie" spans artist + title);
 * exact and prefix matches on the first column rank first.
 * Weak exact hits → mild SQL synonyms, then in-memory keyboard-fuzzy scan.
 */
function searchRows<T extends { id: string }>(
  table: 'artists' | 'albums' | 'songs',
  columns: string[],
  query: string,
  count: number,
  fields: (row: T) => (string | null)[],
): T[] {
  const tokens = normSearch(query).split(' ').filter(Boolean).slice(0, 12)
  if (!tokens.length) return []

  const q = normSearch(query)
  const exactGroups = tokens.map((t) => [t])
  const exact = runTokenSearch(table, columns, query, tokens, exactGroups, count, fields)
  // Ranks 0–4: exact / segment / starts-with / all tokens in title.
  const strong = exact.some((row) => rankSearchRow(row, q, tokens, fields) <= 4)
  if (strong) return exact

  // Phrase rewrite ("tin toes" → "ten toes") as exact before synonym flood.
  // Rank against the rewritten query so "… / Ten Toes" beats "Ten Toes Down".
  const rewritten = suggestCorrections(query, 1)[0]
  let corrected: T[] = []
  if (rewritten && normSearch(rewritten) !== q) {
    const cq = normSearch(rewritten)
    const cTokens = cq.split(' ').filter(Boolean).slice(0, 12)
    if (cTokens.length) {
      corrected = runTokenSearch(
        table,
        columns,
        rewritten,
        cTokens,
        cTokens.map((t) => [t]),
        count,
        fields,
      )
      if (corrected.some((row) => rankSearchRow(row, cq, cTokens, fields) <= 4)) {
        return mergeRanked([corrected, exact], cq, cTokens, fields, count)
      }
    }
  }

  const fuzzyGroups = tokens.map((t) => expandSearchToken(t))
  const mild = fuzzyGroups.some((g) => g.length > 1)
    ? runTokenSearch(table, columns, query, tokens, fuzzyGroups, count, fields)
    : []
  const mildMerged = mergeRanked([corrected, exact, mild], q, tokens, fields, count)
  // Only skip the full scan when a title-level match already exists.
  if (mildMerged.some((row) => rankSearchRow(row, q, tokens, fields) <= 4)) {
    return mildMerged
  }

  // Deep typos ("gina and i" → "Him & I"): scan cached rows with typoDistance.
  const scanned = scanFuzzyRows(table, tokens, fields, count)
  return mergeRanked([mildMerged, scanned], q, tokens, fields, count)
}

function ok(extra: Record<string, unknown> = {}) {
  return {
    'subsonic-response': {
      status: 'ok',
      version: '1.16.1',
      type: 'cirrus',
      serverVersion: '1.0.0',
      openSubsonic: true,
      ...extra,
    },
  }
}

function fail(code: number, message: string) {
  return {
    'subsonic-response': {
      status: 'failed',
      version: '1.16.1',
      type: 'cirrus',
      error: { code, message },
    },
  }
}

function q(req: FastifyRequest): Record<string, string> {
  const out: Record<string, string> = {}
  const raw = req.query as Record<string, string | string[] | undefined>
  for (const [k, v] of Object.entries(raw || {})) {
    if (Array.isArray(v)) out[k] = String(v[0] ?? '')
    else if (v != null) out[k] = String(v)
  }
  return out
}

function tokenFromReq(req: FastifyRequest): string | null {
  const header = req.headers.authorization
  if (header?.startsWith('Bearer ')) return header.slice(7)
  const cookie = req.headers.cookie || ''
  const m = /(?:^|;\s*)cirrus_token=([^;]+)/.exec(cookie)
  if (m?.[1]) return decodeURIComponent(m[1])
  const query = q(req)
  if (query.access_token) return query.access_token
  return null
}

async function authSubsonic(
  req: FastifyRequest,
  jwtVerify: (token: string) => { sub: string } | null,
): Promise<AuthResult> {
  // Prefer Cirrus session
  const token = tokenFromReq(req)
  if (token) {
    const payload = jwtVerify(token)
    if (payload?.sub) {
      const u = findUserById(payload.sub)
      if (u) return u
    }
  }

  const params = q(req)
  const username = (params.u || '').trim()
  if (!username) return null
  const user = findUserByUsername(username)
  if (!user) return null

  // Legacy plaintext p= or enc:hex
  if (params.p) {
    let password = params.p
    if (password.startsWith('enc:')) {
      try {
        password = Buffer.from(password.slice(4), 'hex').toString('utf8')
      } catch {
        return null
      }
    }
    if (await bcrypt.compare(password, user.passwordHash)) return user
    return null
  }

  // Token auth: t = md5(password + salt), s = salt
  // We only store bcrypt hashes — cannot verify Subsonic token without plaintext.
  // Document: use Bearer / cookie for SPA; for classic clients use p= password.
  if (params.t && params.s) {
    // Unsupported without reversible password store
    return null
  }

  return null
}

function artistRefsFromCredit(
  display: string | null | undefined,
  primaryId?: string | null,
): { id?: string; name: string }[] {
  const names = splitArtistCreditNames(display)
  if (!names.length && display?.trim()) names.push(display.trim())
  if (!names.length) return []
  const db = getLibraryDb()
  const byId = db.prepare('SELECT id FROM artists WHERE id = ?')
  const byName = db.prepare(
    'SELECT id FROM artists WHERE name = ? COLLATE NOCASE LIMIT 1',
  )
  return names.map((name, i) => {
    const hashed = idFrom('artist', name.toLowerCase())
    const existing =
      (byId.get(hashed) as { id: string } | undefined)?.id ||
      (byName.get(name) as { id: string } | undefined)?.id ||
      (i === 0 && primaryId
        ? (byId.get(primaryId) as { id: string } | undefined)?.id
        : undefined)
    return existing ? { id: existing, name } : { name }
  })
}

function songXml(s: SongRow, starred?: string | null) {
  const displayArtist = s.artist_name || undefined
  const artists = artistRefsFromCredit(s.artist_name, s.artist_id)
  return {
    id: s.id,
    parent: s.album_id || undefined,
    title: s.title,
    album: s.album_name || undefined,
    albumId: s.album_id || undefined,
    artist: s.artist_name || undefined,
    artistId: s.artist_id || undefined,
    displayArtist,
    artists: artists.length ? artists : undefined,
    track: s.track ?? undefined,
    year: s.year ?? undefined,
    genre: s.genre ?? undefined,
    size: s.size,
    contentType: s.content_type || undefined,
    suffix: s.suffix || undefined,
    duration: s.duration || undefined,
    bitRate: s.bit_rate ?? undefined,
    samplingRate: s.sample_rate ?? undefined,
    bitDepth: s.bit_depth ?? undefined,
    channelCount: s.channels ?? undefined,
    replayGain: replayGainXml(s),
    path: s.path,
    coverArt: s.cover_art_id || s.album_id || s.id,
    playCount: s.play_count,
    discNumber: s.disc ?? undefined,
    created: s.created || undefined,
    type: 'music',
    isDir: false,
    starred: starred || undefined,
  }
}

function replayGainXml(s: SongRow) {
  if (
    s.rg_track_gain == null &&
    s.rg_album_gain == null &&
    s.rg_track_peak == null &&
    s.rg_album_peak == null
  ) {
    return undefined
  }
  return {
    trackGain: s.rg_track_gain ?? undefined,
    albumGain: s.rg_album_gain ?? undefined,
    trackPeak: s.rg_track_peak ?? undefined,
    albumPeak: s.rg_album_peak ?? undefined,
  }
}

function albumXml(a: AlbumRow, starred?: string | null, songs?: SongRow[]) {
  const displayArtist = a.artist_name || undefined
  const artists = artistRefsFromCredit(a.artist_name, a.artist_id)
  const base = {
    id: a.id,
    name: a.name,
    artist: a.artist_name || undefined,
    artistId: a.artist_id || undefined,
    displayArtist,
    artists: artists.length ? artists : undefined,
    coverArt: a.cover_art_id || a.id,
    songCount: a.song_count,
    duration: a.duration,
    year: a.year ?? undefined,
    genre: a.genre || undefined,
    created: a.created || undefined,
    playCount: a.play_count,
    starred: starred || undefined,
  }
  if (songs) {
    return { ...base, song: songs.map((s) => songXml(s)) }
  }
  return base
}

function artistXml(a: ArtistRow, albums?: AlbumRow[]) {
  const base = {
    id: a.id,
    name: a.name,
    albumCount: a.album_count,
    coverArt: a.cover_art_id || a.id,
  }
  if (albums) {
    return { ...base, album: albums.map((al) => albumXml(al)) }
  }
  return base
}

function starredAt(
  userId: string,
  entityType: string,
  entityId: string,
): string | null {
  const row = getLibraryDb()
    .prepare(
      `SELECT created FROM stars WHERE user_id = ? AND entity_type = ? AND entity_id = ?`,
    )
    .get(userId, entityType, entityId) as { created: string } | undefined
  return row?.created ?? null
}

export function registerSubsonicRoutes(
  app: FastifyInstance,
  opts: {
    jwtSecret: string
    jwtVerify: (token: string) => { sub: string } | null
  },
) {
  const handle = async (req: FastifyRequest, reply: FastifyReply) => {
    const params = q(req)
    const url = (req.url || '').split('?')[0]
    const action = (url.split('/').pop() || '').split('?')[0]

    const user = await authSubsonic(req, opts.jwtVerify)

    if (!user && action !== 'ping.view') {
      // ping is public-ish; others need auth
      if (action !== 'getLicense.view') {
        return reply.code(401).send(fail(40, 'Wrong username or password'))
      }
    }

    try {
      switch (action) {
        case 'ping.view':
          return reply.send(ok())

        case 'getLicense.view':
          return reply.send(ok({ license: { valid: true } }))

        case 'getArtists.view': {
          const artists = getLibraryDb()
            .prepare('SELECT * FROM artists ORDER BY sort_name')
            .all() as ArtistRow[]
          const indexMap = new Map<string, ArtistRow[]>()
          for (const a of artists) {
            const letter = (a.sort_name[0] || '#').toUpperCase()
            const key = letter >= 'A' && letter <= 'Z' ? letter : '#'
            if (!indexMap.has(key)) indexMap.set(key, [])
            indexMap.get(key)!.push(a)
          }
          const index = [...indexMap.entries()]
            .sort(([a], [b]) => a.localeCompare(b))
            .map(([name, list]) => ({
              name,
              artist: list.map((ar) => artistXml(ar)),
            }))
          return reply.send(ok({ artists: { index } }))
        }

        case 'getArtist.view': {
          const id = params.id
          const artist = getArtistById(id)
          if (!artist) return reply.send(fail(70, 'Artist not found'))
          const albums = albumsForArtist(id)
          return reply.send(ok({ artist: artistXml(artist, albums) }))
        }

        case 'getAlbum.view': {
          const id = params.id
          const album = getAlbumById(id)
          if (!album) return reply.send(fail(70, 'Album not found'))
          const songs = songsForAlbum(id)
          const starred = user ? starredAt(user.id, 'album', id) : null
          return reply.send(ok({ album: albumXml(album, starred, songs) }))
        }

        case 'getSong.view': {
          const song = getSongById(params.id)
          if (!song) return reply.send(fail(70, 'Song not found'))
          const starred = user ? starredAt(user.id, 'song', song.id) : null
          return reply.send(ok({ song: songXml(song, starred) }))
        }

        case 'getAlbumList2.view': {
          const type = params.type || 'newest'
          const size = Math.min(Number(params.size) || 50, 500)
          const offset = Number(params.offset) || 0
          const genre = params.genre || ''
          let rows: AlbumRow[] = []
          const d = getLibraryDb()

          if (type === 'newest') {
            rows = d
              .prepare(
                `SELECT * FROM albums ORDER BY created DESC LIMIT ? OFFSET ?`,
              )
              .all(size, offset) as AlbumRow[]
          } else if (type === 'frequent') {
            rows = d
              .prepare(
                `SELECT * FROM albums ORDER BY play_count DESC, name LIMIT ? OFFSET ?`,
              )
              .all(size, offset) as AlbumRow[]
          } else if (type === 'recent') {
            rows = d
              .prepare(
                `SELECT * FROM albums WHERE last_played IS NOT NULL
                 ORDER BY last_played DESC LIMIT ? OFFSET ?`,
              )
              .all(size, offset) as AlbumRow[]
          } else if (type === 'random') {
            rows = d
              .prepare(`SELECT * FROM albums ORDER BY RANDOM() LIMIT ?`)
              .all(size) as AlbumRow[]
          } else if (type === 'alphabeticalByName') {
            rows = d
              .prepare(
                `SELECT * FROM albums ORDER BY sort_name LIMIT ? OFFSET ?`,
              )
              .all(size, offset) as AlbumRow[]
          } else if (type === 'alphabeticalByArtist') {
            rows = d
              .prepare(
                `SELECT * FROM albums ORDER BY artist_name, sort_name LIMIT ? OFFSET ?`,
              )
              .all(size, offset) as AlbumRow[]
          } else if (type === 'starred' && user) {
            rows = d
              .prepare(
                `SELECT a.* FROM albums a
                 INNER JOIN stars s ON s.entity_id = a.id AND s.entity_type = 'album' AND s.user_id = ?
                 ORDER BY s.created DESC LIMIT ? OFFSET ?`,
              )
              .all(user.id, size, offset) as AlbumRow[]
          } else if (type === 'byGenre' && genre) {
            rows = d
              .prepare(
                `SELECT * FROM albums WHERE genre = ? COLLATE NOCASE
                 ORDER BY sort_name LIMIT ? OFFSET ?`,
              )
              .all(genre, size, offset) as AlbumRow[]
          } else if (type === 'highest') {
            rows = d
              .prepare(
                `SELECT * FROM albums ORDER BY play_count DESC LIMIT ? OFFSET ?`,
              )
              .all(size, offset) as AlbumRow[]
          } else {
            rows = d
              .prepare(
                `SELECT * FROM albums ORDER BY sort_name LIMIT ? OFFSET ?`,
              )
              .all(size, offset) as AlbumRow[]
          }

          return reply.send({
            ...ok({
              albumList2: { album: rows.map((a) => albumXml(a)) },
            }),
          })
        }

        case 'search3.view': {
          const query = (params.query || '').trim()
          const count = Math.min(Number(params.songCount) || 20, 100)
          if (!query) {
            return reply.send(
              ok({ searchResult3: { artist: [], album: [], song: [] } }),
            )
          }
          const artists = searchRows<ArtistRow>('artists', ['name'], query, count, (a) => [
            a.name,
          ])
          const albums = searchRows<AlbumRow>('albums', ['name', 'artist_name'], query, count, (a) => [
            a.name,
            a.artist_name,
          ])
          const songs = searchRows<SongRow>(
            'songs',
            ['title', 'artist_name', 'album_name'],
            query,
            count,
            (s) => [s.title, s.artist_name, s.album_name],
          )
          return reply.send(
            ok({
              searchResult3: {
                artist: artists.map((a) => artistXml(a)),
                album: albums.map((a) => albumXml(a)),
                song: songs.map((s) => songXml(s)),
              },
            }),
          )
        }

        case 'getRandomSongs.view': {
          const size = Math.min(Number(params.size) || 50, 500)
          const songs = getLibraryDb()
            .prepare(`SELECT * FROM songs ORDER BY RANDOM() LIMIT ?`)
            .all(size) as SongRow[]
          return reply.send(ok({ randomSongs: { song: songs.map((s) => songXml(s)) } }))
        }

        case 'getGenres.view': {
          const rows = getLibraryDb()
            .prepare(
              `SELECT genre AS value,
                      COUNT(*) AS songCount,
                      COUNT(DISTINCT album_id) AS albumCount
               FROM songs WHERE genre IS NOT NULL AND genre != ''
               GROUP BY genre COLLATE NOCASE ORDER BY genre`,
            )
            .all() as { value: string; songCount: number; albumCount: number }[]
          return reply.send(ok({ genres: { genre: rows } }))
        }

        case 'getStarred2.view': {
          if (!user) return reply.send(fail(40, 'Unauthorized'))
          const d = getLibraryDb()
          const songIds = d
            .prepare(
              `SELECT entity_id FROM stars WHERE user_id = ? AND entity_type = 'song'`,
            )
            .all(user.id) as { entity_id: string }[]
          const albumIds = d
            .prepare(
              `SELECT entity_id FROM stars WHERE user_id = ? AND entity_type = 'album'`,
            )
            .all(user.id) as { entity_id: string }[]
          const artistIds = d
            .prepare(
              `SELECT entity_id FROM stars WHERE user_id = ? AND entity_type = 'artist'`,
            )
            .all(user.id) as { entity_id: string }[]
          const songs = songIds
            .map((r) => getSongById(r.entity_id))
            .filter(Boolean) as SongRow[]
          const albums = albumIds
            .map((r) => getAlbumById(r.entity_id))
            .filter(Boolean) as AlbumRow[]
          const artists = artistIds
            .map((r) => getArtistById(r.entity_id))
            .filter(Boolean) as ArtistRow[]
          return reply.send(
            ok({
              starred2: {
                song: songs.map((s) => songXml(s, starredAt(user.id, 'song', s.id))),
                album: albums.map((a) =>
                  albumXml(a, starredAt(user.id, 'album', a.id)),
                ),
                artist: artists.map((a) => artistXml(a)),
              },
            }),
          )
        }

        case 'star.view': {
          if (!user) return reply.send(fail(40, 'Unauthorized'))
          const id = params.id
          if (!id) return reply.send(fail(10, 'Missing id'))
          let entityType = 'song'
          if (getAlbumById(id)) entityType = 'album'
          else if (getArtistById(id)) entityType = 'artist'
          else if (!getSongById(id)) return reply.send(fail(70, 'Not found'))
          getLibraryDb()
            .prepare(
              `INSERT OR REPLACE INTO stars(user_id, entity_type, entity_id, created)
               VALUES(?,?,?,?)`,
            )
            .run(user.id, entityType, id, new Date().toISOString())
          return reply.send(ok())
        }

        case 'unstar.view': {
          if (!user) return reply.send(fail(40, 'Unauthorized'))
          const id = params.id
          getLibraryDb()
            .prepare(`DELETE FROM stars WHERE user_id = ? AND entity_id = ?`)
            .run(user.id, id)
          return reply.send(ok())
        }

        case 'scrobble.view': {
          if (!user) return reply.send(fail(40, 'Unauthorized'))
          const id = params.id
          const submission = params.submission !== 'false'
          if (id && submission) recordPlay(id)
          const song = id ? getSongById(id) : null
          if (song?.artist_name) {
            const time = Number(params.time) || Date.now()
            const listen = {
              listenedAt: Math.floor(time / 1000),
              trackName: song.title,
              artistName: song.artist_name,
              releaseName: song.album_name,
              durationMs: song.duration ? song.duration * 1000 : null,
              songId: song.id,
              client: params.c || null,
            }
            if (submission) insertListens(user.id, [listen], 'cirrus')
            else setPlayingNow(user.id, listen)
          }
          return reply.send(ok())
        }

        case 'getPlaylists.view': {
          if (!user) return reply.send(fail(40, 'Unauthorized'))
          const rows = getLibraryDb()
            .prepare(
              `SELECT * FROM playlists WHERE user_id = ? ORDER BY changed DESC`,
            )
            .all(user.id) as {
            id: string
            name: string
            comment: string | null
            created: string
            changed: string
            cover_art_id: string | null
          }[]
          const playlists = rows.map((p) => {
            const count = (
              getLibraryDb()
                .prepare(
                  `SELECT COUNT(*) AS c FROM playlist_songs WHERE playlist_id = ?`,
                )
                .get(p.id) as { c: number }
            ).c
            const dur = (
              getLibraryDb()
                .prepare(
                  `SELECT COALESCE(SUM(s.duration),0) AS d FROM playlist_songs ps
                   JOIN songs s ON s.id = ps.song_id WHERE ps.playlist_id = ?`,
                )
                .get(p.id) as { d: number }
            ).d
            return {
              id: p.id,
              name: p.name,
              comment: p.comment || undefined,
              owner: user.username,
              public: false,
              songCount: count,
              duration: dur,
              created: p.created,
              changed: p.changed,
              coverArt: p.cover_art_id || undefined,
            }
          })
          return reply.send(ok({ playlists: { playlist: playlists } }))
        }

        case 'getPlaylist.view': {
          if (!user) return reply.send(fail(40, 'Unauthorized'))
          const p = getLibraryDb()
            .prepare(`SELECT * FROM playlists WHERE id = ? AND user_id = ?`)
            .get(params.id, user.id) as
            | {
                id: string
                name: string
                comment: string | null
                created: string
                changed: string
                cover_art_id: string | null
              }
            | undefined
          if (!p) return reply.send(fail(70, 'Playlist not found'))
          const entries = getLibraryDb()
            .prepare(
              `SELECT s.* FROM playlist_songs ps
               JOIN songs s ON s.id = ps.song_id
               WHERE ps.playlist_id = ? ORDER BY ps.position`,
            )
            .all(p.id) as SongRow[]
          const duration = entries.reduce((a, s) => a + (s.duration || 0), 0)
          return reply.send(
            ok({
              playlist: {
                id: p.id,
                name: p.name,
                comment: p.comment || undefined,
                owner: user.username,
                public: false,
                songCount: entries.length,
                duration,
                created: p.created,
                changed: p.changed,
                coverArt: p.cover_art_id || entries[0]?.cover_art_id || undefined,
                entry: entries.map((s) => songXml(s)),
              },
            }),
          )
        }

        case 'createPlaylist.view': {
          if (!user) return reply.send(fail(40, 'Unauthorized'))
          const name = (params.name || 'Playlist').trim()
          const id = newId()
          const now = new Date().toISOString()
          getLibraryDb()
            .prepare(
              `INSERT INTO playlists(id, user_id, name, comment, created, changed)
               VALUES(?,?,?,?,?,?)`,
            )
            .run(id, user.id, name, '', now, now)
          // songId may be repeated — Fastify may only give one; also check raw URL
          const songIds: string[] = []
          const rawUrl = req.raw.url || ''
          const re = /[?&]songId=([^&]+)/g
          let m: RegExpExecArray | null
          while ((m = re.exec(rawUrl))) {
            songIds.push(decodeURIComponent(m[1]))
          }
          if (params.songId && !songIds.includes(params.songId)) {
            songIds.push(params.songId)
          }
          const ins = getLibraryDb().prepare(
            `INSERT INTO playlist_songs(playlist_id, song_id, position) VALUES(?,?,?)`,
          )
          songIds.forEach((sid, i) => ins.run(id, sid, i))
          const entries = songIds
            .map((sid) => getSongById(sid))
            .filter(Boolean) as SongRow[]
          return reply.send(
            ok({
              playlist: {
                id,
                name,
                owner: user.username,
                public: false,
                songCount: entries.length,
                duration: entries.reduce((a, s) => a + (s.duration || 0), 0),
                created: now,
                changed: now,
                entry: entries.map((s) => songXml(s)),
              },
            }),
          )
        }

        case 'updatePlaylist.view': {
          if (!user) return reply.send(fail(40, 'Unauthorized'))
          const playlistId = params.playlistId || params.id
          const p = getLibraryDb()
            .prepare(`SELECT * FROM playlists WHERE id = ? AND user_id = ?`)
            .get(playlistId, user.id)
          if (!p) return reply.send(fail(70, 'Playlist not found'))
          const now = new Date().toISOString()
          if (params.name) {
            getLibraryDb()
              .prepare(`UPDATE playlists SET name = ?, changed = ? WHERE id = ?`)
              .run(params.name, now, playlistId)
          }
          if (params.comment != null) {
            getLibraryDb()
              .prepare(
                `UPDATE playlists SET comment = ?, changed = ? WHERE id = ?`,
              )
              .run(params.comment, now, playlistId)
          }
          const rawUrl = req.raw.url || ''
          const addIds: string[] = []
          const reAdd = /[?&]songIdToAdd=([^&]+)/g
          let m: RegExpExecArray | null
          while ((m = reAdd.exec(rawUrl))) addIds.push(decodeURIComponent(m[1]))
          if (params.songIdToAdd) addIds.push(params.songIdToAdd)

          const maxPos = (
            getLibraryDb()
              .prepare(
                `SELECT COALESCE(MAX(position), -1) AS m FROM playlist_songs WHERE playlist_id = ?`,
              )
              .get(playlistId) as { m: number }
          ).m
          const ins = getLibraryDb().prepare(
            `INSERT INTO playlist_songs(playlist_id, song_id, position) VALUES(?,?,?)`,
          )
          addIds.forEach((sid, i) => ins.run(playlistId, sid, maxPos + 1 + i))

          const removeIdx: number[] = []
          const reRm = /[?&]songIndexToRemove=([^&]+)/g
          while ((m = reRm.exec(rawUrl))) removeIdx.push(Number(m[1]))
          if (params.songIndexToRemove != null) {
            removeIdx.push(Number(params.songIndexToRemove))
          }
          // Remove by position (Subsonic: 0-based index in playlist)
          if (removeIdx.length) {
            const entries = getLibraryDb()
              .prepare(
                `SELECT song_id, position FROM playlist_songs WHERE playlist_id = ? ORDER BY position`,
              )
              .all(playlistId) as { song_id: string; position: number }[]
            const toRemove = new Set(
              removeIdx.map((i) => entries[i]?.song_id).filter(Boolean),
            )
            getLibraryDb()
              .prepare(`DELETE FROM playlist_songs WHERE playlist_id = ?`)
              .run(playlistId)
            const keep = entries.filter((e) => !toRemove.has(e.song_id))
            const ins2 = getLibraryDb().prepare(
              `INSERT INTO playlist_songs(playlist_id, song_id, position) VALUES(?,?,?)`,
            )
            keep.forEach((e, i) => ins2.run(playlistId, e.song_id, i))
          }
          getLibraryDb()
            .prepare(`UPDATE playlists SET changed = ? WHERE id = ?`)
            .run(now, playlistId)
          return reply.send(ok())
        }

        case 'deletePlaylist.view': {
          if (!user) return reply.send(fail(40, 'Unauthorized'))
          const id = params.id
          const p = getLibraryDb()
            .prepare(`SELECT id FROM playlists WHERE id = ? AND user_id = ?`)
            .get(id, user.id)
          if (!p) return reply.send(fail(70, 'Playlist not found'))
          getLibraryDb()
            .prepare(`DELETE FROM playlist_songs WHERE playlist_id = ?`)
            .run(id)
          getLibraryDb().prepare(`DELETE FROM playlists WHERE id = ?`).run(id)
          return reply.send(ok())
        }

        case 'getTopSongs.view': {
          const artist = (params.artist || '').trim()
          const count = Math.min(Number(params.count) || 20, 100)
          const songs = getLibraryDb()
            .prepare(
              `SELECT * FROM songs WHERE artist_name = ? COLLATE NOCASE
               ORDER BY play_count DESC, title LIMIT ?`,
            )
            .all(artist, count) as SongRow[]
          return reply.send(ok({ topSongs: { song: songs.map((s) => songXml(s)) } }))
        }

        case 'getSimilarSongs2.view':
        case 'getSimilarSongs.view': {
          const id = params.id
          const count = Math.min(Number(params.count) || 50, 200)
          const seed = getSongById(id)
          let songs: SongRow[] = []
          if (seed?.genre) {
            songs = getLibraryDb()
              .prepare(
                `SELECT * FROM songs WHERE genre = ? COLLATE NOCASE AND id != ?
                 ORDER BY RANDOM() LIMIT ?`,
              )
              .all(seed.genre, id, count) as SongRow[]
          }
          if (songs.length < count) {
            const more = getLibraryDb()
              .prepare(
                `SELECT * FROM songs WHERE id != ? ORDER BY RANDOM() LIMIT ?`,
              )
              .all(id, count - songs.length) as SongRow[]
            const seen = new Set(songs.map((s) => s.id))
            for (const s of more) {
              if (!seen.has(s.id)) songs.push(s)
            }
          }
          const key =
            action === 'getSimilarSongs2.view' ? 'similarSongs2' : 'similarSongs'
          return reply.send(ok({ [key]: { song: songs.map((s) => songXml(s)) } }))
        }

        case 'getLyrics.view': {
          const artist = (params.artist || '').trim()
          const title = (params.title || '').trim()
          let stored: StoredLyrics | null = null

          // Prefer a library track match (embedded or previously cached)
          if (title) {
            const row = getLibraryDb()
              .prepare(
                `SELECT * FROM songs
                 WHERE title = ? COLLATE NOCASE
                   AND (? = '' OR artist_name = ? COLLATE NOCASE)
                 LIMIT 1`,
              )
              .get(title, artist, artist) as SongRow | undefined
            if (row) {
              stored = await resolveSongLyrics(row)
            }
          }

          // Artist+title LRCLIB when no library row (or row had nothing)
          if (!stored && title) {
            stored = await fetchLrclibLyrics(title, artist, '', 0)
          }

          return reply.send(
            ok({
              lyrics: {
                artist: artist || undefined,
                title: title || undefined,
                value: stored ? toPlainLyrics(stored.text) : '',
              },
            }),
          )
        }

        case 'getLyricsBySongId.view': {
          const song = getSongById(params.id)
          if (!song) {
            return reply.send(ok({ lyricsList: { structuredLyrics: [] } }))
          }
          const stored = await resolveSongLyrics(song)
          if (!stored?.text?.trim()) {
            return reply.send(ok({ lyricsList: { structuredLyrics: [] } }))
          }
          const enhanced =
            params.enhanced === 'true' || params.enhanced === '1'
          const list = parseStoredToStructuredList(
            stored.text,
            stored.synced,
          ).map((structured) => ({
            ...structured,
            displayArtist: song.artist_name || undefined,
            displayTitle: song.title || undefined,
          }))
          // songLyrics v1: only main track. v2 (enhanced): include translation layers.
          const structuredLyrics = enhanced
            ? list
            : list.filter((s) => !s.kind || s.kind === 'main')
          return reply.send(
            ok({
              lyricsList: { structuredLyrics },
            }),
          )
        }

        case 'getCoverArt.view': {
          const id = params.id
          // Try cover cache, else album/song cover_art_id
          let coverId = id
          if (!existsSync(join(COVERS_DIR, `${coverId}.bin`))) {
            const song = getSongById(id)
            if (song?.cover_art_id) coverId = song.cover_art_id
            else {
              const album = getAlbumById(id)
              if (album?.cover_art_id) coverId = album.cover_art_id
              else {
                const artist = getArtistById(id)
                if (artist?.cover_art_id) coverId = artist.cover_art_id
              }
            }
          }
          const size = bucketCoverSize(params.size)
          const cover = await loadCoverBytes(coverId, size)
          if (!cover) {
            // Real missing art — 404 so clients fall back to online enrichment
            // instead of treating a 1×1 placeholder as a successful cover.
            return reply.code(404).send(fail(70, 'Cover art not found'))
          }
          reply.header('Content-Type', cover.mime)
          // Covers are content-addressed; thumbs are immutable once generated
          reply.header('Cache-Control', 'public, max-age=604800, immutable')
          reply.header('Content-Length', String(cover.data.length))
          return reply.send(cover.data)
        }

        case 'stream.view':
        case 'download.view': {
          if (!user) return reply.code(401).send(fail(40, 'Unauthorized'))
          // Don't kill long streams
          req.raw.setTimeout?.(0)
          reply.raw.setTimeout?.(0)

          const song = getSongById(params.id)
          if (!song) return reply.code(404).send(fail(70, 'Song not found'))
          if (!isPathUnderMusicRoots(song.path) || !existsSync(song.path)) {
            return reply.code(404).send(fail(70, 'File missing'))
          }

          const format = String(params.format || 'raw').toLowerCase()
          const maxBitRate = Number(params.maxBitRate) || 0
          const timeOffset = Math.max(0, Number(params.timeOffset) || 0)
          const wantMp3 =
            format === 'mp3' ||
            (maxBitRate > 0 && format !== 'raw' && format !== 'aac')
          // iOS asks for mp3-320 on cellular; FLAC/Opus must be transcoded.
          if (
            wantMp3 &&
            !canPassthroughMp3(song, maxBitRate) &&
            ffmpegAvailable()
          ) {
            return transcodeToMp3(
              req,
              reply,
              song.path,
              maxBitRate,
              timeOffset,
              song.id,
            )
          }

          const st = statSync(song.path)
          const total = st.size
          const ctype = song.content_type || 'application/octet-stream'
          reply.header('Accept-Ranges', 'bytes')
          reply.header('Content-Type', ctype)
          reply.header(
            'Content-Disposition',
            `inline; filename="${song.id}.${song.suffix || 'bin'}"`,
          )
          // Do NOT long-cache full streams — partial Range responses can be
          // mis-cached by browsers and break later <audio> loads of the same URL.
          reply.header('Cache-Control', 'private, no-store')
          reply.header('X-Content-Duration', String(song.duration || 0))
          // Disable proxy buffering (nginx etc.)
          reply.header('X-Accel-Buffering', 'no')

          const streamOpts = {
            // Larger chunks = fewer syscalls / smoother mobile playback
            highWaterMark: 256 * 1024,
          }

          // Byte-range seek into the original file; timeOffset only applies to
          // live transcodes (raw files ignore it — client seeks after load).
          const range = req.headers.range
          if (range) {
            const m = /bytes=(\d+)-(\d*)/.exec(range)
            if (m) {
              const start = Number(m[1])
              let end = m[2] ? Number(m[2]) : total - 1
              // Cap open-ended first-chunk ranges so prefetch stays light
              // (browser <audio> always sends explicit ranges after the first)
              if (!m[2] && start === 0 && end - start > 4 * 1024 * 1024) {
                end = Math.min(total - 1, start + 4 * 1024 * 1024 - 1)
              }
              if (start >= total || end >= total || start > end) {
                reply.code(416)
                reply.header('Content-Range', `bytes */${total}`)
                return reply.send()
              }
              reply.code(206)
              reply.header('Content-Range', `bytes ${start}-${end}/${total}`)
              reply.header('Content-Length', String(end - start + 1))
              return reply.send(
                createReadStream(song.path, { start, end, ...streamOpts }),
              )
            }
          }
          reply.header('Content-Length', String(total))
          return reply.send(createReadStream(song.path, streamOpts))
        }

        default:
          return reply.send(fail(0, `Unsupported method: ${action}`))
      }
    } catch (err) {
      req.log.error(err)
      return reply.code(500).send(fail(0, err instanceof Error ? err.message : String(err)))
    }
  }

  // Catch all Subsonic endpoints
  app.route({
    method: ['GET', 'POST', 'HEAD'],
    url: '/rest/*',
    handler: handle,
  })
  // Also without wildcard for direct .view paths some clients use
  app.route({
    method: ['GET', 'POST', 'HEAD'],
    url: '/rest/:action',
    handler: handle,
  })
}

