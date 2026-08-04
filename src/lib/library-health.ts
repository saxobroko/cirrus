/**
 * Library health heuristics — client-side over cached albums/artists/songs.
 */
import type { Album, Artist, Song } from '../api/types'
import { normalizeKey, normalizeLoose } from './text-normalize'

export interface HealthIssue {
  id: string
  kind: 'missing-art' | 'duplicate-album' | 'weak-meta' | 'unknown-artist'
  title: string
  detail: string
  albumId?: string
  artistId?: string
  songId?: string
}

export interface HealthReport {
  missingArt: HealthIssue[]
  duplicates: HealthIssue[]
  weakMeta: HealthIssue[]
  unknownArtists: HealthIssue[]
  totals: {
    albums: number
    issues: number
  }
}

export function analyzeLibraryHealth(input: {
  albums: Album[]
  artists?: Artist[]
  songs?: Song[]
}): HealthReport {
  const { albums, artists = [], songs = [] } = input
  const missingArt: HealthIssue[] = []
  const weakMeta: HealthIssue[] = []
  const duplicates: HealthIssue[] = []
  const unknownArtists: HealthIssue[] = []

  for (const a of albums) {
    if (!a.coverArt) {
      missingArt.push({
        id: `art-${a.id}`,
        kind: 'missing-art',
        title: a.name,
        detail: a.artist || 'No cover art id from server',
        albumId: a.id,
      })
    }
    const artist = (a.artist || '').trim()
    if (!artist || /^unknown/i.test(artist)) {
      unknownArtists.push({
        id: `ua-${a.id}`,
        kind: 'unknown-artist',
        title: a.name,
        detail: 'Artist tagged as unknown / empty',
        albumId: a.id,
      })
    }
    if (a.year == null && !a.genre) {
      weakMeta.push({
        id: `wm-${a.id}`,
        kind: 'weak-meta',
        title: a.name,
        detail: 'Missing year and genre',
        albumId: a.id,
      })
    }
  }

  // Duplicate albums: same normalised artist+name, different ids
  const groups = new Map<string, Album[]>()
  for (const a of albums) {
    const key = normalizeLoose(`${a.artist || ''}|${a.name || ''}`)
    if (!key) continue
    const list = groups.get(key) ?? []
    list.push(a)
    groups.set(key, list)
  }
  for (const [, list] of groups) {
    if (list.length < 2) continue
    for (const a of list) {
      duplicates.push({
        id: `dup-${a.id}`,
        kind: 'duplicate-album',
        title: a.name,
        detail: `${list.length} copies · ${a.artist || 'Unknown'}`,
        albumId: a.id,
      })
    }
  }

  // Song-level weak tags
  for (const s of songs.slice(0, 500)) {
    if (!s.title || normalizeKey(s.title) === 'unknown') {
      weakMeta.push({
        id: `ws-${s.id}`,
        kind: 'weak-meta',
        title: s.title || 'Untitled track',
        detail: 'Weak or missing title',
        songId: s.id,
        albumId: s.albumId,
      })
    }
  }

  // Cap lists for UI
  const cap = 40
  const report: HealthReport = {
    missingArt: missingArt.slice(0, cap),
    duplicates: duplicates.slice(0, cap),
    weakMeta: weakMeta.slice(0, cap),
    unknownArtists: unknownArtists.slice(0, cap),
    totals: {
      albums: albums.length,
      issues:
        missingArt.length +
        duplicates.length +
        weakMeta.length +
        unknownArtists.length,
    },
  }

  // artists unused for now but reserved for unmatched artist pass
  void artists
  return report
}
