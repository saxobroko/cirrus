/**
 * Import stars + playlists from a remote Navidrome / OpenSubsonic server
 * into the local Cirrus library for a given Cirrus user.
 *
 * Matching is by normalized metadata (not remote IDs), since local song IDs
 * are path-hashes from the Cirrus scan.
 */
import { createHash } from 'node:crypto'
import {
  getLibraryDb,
  newId,
  type SongRow,
} from './db.js'

export type ImportSource = {
  url: string
  username: string
  password: string
  legacyAuth?: boolean
  cloudflare?: {
    mode?: 'none' | 'service-token' | 'jwt' | 'custom'
    clientId?: string
    clientSecret?: string
    jwt?: string
    customHeaders?: Record<string, string>
  }
}

export type ImportOptions = {
  importStars?: boolean
  importPlaylists?: boolean
  /** If true, replace existing playlists with the same name */
  replacePlaylists?: boolean
}

export type ImportReport = {
  ok: boolean
  stars: {
    remoteSongs: number
    matched: number
    unmatched: number
    samples: string[]
  }
  playlists: {
    remote: number
    created: number
    updated: number
    skippedEmpty: number
    songsMatched: number
    songsUnmatched: number
    samples: string[]
  }
  errors: string[]
}

type RemoteSong = {
  id?: string
  title?: string
  artist?: string
  album?: string
  albumId?: string
  artistId?: string
  track?: number
  duration?: number
  year?: number
}

