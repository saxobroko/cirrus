/**
 * "For you" — recommends unrated songs from the library.
 *
 * Ratings mean:
 *   5★ amazing · 4★ wouldn't skip · 3★ good, but not something you want to hear
 *   1–2★ dislike
 * Every rated, loved or often-played song feeds a taste profile over its
 * artists, album, genres, moods and decade, plus how it sounds (tempo, rhythm,
 * energy, timbre — see sound.ts). Unrated songs are scored by how well they match
 * that profile, then picked with per-artist/album diversity.
 */
import { createHash, randomBytes } from 'node:crypto'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { z } from 'zod'
import type { ServerConfigStored, UserRecord } from './db.js'
import { normKey, playsByTrack, titleCore, type TrackPlays } from './listens.js'
import type { Upstream } from './navidrome-native.js'
import {
  ensureSoundIndex,
  soundFeatures,
  soundIndexStatus,
  type SoundFeatures,
  type SoundJobItem,
} from './sound.js'

// ── Scoring model ──

/** How much a signal pulls its features toward (+) or away from (−) recommendations */
const RATING_UTILITY: Record<number, number> = { 5: 1, 4: 0.7, 3: -0.2, 2: -0.6, 1: -1 }
const LOVED_UTILITY = 0.6
/** Unrated songs you keep coming back to count as quiet approval */
const PLAYS_MIN = 3
const playsUtility = (plays: number) => Math.min(0.6, 0.15 * Math.log2(1 + plays))
const playsBonus = (plays: number) => Math.min(0.45, 0.1 * Math.log2(1 + plays))

const FEATURE_WEIGHT = { artist: 1, album: 0.7, genre: 0.45, mood: 0.3, decade: 0.15 } as const
type FeatureKind = keyof typeof FEATURE_WEIGHT
const SOUND_WEIGHT = 0.6
/** Sound-alikes of something you dislike are pushed down by this share of the match */
const SOUND_NEGATIVE_SHARE = 0.6

/** Pseudo-count pulling feature scores toward neutral — one 5★ song alone isn't a taste */
const SHRINK = 3
const MIN_SCORE = 0.08
/** Fewer positive signals than this and there's nothing meaningful to recommend from */
const MIN_POSITIVE = 3
const RECENT_PLAY_DAYS = 14
const RECENT_PLAY_PENALTY = 0.12
const UNPLAYED_BONUS = 0.03
const JITTER = 0.06
/** Intros, skits and interludes ride their album's score but aren't songs to recommend */
const MIN_DURATION_S = 60
/** Repeat picks from one artist / album are worth this much less each time */
const ARTIST_REPEAT_DECAY = 0.7
const ALBUM_REPEAT_DECAY = 0.5
/** Each remix already picked makes the next one worth this much less */
const REMIX_REPEAT_DECAY = 0.6
/** Pseudo-count of "rated like your originals" behind the remix preference */
const REMIX_PRIOR = 20

const REMIX_WORD = /\b(?:re-?mix|rmx|bootleg|rework|re-?edit|mash-?up)\b/i
/** "flip", "VIP" and "… mix" only count inside a version tag: (…), […] or after " - " */
const VERSION_TAG = /[([]([^)\]]*)[)\]]|\s[-–]\s(.*)$/g
const TAG_REMIX = /\b(?:flip|vip)\b|\bmix\b/i
const TAG_KEEP = /\b(?:original|radio|album|single|clean|explicit|main)\s+mix\b/i
export function isRemix(title: string) {
  if (REMIX_WORD.test(title)) return true
  for (const m of title.matchAll(VERSION_TAG)) {
    const tag = m[1] ?? m[2] ?? ''
    if (TAG_REMIX.test(tag) && !TAG_KEEP.test(tag)) return true
  }
  return false
}

/**
 * How much to hold remixes back: none if you rate them as well as originals,
 * up to 0.5 if you rarely like them. Remixes take their artist's whole score,
 * so without this a well-liked, much-remixed artist floods the list.
 */
