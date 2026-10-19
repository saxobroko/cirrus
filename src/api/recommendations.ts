import { api } from './account'
import type { Song } from './types'

export interface Recommendations {
  /** `needsRatings` until there are a few 4★/5★ (or loved / often-played) songs to learn from */
  status: 'ok' | 'needsRatings'
  songs: Song[]
  /** Why each song was picked, keyed by song id */
  reasons: Record<string, string>
  /** Detected tempo for picks whose audio has been analysed */
  bpm: Record<string, number>
  profile: {
    rated: number
    fiveStar: number
    fourStar: number
    threeStar: number
    lowStar: number
    loved: number
    oftenPlayed: number
    soundAnchors: number
    remixPenalty: number
    librarySize: number
  }
  /** Background audio fingerprinting of the library */
  analysis: { analyzed: number; usable: number; total: number; running: boolean }
  generatedAt: number
}

export function getRecommendations(opts?: { count?: number; refresh?: boolean }) {
  const q = new URLSearchParams({ count: String(opts?.count ?? 40) })
  if (opts?.refresh) q.set('refresh', '1')
  return api<Recommendations>(`/api/recommendations?${q}`)
}

/** Keeps the server's cached library in step with a rating saved from this app */
export function noteRating(songId: string, rating: number) {
  return api<{ status: 'ok' }>('/api/recommendations/rating', {
    method: 'POST',
    body: JSON.stringify({ songId, rating }),
  })
}