function normalize(s: string | undefined | null): string {
  return (s || '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[''`´]/g, '')
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .replace(/\s+/g, ' ')
}

function songKey(artist: string, title: string, album?: string): string {
  const a = normalize(artist)
  const t = normalize(title)
  const al = normalize(album || '')
  return al ? `${a}\t${al}\t${t}` : `${a}\t${t}`
}

function buildCfHeaders(cf: ImportSource['cloudflare']): Record<string, string> {
  const headers: Record<string, string> = {}
  if (!cf || cf.mode === 'none' || !cf.mode) return headers
  if (cf.mode === 'service-token') {
    const id = (cf.clientId || '').trim()
    const secret = (cf.clientSecret || '').trim()
    if (id) headers['CF-Access-Client-Id'] = id
    if (secret) headers['CF-Access-Client-Secret'] = secret
  }
  if (cf.mode === 'jwt' && cf.jwt) {
    headers['Cf-Access-Jwt-Assertion'] = cf.jwt.trim()
    headers.Cookie = `CF_Authorization=${cf.jwt.trim()}`
  }
  if (cf.customHeaders) {
    for (const [k, v] of Object.entries(cf.customHeaders)) {
      if (k && v) headers[k.trim()] = v.trim()
    }
  }
  return headers
}

async function subsonicGet<T>(
  source: ImportSource,
  endpoint: string,
  extra: Record<string, string | number | undefined> = {},
): Promise<T> {
  const base = source.url.replace(/\/+$/, '')
  const url = new URL(`${base}/rest/${endpoint}`)
  url.searchParams.set('u', source.username)
  if (source.legacyAuth) {
    url.searchParams.set('p', source.password)
  } else {
    const salt = Math.random().toString(36).slice(2, 14)
    const token = createHash('md5')
      .update(source.password + salt)
      .digest('hex')
    url.searchParams.set('t', token)
    url.searchParams.set('s', salt)
  }
  url.searchParams.set('v', '1.16.1')
  url.searchParams.set('c', 'CirrusImport')
  url.searchParams.set('f', 'json')
  for (const [k, v] of Object.entries(extra)) {
    if (v !== undefined && v !== '') url.searchParams.set(k, String(v))
  }

  const headers = buildCfHeaders(source.cloudflare)
  const res = await fetch(url.toString(), {
    method: 'GET',
    headers,
    redirect: 'manual',
  })

  if (res.status === 302 || res.status === 401 || res.status === 403) {
    throw new Error(
      `Remote server blocked the request (HTTP ${res.status}). Check URL, credentials, and Cloudflare Access if used.`,
    )
  }
  if (!res.ok) {
    throw new Error(`Remote server HTTP ${res.status}`)
  }
  const ct = res.headers.get('content-type') || ''
  if (ct.includes('text/html')) {
    throw new Error(
      'Got HTML instead of JSON — likely a Cloudflare login page. Add a Service Token.',
    )
  }

  const json = (await res.json()) as {
    'subsonic-response'?: T & {
      status?: string
      error?: { message?: string; code?: number }
    }
  }
  const body = json['subsonic-response']
  if (!body) throw new Error('Invalid Subsonic response from remote server')
  if (body.status === 'failed') {
    throw new Error(body.error?.message || 'Remote Subsonic request failed')
  }
  return body as T
}

/** Build lookup maps from the local library */
function buildLocalIndexes() {
  const songs = getLibraryDb()
    .prepare('SELECT * FROM songs')
    .all() as SongRow[]

  const byArtistTitle = new Map<string, SongRow[]>()
  const byArtistAlbumTitle = new Map<string, SongRow[]>()

  for (const s of songs) {
    const k1 = songKey(s.artist_name || '', s.title)
    const k2 = songKey(s.artist_name || '', s.title, s.album_name || '')
    if (!byArtistTitle.has(k1)) byArtistTitle.set(k1, [])
    byArtistTitle.get(k1)!.push(s)
    if (!byArtistAlbumTitle.has(k2)) byArtistAlbumTitle.set(k2, [])
    byArtistAlbumTitle.get(k2)!.push(s)
  }

  return { byArtistTitle, byArtistAlbumTitle, total: songs.length }
}

function matchRemoteSong(
  remote: RemoteSong,
  indexes: ReturnType<typeof buildLocalIndexes>,
): SongRow | null {
  const artist = remote.artist || ''
  const title = remote.title || ''
  const album = remote.album || ''
  if (!title) return null

  const k2 = songKey(artist, title, album)
  const full = indexes.byArtistAlbumTitle.get(k2)
  if (full?.length === 1) return full[0]
  if (full && full.length > 1) {
    // Prefer closest duration
    if (remote.duration) {
      const best = [...full].sort(
        (a, b) =>
          Math.abs((a.duration || 0) - (remote.duration || 0)) -
          Math.abs((b.duration || 0) - (remote.duration || 0)),
      )[0]
      return best
    }
    return full[0]
  }

  const k1 = songKey(artist, title)
  const partial = indexes.byArtistTitle.get(k1)
  if (partial?.length === 1) return partial[0]
  if (partial && partial.length > 1 && remote.duration) {
    return [...partial].sort(
      (a, b) =>
        Math.abs((a.duration || 0) - (remote.duration || 0)) -
        Math.abs((b.duration || 0) - (remote.duration || 0)),
    )[0]
  }
  if (partial?.length) return partial[0]

  // Last resort: title-only if unique enough is dangerous — skip
  return null
}

function labelSong(s: RemoteSong): string {
  return `${s.artist || 'Unknown'} – ${s.title || '?'}${s.album ? ` (${s.album})` : ''}`
}

export async function importFromNavidrome(
  cirrusUserId: string,
  source: ImportSource,
  options: ImportOptions = {},
): Promise<ImportReport> {
  const importStars = options.importStars !== false
  const importPlaylists = options.importPlaylists !== false
  const replacePlaylists = Boolean(options.replacePlaylists)

  const report: ImportReport = {
    ok: true,
    stars: { remoteSongs: 0, matched: 0, unmatched: 0, samples: [] },
    playlists: {
      remote: 0,
      created: 0,
      updated: 0,
      skippedEmpty: 0,
      songsMatched: 0,
      songsUnmatched: 0,
      samples: [],
    },
    errors: [],
  }

  const url = (source.url || '').trim().replace(/\/+$/, '')
  if (!/^https?:\/\//i.test(url)) {
    throw new Error('Remote URL must start with http:// or https://')
  }
  if (!source.username?.trim() || !source.password) {
    throw new Error('Remote username and password are required')
  }

  const src: ImportSource = {
    ...source,
    url,
    username: source.username.trim(),
  }

  // Ping first
  await subsonicGet(src, 'ping.view')

  const indexes = buildLocalIndexes()
  if (indexes.total === 0) {
    throw new Error(
      'Local Cirrus library is empty. Scan your music folder first (Admin → Rescan), then import.',
    )
  }

  const d = getLibraryDb()
  const now = new Date().toISOString()

  // ── Stars ──────────────────────────────────────────
  if (importStars) {
    try {
      const body = await subsonicGet<{
        starred2?: {
          song?: RemoteSong[]
          album?: { id?: string; name?: string; artist?: string }[]
          artist?: { id?: string; name?: string }[]
        }
      }>(src, 'getStarred2.view')

      const remoteSongs = body.starred2?.song ?? []
      report.stars.remoteSongs = remoteSongs.length

      const starIns = d.prepare(
        `INSERT OR REPLACE INTO stars(user_id, entity_type, entity_id, created)
         VALUES(?,?,?,?)`,
      )

      for (const rs of remoteSongs) {
        const local = matchRemoteSong(rs, indexes)
        if (local) {
          starIns.run(cirrusUserId, 'song', local.id, now)
          // also star album if we have it
          if (local.album_id) {
            starIns.run(cirrusUserId, 'album', local.album_id, now)
          }
          report.stars.matched++
        } else {
          report.stars.unmatched++
          if (report.stars.samples.length < 12) {
            report.stars.samples.push(labelSong(rs))
          }
        }
      }

      // Star albums by name match
      for (const ra of body.starred2?.album ?? []) {
        const name = normalize(ra.name)
        const artist = normalize(ra.artist)
        if (!name) continue
        let album: { id: string } | undefined
        if (artist) {
          album = d
            .prepare(
              `SELECT id FROM albums
               WHERE sort_name = ? AND lower(COALESCE(artist_name,'')) = ?
               LIMIT 1`,
            )
            .get(name, artist) as { id: string } | undefined
        }
        if (!album) {
          album = d
            .prepare(`SELECT id FROM albums WHERE sort_name = ? LIMIT 1`)
            .get(name) as { id: string } | undefined
        }
        if (album) {
          starIns.run(cirrusUserId, 'album', album.id, now)
        }
      }

      // Star artists by name
      for (const ra of body.starred2?.artist ?? []) {
        const name = normalize(ra.name)
        if (!name) continue
        const artist = d
          .prepare(`SELECT id FROM artists WHERE sort_name = ? LIMIT 1`)
          .get(name) as { id: string } | undefined
        if (artist) {
          starIns.run(cirrusUserId, 'artist', artist.id, now)
        }
      }
    } catch (e) {
      report.errors.push(
        `Stars: ${e instanceof Error ? e.message : String(e)}`,
      )
      report.ok = false
    }
  }

  // ── Playlists ──────────────────────────────────────
  if (importPlaylists) {
    try {
      const listBody = await subsonicGet<{
        playlists?: { playlist?: { id: string; name: string; songCount?: number }[] }
      }>(src, 'getPlaylists.view')

      const remotePlaylists = listBody.playlists?.playlist ?? []
      report.playlists.remote = remotePlaylists.length

      for (const rp of remotePlaylists) {
        try {
          const full = await subsonicGet<{
            playlist?: {
              id: string
              name: string
              comment?: string
              entry?: RemoteSong[]
            }
          }>(src, 'getPlaylist.view', { id: rp.id })

          const pl = full.playlist
          if (!pl?.name) continue
          const entries = pl.entry ?? []
          const matchedIds: string[] = []
          for (const rs of entries) {
            const local = matchRemoteSong(rs, indexes)
            if (local) {
              matchedIds.push(local.id)
              report.playlists.songsMatched++
            } else {
              report.playlists.songsUnmatched++
              if (report.playlists.samples.length < 12) {
                report.playlists.samples.push(
                  `${pl.name}: ${labelSong(rs)}`,
                )
              }
            }
          }

          if (!matchedIds.length) {
            report.playlists.skippedEmpty++
            continue
          }

          // Find existing playlist with same name for this user
          const existing = d
            .prepare(
              `SELECT id FROM playlists WHERE user_id = ? AND lower(name) = lower(?) LIMIT 1`,
            )
            .get(cirrusUserId, pl.name) as { id: string } | undefined

          let playlistId: string
          if (existing && replacePlaylists) {
            playlistId = existing.id
            d.prepare(`DELETE FROM playlist_songs WHERE playlist_id = ?`).run(
              playlistId,
            )
            d.prepare(
              `UPDATE playlists SET comment = ?, changed = ? WHERE id = ?`,
            ).run(pl.comment || '', now, playlistId)
            report.playlists.updated++
          } else if (existing && !replacePlaylists) {
            // Merge: append only new songs
            playlistId = existing.id
            const have = new Set(
              (
                d
                  .prepare(
                    `SELECT song_id FROM playlist_songs WHERE playlist_id = ?`,
                  )
                  .all(playlistId) as { song_id: string }[]
              ).map((r) => r.song_id),
            )
            const maxPos = (
              d
                .prepare(
                  `SELECT COALESCE(MAX(position), -1) AS m FROM playlist_songs WHERE playlist_id = ?`,
                )
                .get(playlistId) as { m: number }
            ).m
            const ins = d.prepare(
              `INSERT INTO playlist_songs(playlist_id, song_id, position) VALUES(?,?,?)`,
            )
            let pos = maxPos + 1
            for (const sid of matchedIds) {
              if (have.has(sid)) continue
              ins.run(playlistId, sid, pos++)
            }
            d.prepare(`UPDATE playlists SET changed = ? WHERE id = ?`).run(
              now,
              playlistId,
            )
            report.playlists.updated++
          } else {
            playlistId = newId()
            d.prepare(
              `INSERT INTO playlists(id, user_id, name, comment, created, changed)
               VALUES(?,?,?,?,?,?)`,
            ).run(
              playlistId,
              cirrusUserId,
              pl.name,
              pl.comment || '',
              now,
              now,
            )
            const ins = d.prepare(
              `INSERT INTO playlist_songs(playlist_id, song_id, position) VALUES(?,?,?)`,
            )
            matchedIds.forEach((sid, i) => ins.run(playlistId, sid, i))
            report.playlists.created++
          }
        } catch (e) {
          report.errors.push(
            `Playlist “${rp.name}”: ${e instanceof Error ? e.message : String(e)}`,
          )
        }
      }
    } catch (e) {
      report.errors.push(
        `Playlists: ${e instanceof Error ? e.message : String(e)}`,
      )
      report.ok = false
    }
  }

  if (report.errors.length && report.stars.matched === 0 && report.playlists.created === 0) {
    report.ok = false
  }

  return report
}