function remixPenaltyFor(liked: { remix: [number, number]; original: [number, number] }) {
  const [origLiked, origRated] = liked.original
  if (origRated < 10) return 0.25
  const base = origLiked / origRated
  const [rLiked, rRated] = liked.remix
  const share = (rLiked + REMIX_PRIOR * base) / (rRated + REMIX_PRIOR)
  const ratio = base > 0 ? share / base : 1
  return Math.max(0, Math.min(0.5, 0.1 + 1.2 * (1 - ratio)))
}

export interface CatalogSong {
  id: string
  title: string
  album?: string
  albumId?: string
  artist?: string
  artistId?: string
  displayArtist?: string
  genre?: string
  genres?: { name: string }[]
  moods?: string[]
  artists?: { id?: string; name: string }[]
  albumArtists?: { id?: string; name: string }[]
  year?: number
  duration?: number
  bpm?: number
  userRating?: number
  starred?: string
  playCount?: number
  played?: string
  [key: string]: unknown
}

type Tag = 'five' | 'four' | 'loved' | 'plays'
type Signal = { u: number; tag: Tag | null }

type Feature = { kind: FeatureKind; key: string; label: string }

type Counts = Record<Tag, number>

type FeatureStat = Counts & {
  kind: FeatureKind
  label: string
  sum: number
  n: number
}

export interface TasteProfile {
  rated: number
  fiveStar: number
  fourStar: number
  threeStar: number
  lowStar: number
  loved: number
  /** Unrated songs counted as liked because of how often they're played */
  oftenPlayed: number
  /** Liked songs with a sound fingerprint, i.e. what the sound model learns from */
  soundAnchors: number
  /** Score taken off unplayed remixes, learned from how you rate them */
  remixPenalty: number
}

export interface Recommendation {
  song: CatalogSong
  score: number
  reason: string
  bpm?: number
}

export type SongPlays = { plays: number; last: number }

const VARIOUS = new Set(['various artists', 'various', 'va'])

function featuresOf(s: CatalogSong): Feature[] {
  const out = new Map<string, Feature>()
  const add = (kind: FeatureKind, id: string | undefined, label: string | undefined) => {
    const name = label?.trim()
    if (!name) return
    const key = `${kind}:${id || normKey(name)}`
    if (!out.has(key)) out.set(key, { kind, key, label: name })
  }
  const credited = [...(s.artists ?? []), ...(s.albumArtists ?? [])]
  if (credited.length) {
    for (const a of credited) {
      if (!VARIOUS.has(normKey(a.name))) add('artist', a.id, a.name)
    }
  } else if (s.artist && !VARIOUS.has(normKey(s.artist))) {
    add('artist', s.artistId, s.artist)
  }
  if (s.albumId) add('album', s.albumId, s.album || 'this album')
  const genres = s.genres?.length
    ? s.genres.map((g) => g.name)
    : (s.genre ?? '').split(/[;/,]/)
  for (const g of genres) add('genre', undefined, g)
  for (const m of s.moods ?? []) add('mood', undefined, m)
  if (s.year && s.year > 1000) {
    const decade = Math.floor(s.year / 10) * 10
    add('decade', String(decade), `${decade}s`)
  }
  return [...out.values()]
}

/**
 * Plays per song: the larger of the music server's count and your imported
 * listen history (matched by artist + title, so plays from other apps count).
 */
export function songPlays(
  catalog: CatalogSong[],
  history: Map<string, TrackPlays>,
): Map<string, SongPlays> {
  const out = new Map<string, SongPlays>()
  for (const s of catalog) {
    const core = titleCore(s.title || '')
    let hist: TrackPlays | undefined
    const names = new Set(
      [s.displayArtist, s.artist, ...(s.artists ?? []).map((a) => a.name), ...(s.albumArtists ?? []).map((a) => a.name)]
        .filter((n): n is string => !!n)
        .map(normKey),
    )
    for (const n of names) {
      const h = history.get(`${n}|${core}`)
      if (h && (!hist || h.plays > hist.plays)) hist = h
    }
    const played = s.played ? Date.parse(s.played) / 1000 : NaN
    const plays = Math.max(s.playCount ?? 0, hist?.plays ?? 0)
    const last = Math.max(Number.isFinite(played) ? played : 0, hist?.last ?? 0)
    if (plays || last) out.set(s.id, { plays, last })
  }
  return out
}

