import type { Album, Artist, ServerConfig, Song } from '../api/types'
import { search3 } from '../api/subsonic'
import { stringSimilarity } from './metadata'

/** Strip "(Remastered 2011)", "- Live", "feat. X" so LB titles meet local tags. */
function core(s: string): string {
  return s
    .toLowerCase()
    .replace(/\s*[([].*?[)\]]\s*/g, ' ')
    .replace(/\s+-\s+.*$/, '')
    .replace(/\s+(feat\.?|ft\.?|featuring)\s+.*$/, '')
    .replace(/\s+/g, ' ')
    .trim()
}

function sim(a: string, b: string): number {
  return Math.max(stringSimilarity(a, b), stringSimilarity(core(a), core(b)))
}

const songMemo = new Map<string, Song | null>()

export async function matchSong(
  config: ServerConfig,
  artist: string,
  title: string,
): Promise<Song | null> {
  const key = `${artist}\u0000${title}`.toLowerCase()
  if (songMemo.has(key)) return songMemo.get(key)!
  let best: Song | null = null
  let bestScore = 0.72
  for (const q of [`${artist} ${core(title)}`, core(title)]) {
    const res = await search3(config, q, 20).catch(() => ({}) as { song?: Song[] })
    for (const s of res.song ?? []) {
      const score = sim(s.title || '', title) * 0.6 + sim(s.artist || '', artist) * 0.4
      if (score > bestScore) {
        bestScore = score
        best = s
      }
    }
    if (best) break
  }
  songMemo.set(key, best)
  return best
}

export async function matchAlbum(
  config: ServerConfig,
  artist: string,
  name: string,
): Promise<Album | null> {
  let best: Album | null = null
  let bestScore = 0.7
  for (const q of [`${artist} ${core(name)}`, core(name)]) {
    const res = await search3(config, q, 20).catch(() => ({}) as { album?: Album[] })
    for (const a of res.album ?? []) {
      const score = sim(a.name || '', name) * 0.6 + sim(a.artist || '', artist) * 0.4
      if (score > bestScore) {
        bestScore = score
        best = a
      }
    }
    if (best) break
  }
  return best
}

export async function matchArtist(
  config: ServerConfig,
  name: string,
): Promise<Artist | null> {
  const res = await search3(config, name, 20).catch(() => ({}) as { artist?: Artist[] })
  let best: Artist | null = null
  let bestScore = 0.8
  for (const a of res.artist ?? []) {
    const score = sim(a.name || '', name)
    if (score > bestScore) {
      bestScore = score
      best = a
    }
  }
  return best
}
