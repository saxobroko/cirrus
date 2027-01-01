import { musicbrainzBaseUrl } from './app-settings.js'
import { AcquireError, fetchJson } from './acquire-http.js'
import { lidarr, type LidarrAlbum, type LidarrArtist } from './acquire-lidarr.js'

export type AcquireHit = {
  kind: string
  id: string
  title: string
  sub: string
  inLibrary?: boolean
  coverTiny?: string
  coverFull?: string
}

const MB_HEADERS = {
  Accept: 'application/json',
  'User-Agent': 'Cirrus/1.0 (Get music search)',
}

const TYPE_RANK: Record<string, number> = { Album: 0, EP: 1, Single: 2 }
const SONG_TYPE_RANK: Record<string, number> = { Single: 0, EP: 1, Album: 2 }

let mbLast = 0
let localSkipUntil = 0
const mbCache = new Map<string, { at: number; data: unknown }>()

function isLocalMb(base: string): boolean {
  try {
    const host = new URL(base).hostname
    return host === '127.0.0.1' || host === 'localhost' || host.startsWith('192.168.') || host.startsWith('10.')
  } catch {
    return false
  }
}

async function musicbrainz<T>(url: string, local: boolean): Promise<T> {
  const hit = mbCache.get(url)
  if (hit && Date.now() - hit.at < 600_000) return hit.data as T
  if (!local) {
    const wait = 1050 - (Date.now() - mbLast)
    if (wait > 0) await new Promise((r) => setTimeout(r, wait))
    mbLast = Date.now()
  }
  try {
    const data = await fetchJson<T>(url, {
      headers: MB_HEADERS,
      timeoutMs: local ? 13_000 : 6_000,
    })
    mbCache.set(url, { at: Date.now(), data })
    return data
  } catch (err) {
    if (local) localSkipUntil = Date.now() + 60_000
    throw err
  }
}

function mbQuery(title: string, artist: string): string {
  let t = title.replace(/"/g, '')
  let a = artist.replace(/"/g, '')
  if (!a) {
    const m = /^(.*?)\s+(?:-|–|by)\s+(.+)$/.exec(t)
    if (m) {
      t = m[1]!
      a = m[2]!
    }
  }
  let q = `recording:"${t}"`
  if (a) q += ` AND (artist:"${a}" OR artistname:"${a}")`
  return q
}

export async function searchCatalogue(
  kind: 'song' | 'album' | 'artist',
  q: string,
  artist = '',
): Promise<AcquireHit[]> {
  if (kind === 'artist') {
    const res = await lidarr<LidarrArtist[]>('artist/lookup', { params: { term: q }, timeoutMs: 45_000 })
    return res.slice(0, 10).map((a) => ({
      kind: 'artist',
      id: a.foreignArtistId,
      title: a.artistName,
      sub: a.disambiguation || a.artistType || '',
      inLibrary: Boolean(a.id),
    }))
  }
  if (kind === 'album') {
    const res = await lidarr<LidarrAlbum[]>('album/lookup', { params: { term: q }, timeoutMs: 45_000 })
    return res.slice(0, 12).map((a) => ({
      kind: 'album',
      id: a.foreignAlbumId,
      title: a.title,
      sub: [a.artist?.artistName, a.albumType, (a.releaseDate || '').slice(0, 4)].filter(Boolean).join(' · '),
      inLibrary: Boolean(a.id),
    }))
  }

  const preferred = (musicbrainzBaseUrl() || 'https://musicbrainz.org').replace(/\/+$/, '')
  const publicMb = 'https://musicbrainz.org'
  const bases: string[] = []
  if (isLocalMb(preferred) && Date.now() >= localSkipUntil) bases.push(preferred)
  if (!bases.includes(publicMb)) bases.push(publicMb)

  let recs: {
    title?: string
    score?: number
    'artist-credit'?: { name?: string; joinphrase?: string }[]
    releases?: {
      status?: string
      date?: string
      'release-group'?: { id?: string; title?: string; 'primary-type'?: string; 'secondary-types'?: unknown[] }
    }[]
  }[] = []
  let answered = false
  let lastErr: unknown = null
  for (const base of bases) {
    const local = isLocalMb(base)
    const url =
      `${base}/ws/2/recording?` +
      new URLSearchParams({ query: mbQuery(q, artist), fmt: 'json', limit: '100' })
    try {
      const data = await musicbrainz<{ recordings?: typeof recs }>(url, local)
      recs = data.recordings || []
      answered = true
      break
    } catch (err) {
      lastErr = err
    }
  }
  if (!answered) {
    const msg = lastErr instanceof Error ? lastErr.message : 'MusicBrainz search failed'
    throw new AcquireError(msg, 503)
  }

  const qNorm = q.trim().toLowerCase().replace(/\s+/g, ' ')
  const groups = new Map<
    string,
    {
      kind: 'album'
      id: string
      title: string
      sub: string
      title_match: number
      score: number
      rank: number
      year_n: number
    }
  >()
  for (const r of recs) {
    const artistName = (r['artist-credit'] || []).map((c) => `${c.name || ''}${c.joinphrase || ''}`).join('')
    const recTitle = (r.title || '').trim()
    const recNorm = recTitle.toLowerCase().replace(/\s+/g, ' ')
    for (const rel of r.releases || []) {
      const rg = rel['release-group']
      const ptype = rg?.['primary-type'] || ''
      if (!rg?.id || !(ptype in TYPE_RANK) || (rg['secondary-types'] && rg['secondary-types'].length) || rel.status !== 'Official') {
        continue
      }
      const year = (rel.date || '').slice(0, 4)
      const rgTitle = (rg.title || '').trim()
      const rgNorm = rgTitle.toLowerCase().replace(/\s+/g, ' ')
      const titleMatch = rgNorm === qNorm || rgNorm === recNorm ? 0 : 1
      const rank = titleMatch === 0 ? (SONG_TYPE_RANK[ptype] ?? 9) : TYPE_RANK[ptype]!
      const score = Number(r.score || 0)
      const yearN = /^\d+$/.test(year) ? Number(year) : 0
      const cand = {
        kind: 'album' as const,
        id: rg.id,
        title: rgTitle,
        sub: `has "${recTitle}" · ${artistName} · ${ptype}${year ? ` · ${year}` : ''}`,
        title_match: titleMatch,
        score,
        rank,
        year_n: yearN,
      }
      const prev = groups.get(rg.id)
      if (
        prev &&
        (prev.title_match < cand.title_match ||
          (prev.title_match === cand.title_match && prev.score > cand.score) ||
          (prev.title_match === cand.title_match && prev.score === cand.score && prev.rank < cand.rank) ||
          (prev.title_match === cand.title_match &&
            prev.score === cand.score &&
            prev.rank === cand.rank &&
            prev.year_n >= cand.year_n))
      ) {
        continue
      }
      groups.set(rg.id, cand)
    }
  }
  return [...groups.values()]
    .sort(
      (a, b) =>
        a.title_match - b.title_match || b.score - a.score || a.rank - b.rank || b.year_n - a.year_n,
    )
    .slice(0, 12)
    .map(({ title_match: _t, score: _s, rank: _r, year_n: _y, ...hit }) => hit)
}