function signalOf(s: CatalogSong, plays: number): Signal | null {
  const r = s.userRating ?? 0
  if (r >= 1 && r <= 5) {
    return { u: RATING_UTILITY[r], tag: r === 5 ? 'five' : r === 4 ? 'four' : null }
  }
  if (s.starred) return { u: LOVED_UTILITY, tag: 'loved' }
  if (plays >= PLAYS_MIN) return { u: playsUtility(plays), tag: 'plays' }
  return null
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`

function reasonFor(f: FeatureStat): string {
  const stars = f.five ? `${f.five}×5★` : f.four ? `${f.four}×4★` : ''
  switch (f.kind) {
    case 'artist':
      if (f.five) return `You rated ${plural(f.five, `${f.label} song`)} 5★`
      if (f.four) return `You rated ${plural(f.four, `${f.label} song`)} 4★`
      if (f.plays) return `You keep playing ${f.label}`
      break
    case 'album':
      if (stars) return `From ${f.label} — ${stars} in your ratings`
      if (f.plays) return `From ${f.label}, which you play a lot`
      break
    case 'genre':
      if (f.five + f.four) return `${f.label}, like ${plural(f.five + f.four, 'song')} you rated 4★+`
      break
    case 'mood':
      if (f.five + f.four) return `${f.label} mood, like ${plural(f.five + f.four, 'song')} you rated 4★+`
      break
    case 'decade':
      if (f.five + f.four) return `From the ${f.label}, like ${plural(f.five + f.four, 'song')} you rated 4★+`
      break
  }
  if (f.loved) return `Like ${f.label} songs you've loved`
  if (f.plays) return `Like the ${f.label} you play most`
  return `Matches your taste in ${f.label}`
}

// ── Sound model ──
// Liked songs are clustered by how they sound; a candidate scores by how close it
// sits to the nearest liked cluster, relative to the rest of the library.

const TIMBRE_WEIGHTS = [1, 1, 1, 0.6, 1, 0.8, 0.6] // pulse, onsets, energy, dynamics, brightness, bass, flatness
const RHYTHM_WEIGHT = 0.35
/** Tempo distance is in octaves; this many octaves count as one standard deviation */
const BPM_SCALE = 0.12
const BPM_WEIGHT = 1.5
/** Half/double time isn't the same groove, but it's close */
const OCTAVE_SLACK = 0.1

function rawVector(f: SoundFeatures): number[] {
  return [f.pulse, f.onsetRate, f.energy, f.dynamics, f.brightness, f.bass, f.flatness, ...f.rhythm]
}

type SoundPoint = { z: Float64Array; lb: number }

function tempoGap(a: number, b: number) {
  const d = Math.abs(a - b)
  return Math.min(d, Math.abs(d - 1) + OCTAVE_SLACK, Math.abs(d - 2) + 2 * OCTAVE_SLACK)
}

function dist2(a: SoundPoint, b: SoundPoint): number {
  let s = 0
  for (let i = 0; i < a.z.length; i++) {
    const d = a.z[i] - b.z[i]
    s += d * d
  }
  const t = tempoGap(a.lb, b.lb) / BPM_SCALE
  return s + BPM_WEIGHT * t * t
}

function soundPoints(catalog: CatalogSong[], sound: Map<string, SoundFeatures | null>) {
  const raw = new Map<string, { v: number[]; bpm: number }>()
  for (const s of catalog) {
    const f = sound.get(s.id)
    if (f && f.bpm > 0) raw.set(s.id, { v: rawVector(f), bpm: f.bpm })
  }
  const out = new Map<string, SoundPoint>()
  if (raw.size < 20) return out
  const dims = raw.values().next().value!.v.length
  const mean = new Float64Array(dims)
  const sq = new Float64Array(dims)
  for (const { v } of raw.values()) {
    for (let i = 0; i < dims; i++) {
      mean[i] += v[i]
      sq[i] += v[i] * v[i]
    }
  }
  const scale = new Float64Array(dims)
  for (let i = 0; i < dims; i++) {
    mean[i] /= raw.size
    const sd = Math.sqrt(Math.max(1e-9, sq[i] / raw.size - mean[i] * mean[i]))
    const w = i < TIMBRE_WEIGHTS.length ? TIMBRE_WEIGHTS[i] : RHYTHM_WEIGHT
    scale[i] = Math.sqrt(w) / sd
  }
  for (const [id, { v, bpm }] of raw) {
    const z = new Float64Array(dims)
    for (let i = 0; i < dims; i++) z[i] = (v[i] - mean[i]) * scale[i]
    out.set(id, { z, lb: Math.log2(bpm) })
  }
  return out
}

