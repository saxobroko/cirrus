import { api } from './account'
import type { Song } from './types'

export type PopularTrack = {
  rank: number
  title: string
  album?: string
  artist: string
  duration?: number
  coverUrl?: string
  deezerTrackId?: number
  song: Song | null
}

export type ArtistPopularResponse = {
  source: 'deezer' | 'local'
  tracks: PopularTrack[]
}

export function getArtistPopularTracks(artist: string, count = 10) {
  const params = new URLSearchParams({
    artist,
    count: String(count),
  })
  return api<ArtistPopularResponse>(`/api/library/artist-popular?${params}`)
}
