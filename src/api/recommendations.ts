import { api } from './account'
import type { Song } from './types'

export type MixId = 'forYou' | 'discover' | 'rediscover'

export interface Recommendations {
  /** `needsRatings` until there are a few 4★/5★ (or loved / often-played) songs to learn from */
  status: 'ok' | 'needsRatings'
  mix?: MixId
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

export interface DailyMixPayload {
  id: string
  title: string
  subtitle: string
  songs: Song[]
  reasons: Record<string, string>
  bpm: Record<string, number>
}

export interface DailyMixesResponse {
  status: 'ok' | 'needsRatings'
  mixes: DailyMixPayload[]
  profile: Recommendations['profile']
  analysis: Recommendations['analysis']
  generatedAt: number
}

/** Scoring a big library can take a while — don't hang the UI forever */
const MIX_READ_MS = 90_000

export function getRecommendations(opts?: { count?: number; refresh?: boolean; mix?: MixId }) {
  const q = new URLSearchParams({ count: String(opts?.count ?? 40) })
  if (opts?.refresh) q.set('refresh', '1')
  if (opts?.mix && opts.mix !== 'forYou') q.set('mix', opts.mix)
  return api<Recommendations>(`/api/recommendations?${q}`, {
    readTimeoutMs: MIX_READ_MS,
  })
}

export function getDailyMixes(opts?: { count?: number; refresh?: boolean }) {
  const q = new URLSearchParams({ count: String(opts?.count ?? 30) })
  if (opts?.refresh) q.set('refresh', '1')
  return api<DailyMixesResponse>(`/api/recommendations/daily?${q}`, {
    readTimeoutMs: MIX_READ_MS,
  })
}

/** Taste-matched curated moods (Happy, Workout, Coastal drive, …) */
export type MoodMixPayload = DailyMixPayload
export type MoodMixesResponse = DailyMixesResponse

export function getMoodMixes(opts?: { count?: number; refresh?: boolean }) {
  const q = new URLSearchParams({ count: String(opts?.count ?? 30) })
  if (opts?.refresh) q.set('refresh', '1')
  return api<MoodMixesResponse>(`/api/recommendations/moods?${q}`, {
    readTimeoutMs: MIX_READ_MS,
  })
}

/** Keeps the server's cached library in step with a rating saved from this app */
export function noteRating(songId: string, rating: number) {
  return api<{ status: 'ok' }>('/api/recommendations/rating', {
    method: 'POST',
    body: JSON.stringify({ songId, rating }),
  })
}