/** Library-relative z-score of a timbre dimension at a cluster centre */
const timbreZ = (c: SoundPoint, dim: number) => c.z[dim] / Math.sqrt(TIMBRE_WEIGHTS[dim])
const PULSE_DIM = 0
const ENERGY_DIM = 2

type Cluster = SoundPoint & Counts & { weight: number; bpms: number[] }

function mulberry32(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/** Weighted k-means++ (deterministic, so the clusters don't shuffle between requests) */
function kmeans(items: { p: SoundPoint; w: number; tag: Tag | null; bpm: number }[], k: number): Cluster[] {
  if (!items.length) return []
  k = Math.min(k, items.length)
  const rnd = mulberry32(items.length * 7919 + k)
  const centers: SoundPoint[] = [items[Math.floor(rnd() * items.length)].p]
  const nearest = items.map((it) => dist2(it.p, centers[0]))
  while (centers.length < k) {
    const total = nearest.reduce((a, d, i) => a + d * items[i].w, 0)
    let r = rnd() * total
    let pick = 0
    for (; pick < items.length - 1; pick++) {
      r -= nearest[pick] * items[pick].w
      if (r <= 0) break
    }
    centers.push(items[pick].p)
    for (let i = 0; i < items.length; i++) nearest[i] = Math.min(nearest[i], dist2(items[i].p, items[pick].p))
  }
  const assign = new Int32Array(items.length)
  for (let iter = 0; iter < 12; iter++) {
    let moved = false
    for (let i = 0; i < items.length; i++) {
      let best = 0
      let bestD = Infinity
      for (let c = 0; c < centers.length; c++) {
        const d = dist2(items[i].p, centers[c])
        if (d < bestD) {
          bestD = d
          best = c
        }
      }
      if (assign[i] !== best || iter === 0) moved = true
      assign[i] = best
    }
    if (!moved) break
    for (let c = 0; c < centers.length; c++) {
      const z = new Float64Array(centers[c].z.length)
      let lb = 0
      let w = 0
      for (let i = 0; i < items.length; i++) {
        if (assign[i] !== c) continue
        const it = items[i]
        // Average tempo in the octave nearest the centre so 87 and 174 BPM don't land on 130
        const shift = Math.round(centers[c].lb - it.p.lb)
        const octave = Math.abs(shift) === 1 ? shift : 0
        for (let j = 0; j < z.length; j++) z[j] += it.p.z[j] * it.w
        lb += (it.p.lb + octave) * it.w
        w += it.w
      }
      if (w > 0) {
        for (let j = 0; j < z.length; j++) z[j] /= w
        centers[c] = { z, lb: lb / w }
      }
    }
  }
  const clusters: Cluster[] = centers.map((p) => ({
    ...p,
    weight: 0,
    bpms: [],
    five: 0,
    four: 0,
    loved: 0,
    plays: 0,
  }))
  for (let i = 0; i < items.length; i++) {
    const c = clusters[assign[i]]
    c.weight += items[i].w
    c.bpms.push(items[i].bpm)
    if (items[i].tag) c[items[i].tag!]++
  }
  return clusters.filter((c) => c.weight > 0)
}

function nearestCluster(p: SoundPoint, clusters: Cluster[]) {
  let best: Cluster | null = null
  let bestD = Infinity
  for (const c of clusters) {
    const d = dist2(p, c)
    if (d < bestD) {
      bestD = d
      best = c
    }
  }
  return { cluster: best, d: Math.sqrt(bestD) }
}

function percentile(sorted: Float64Array, q: number) {
  if (!sorted.length) return 0
  return sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))]
}

/** Closeness to the nearest cluster, 0 (typical library song) → 1 (as close as songs get) */
function affinityScale(points: SoundPoint[], clusters: Cluster[]) {
  const ds = new Float64Array(points.length)
  points.forEach((p, i) => (ds[i] = nearestCluster(p, clusters).d))
  ds.sort()
  const near = percentile(ds, 0.05)
  const typical = percentile(ds, 0.5)
  return (d: number) => (typical > near ? Math.max(0, Math.min(1, (typical - d) / (typical - near))) : 0)
}

function median(xs: number[]) {
  const s = [...xs].sort((a, b) => a - b)
  return s[Math.floor(s.length / 2)] ?? 0
}

function soundReason(c: Cluster, energyZ: number, pulseZ: number): string {
  const liked = c.five + c.four
  const who =
    c.five >= 2 && c.five >= c.four
      ? `${c.five} of your 5★ songs`
      : liked
        ? `${plural(liked, 'song')} you rated 4★+`
        : c.plays
          ? 'songs you play a lot'
          : "songs you've loved"
  const traits = [`~${Math.round(median(c.bpms))} BPM`]
  if (energyZ > 0.5) traits.push('high-energy')
  else if (energyZ < -0.5) traits.push('mellow')
  if (pulseZ > 0.5) traits.push('driving beat')
  else if (pulseZ < -0.7) traits.push('loose rhythm')
  return `Sounds like ${who} · ${traits.join(', ')}`
}

export function recommend(
  catalog: CatalogSong[],
  opts: {
    count: number
    now?: number
    jitter?: number
    plays?: Map<string, SongPlays>
    sound?: Map<string, SoundFeatures | null>
  },
): { profile: TasteProfile; picks: Recommendation[]; enoughSignal: boolean } {
  const now = opts.now ?? Math.floor(Date.now() / 1000)
  const jitter = opts.jitter ?? JITTER
  const playsOf = opts.plays ?? new Map<string, SongPlays>()
  const profile: TasteProfile = {
    rated: 0,
    fiveStar: 0,
    fourStar: 0,
    threeStar: 0,
    lowStar: 0,
    loved: 0,
    oftenPlayed: 0,
    soundAnchors: 0,
    remixPenalty: 0,
  }
  const stats = new Map<string, FeatureStat>()
  const signals = new Map<string, Signal>()
  const remixes = new Set<string>()
  const likedByVersion = { remix: [0, 0] as [number, number], original: [0, 0] as [number, number] }

  for (const s of catalog) {
    const r = s.userRating ?? 0
    const remix = isRemix(s.title || '')
    if (remix) remixes.add(s.id)
    if (r >= 1) {
      const t = likedByVersion[remix ? 'remix' : 'original']
      t[1]++
      if (r >= 4) t[0]++
      profile.rated++
      if (r === 5) profile.fiveStar++
      else if (r === 4) profile.fourStar++
      else if (r === 3) profile.threeStar++
      else profile.lowStar++
    }
    if (s.starred && !r) profile.loved++

    const sig = signalOf(s, playsOf.get(s.id)?.plays ?? 0)
    if (!sig) continue
    if (sig.tag === 'plays') profile.oftenPlayed++
    signals.set(s.id, sig)
    for (const f of featuresOf(s)) {
      let st = stats.get(f.key)
      if (!st) {
        st = { kind: f.kind, label: f.label, sum: 0, n: 0, five: 0, four: 0, loved: 0, plays: 0 }
        stats.set(f.key, st)
      }
      st.sum += sig.u
      st.n++
      if (sig.tag) st[sig.tag]++
    }
  }

  const remixPenalty = remixPenaltyFor(likedByVersion)
  profile.remixPenalty = Math.round(remixPenalty * 100) / 100
  const explicit = profile.fiveStar + profile.fourStar + profile.loved
  if (explicit + profile.oftenPlayed < MIN_POSITIVE) return { profile, picks: [], enoughSignal: false }

  // Sound clusters of what you like and what you don't
  const points = opts.sound ? soundPoints(catalog, opts.sound) : new Map<string, SoundPoint>()
  const positives: Parameters<typeof kmeans>[0] = []
  const negatives: Parameters<typeof kmeans>[0] = []
  for (const [id, sig] of signals) {
    const p = points.get(id)
    if (!p) continue
    const bpm = opts.sound!.get(id)!.bpm
    if (sig.u > 0) positives.push({ p, w: sig.u, tag: sig.tag, bpm })
    else if (sig.u <= -0.5) negatives.push({ p, w: -sig.u, tag: null, bpm })
  }
  profile.soundAnchors = positives.length
  const clusterCount = (n: number) => Math.min(32, Math.max(1, Math.round(Math.sqrt(n / 2))))
  const liked = positives.length >= 5 ? kmeans(positives, clusterCount(positives.length)) : []
  const disliked = negatives.length >= 5 ? kmeans(negatives, clusterCount(negatives.length)) : []
  const allPoints = [...points.values()]
  const likedScale = liked.length ? affinityScale(allPoints, liked) : null
  const dislikedScale = disliked.length ? affinityScale(allPoints, disliked) : null

  type Part = { contribution: number; reason: () => string }
  const scored: (Recommendation & { artistKey: string; albumKey: string; remix: boolean })[] = []
  for (const s of catalog) {
    if ((s.userRating ?? 0) > 0) continue
    if (s.duration != null && s.duration > 0 && s.duration < MIN_DURATION_S) continue

    // Leave this song's own signal out, so often-played songs aren't scored by themselves
    const own = signals.get(s.id)
    const byKind = new Map<FeatureKind, number[]>()
    let best: Part | null = null
    let primaryArtist = ''
    for (const f of featuresOf(s)) {
      if (f.kind === 'artist' && !primaryArtist) primaryArtist = f.key
      const st = stats.get(f.key)
      if (!st) continue
      const n = st.n - (own ? 1 : 0)
      if (n <= 0) continue
      const v = (st.sum - (own?.u ?? 0)) / (n + SHRINK)
      const list = byKind.get(f.kind) ?? []
      list.push(v)
      byKind.set(f.kind, list)
      const contribution = v * FEATURE_WEIGHT[f.kind]
      if (contribution > 0 && (!best || contribution > best.contribution)) {
        const counts = own?.tag ? { ...st, [own.tag]: st[own.tag] - 1 } : st
        best = { contribution, reason: () => reasonFor(counts) }
      }
    }

    // Strongest liked feature of each kind, dragged down by the strongest disliked one
    let score = 0
    for (const [kind, vals] of byKind) {
      score += FEATURE_WEIGHT[kind] * (Math.max(0, ...vals) + Math.min(0, ...vals))
    }

    const p = points.get(s.id)
    if (p && likedScale) {
      const near = nearestCluster(p, liked)
      let sound = likedScale(near.d) * Math.min(1, near.cluster!.weight / 2)
      if (dislikedScale) {
        const bad = nearestCluster(p, disliked)
        if (bad.d < near.d) sound -= SOUND_NEGATIVE_SHARE * dislikedScale(bad.d) * Math.min(1, bad.cluster!.weight / 2)
      }
      score += SOUND_WEIGHT * sound
      const contribution = SOUND_WEIGHT * sound
      if (contribution > 0 && (!best || contribution > best.contribution)) {
        const c = near.cluster!
        best = { contribution, reason: () => soundReason(c, timbreZ(c, ENERGY_DIM), timbreZ(c, PULSE_DIM)) }
      }
    }

    const pl = playsOf.get(s.id)
    const plays = pl?.plays ?? 0
    if (plays >= PLAYS_MIN && !s.starred) {
      const bonus = playsBonus(plays)
      score += bonus
      if (!best || bonus > best.contribution) {
        best = { contribution: bonus, reason: () => `Played ${plays} times but never rated` }
      }
    }
    if (!best) continue

    if (pl?.last && now - pl.last < RECENT_PLAY_DAYS * 86_400) score -= RECENT_PLAY_PENALTY
    if (!plays) score += UNPLAYED_BONUS
    // Remixes you keep playing have already proven themselves
    const remix = remixes.has(s.id)
    if (remix && plays < PLAYS_MIN) score -= remixPenalty
    score += Math.random() * jitter
    if (score < MIN_SCORE) continue

    scored.push({
      song: s,
      score,
      reason: best.reason(),
      bpm: opts.sound?.get(s.id)?.bpm,
      remix,
      artistKey: primaryArtist || `song:${s.id}`,
      albumKey: s.albumId || `song:${s.id}`,
    })
  }

  scored.sort((a, b) => b.score - a.score)
  const pool = scored.slice(0, Math.max(400, opts.count * 10))
  const artistPicks = new Map<string, number>()
  const albumPicks = new Map<string, number>()
  const picks: Recommendation[] = []
  let remixPicks = 0
  while (picks.length < opts.count && pool.length) {
    let bestIdx = 0
    let bestVal = -Infinity
    for (let i = 0; i < pool.length; i++) {
      const c = pool[i]
      const val =
        c.score *
        ARTIST_REPEAT_DECAY ** (artistPicks.get(c.artistKey) ?? 0) *
        ALBUM_REPEAT_DECAY ** (albumPicks.get(c.albumKey) ?? 0) *
        (c.remix && remixPenalty > 0 ? REMIX_REPEAT_DECAY ** remixPicks : 1)
      if (val > bestVal) {
        bestVal = val
        bestIdx = i
      }
    }
    const [c] = pool.splice(bestIdx, 1)
    if (c.remix) remixPicks++
    artistPicks.set(c.artistKey, (artistPicks.get(c.artistKey) ?? 0) + 1)
    albumPicks.set(c.albumKey, (albumPicks.get(c.albumKey) ?? 0) + 1)
    picks.push({ song: c.song, score: Math.round(c.score * 1000) / 1000, reason: c.reason, bpm: c.bpm })
  }
  return { profile, picks, enoughSignal: true }
}

// ── Library catalogue from the music server ──

const CATALOG_FRESH_MS = 30 * 60_000
const PAGE = 500
const PARALLEL_PAGES = 4

type CatalogEntry = { at: number; songs: CatalogSong[]; loading: Promise<CatalogSong[]> | null }
const catalogs = new Map<string, CatalogEntry>()

function subsonicAuth(cfg: ServerConfigStored): Record<string, string> {
  if (cfg.legacyAuth) {
    return { u: cfg.username, p: `enc:${Buffer.from(cfg.password).toString('hex')}` }
  }
  const s = randomBytes(6).toString('hex')
  return { u: cfg.username, t: createHash('md5').update(cfg.password + s).digest('hex'), s }
}

async function searchPage(up: Upstream, cfg: ServerConfigStored, offset: number) {
  const u = new URL(`${up.base}/rest/search3.view`)
  const params = {
    ...subsonicAuth(cfg),
    v: '1.16.1',
    c: 'Cirrus',
    f: 'json',
    // Navidrome lists everything for an empty quoted query
    query: '""',
    songCount: String(PAGE),
    songOffset: String(offset),
    albumCount: '0',
    artistCount: '0',
  }
  for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v)
  const res = await fetch(u, { headers: up.headers, signal: AbortSignal.timeout(30_000) })
  if (!res.ok) throw new Error(`Music server returned ${res.status}`)
  const body = (await res.json()) as {
    'subsonic-response'?: {
      status?: string
      error?: { message?: string }
      searchResult3?: { song?: CatalogSong[] }
    }
  }
  const r = body['subsonic-response']
  if (r?.status !== 'ok') throw new Error(r?.error?.message || 'Library search failed')
  return r.searchResult3?.song ?? []
}

async function fetchCatalog(up: Upstream, cfg: ServerConfigStored): Promise<CatalogSong[]> {
  const songs: CatalogSong[] = []
  for (let offset = 0; ; offset += PAGE * PARALLEL_PAGES) {
    const pages = await Promise.all(
      Array.from({ length: PARALLEL_PAGES }, (_, i) => searchPage(up, cfg, offset + i * PAGE)),
    )
    for (const p of pages) songs.push(...p)
    if (pages.some((p) => p.length < PAGE)) break
  }
  const seen = new Set<string>()
  return songs.filter((s) => s?.id && !seen.has(s.id) && seen.add(s.id))
}

/** Cached library; a stale copy is served while a fresh one loads */
async function catalogFor(
  key: string,
  up: Upstream,
  cfg: ServerConfigStored,
  force: boolean,
): Promise<CatalogSong[]> {
  let entry = catalogs.get(key)
  const load = () => {
    const e = entry ?? { at: 0, songs: [], loading: null }
    catalogs.set(key, e)
    e.loading ??= fetchCatalog(up, cfg)
      .then((songs) => {
        e.songs = songs
        e.at = Date.now()
        return songs
      })
      .finally(() => {
        e.loading = null
      })
    entry = e
    return e.loading
  }
  if (!entry?.songs.length) return load()
  if (force || Date.now() - entry.at > CATALOG_FRESH_MS) {
    const pending = load()
    if (force) return pending
    pending.catch(() => {})
  }
  return entry.songs
}

/**
 * Ratings saved from Cirrus land in the cached catalogue straight away; ones made
 * in other clients arrive with the next background refresh.
 */
function patchRating(userId: string, songId: string, rating: number) {
  for (const [key, entry] of catalogs) {
    if (!key.startsWith(`${userId}|`)) continue
    const i = entry.songs.findIndex((s) => s.id === songId)
    if (i < 0) continue
    const next: CatalogSong = { ...entry.songs[i], userRating: rating }
    if (!rating) delete next.userRating
    entry.songs[i] = next
  }
}

/** Fingerprint what the taste profile learns from first, then the rest of the library */
function soundQueue(catalog: CatalogSong[], plays: Map<string, SongPlays>): SoundJobItem[] {
  const rank = (s: CatalogSong) =>
    (s.userRating ?? 0) * 1000 + (s.starred ? 500 : 0) + Math.min(499, plays.get(s.id)?.plays ?? 0)
  return catalog
    .map((s) => ({ s, r: rank(s) }))
    .sort((a, b) => b.r - a.r)
    .map(({ s }) => ({ id: s.id, duration: s.duration }))
}

// ── Routes ──

type Deps = {
  authUser: (req: FastifyRequest) => UserRecord | null
  serverConfig: (user: UserRecord) => ServerConfigStored | null
  resolveUpstream: (cfg: ServerConfigStored) => Promise<Upstream>
}

export function registerRecommendRoutes(app: FastifyInstance, deps: Deps) {
  app.get('/api/recommendations', async (req, reply) => {
    const user = deps.authUser(req)
    if (!user) return reply.code(401).send({ error: 'Unauthorized' })
    const cfg = deps.serverConfig(user)
    if (!cfg) return reply.code(400).send({ error: 'Connect a music server first' })
    if (cfg.kind === 'local') {
      return reply.code(501).send({ error: 'Recommendations need a Navidrome server' })
    }
    const q = z
      .object({
        count: z.coerce.number().int().min(1).max(200).default(40),
        refresh: z.enum(['0', '1']).optional(),
      })
      .parse(req.query)

    const up = await deps.resolveUpstream(cfg)
    const key = `${user.id}|${cfg.url}|${cfg.username}`
    let catalog: CatalogSong[]
    try {
      catalog = await catalogFor(key, up, cfg, q.refresh === '1')
    } catch (err) {
      return reply.code(502).send({ error: err instanceof Error ? err.message : String(err) })
    }
    const plays = songPlays(catalog, playsByTrack(user.id))
    const soundKey = cfg.url.replace(/\/+$/, '')
    ensureSoundIndex(soundKey, up, cfg, soundQueue(catalog, plays))
    const { profile, picks, enoughSignal } = recommend(catalog, {
      count: q.count,
      plays,
      sound: soundFeatures(soundKey),
    })
    return {
      status: enoughSignal ? 'ok' : 'needsRatings',
      songs: picks.map((p) => p.song),
      reasons: Object.fromEntries(picks.map((p) => [p.song.id, p.reason])),
      bpm: Object.fromEntries(picks.filter((p) => p.bpm).map((p) => [p.song.id, Math.round(p.bpm!)])),
      profile: { ...profile, librarySize: catalog.length },
      analysis: soundIndexStatus(soundKey, catalog.length),
      generatedAt: Date.now(),
    }
  })

  app.post('/api/recommendations/rating', async (req, reply) => {
    const user = deps.authUser(req)
    if (!user) return reply.code(401).send({ error: 'Unauthorized' })
    const parsed = z
      .object({ songId: z.string().min(1).max(200), rating: z.number().int().min(0).max(5) })
      .safeParse(req.body)
    if (!parsed.success) return reply.code(400).send({ error: 'Invalid rating' })
    patchRating(user.id, parsed.data.songId, parsed.data.rating)
    return { status: 'ok' }
  })
}
