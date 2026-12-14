/**
 * Recommendation mixes — named scorers over one taste profile.
 *
 * Ratings mean:
 *   5★ amazing · 4★ wouldn't skip · 3★ good, but not something you want to hear
 *   1–2★ dislike
 * Every rated, loved or often-played song feeds a taste profile over its
 * artists, album, genres, moods and decade, plus how it sounds (tempo, rhythm,
 * energy, timbre — see sound.ts). Mixes share that profile but filter and weight
 * candidates differently (familiar For you, unknown Discover, stale Rediscover,
 * cluster Daily Mixes, curated Mood mixes).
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
/** Discover: skip songs you've already absorbed */
const DISCOVER_MAX_PLAYS = 2
/** Rediscover: last play older than this (or never) */
const STALE_DAYS = 90
const JITTER = 0.06
/** Intros, skits and interludes ride their album's score but aren't songs to recommend */
const MIN_DURATION_S = 60
/** Repeat picks from one artist / album are worth this much less each time */
const ARTIST_REPEAT_DECAY = 0.7
const ALBUM_REPEAT_DECAY = 0.5
/** Each alt version already picked makes the next one worth this much less */
const ALT_REPEAT_DECAY = 0.55
/** Same song under a different version tag (single vs album) is almost never useful twice */
const TRACK_REPEAT_DECAY = 0.15
/** Pseudo-count of "rated like your studio cuts" behind the alt-version preference */
const ALT_PRIOR = 20

const REMIX_WORD = /\b(?:re-?mix|rmx|bootleg|rework|re-?edit|mash-?up)\b/i
/** Live / acoustic / instrumental / novelty editions — not the studio cut */
const ALT_WORD =
  /\b(?:live|unplugged|acoustic|instrumental|karaoke|sped\s*up|slowed|8d|nightcore|piano|orchestral|symphonic)\b/i
/** "flip", "VIP" and "… mix" only count inside a version tag: (…), […] or after " - " */
const VERSION_TAG = /[([]([^)\]]*)[)\]]|\s[-–]\s(.*)$/g
const TAG_REMIX = /\b(?:flip|vip)\b|\bmix\b/i
const TAG_KEEP = /\b(?:original|radio|album|single|clean|explicit|main)\s+mix\b/i
const TAG_ALT =
  /\b(?:live|unplugged|acoustic|instrumental|session|piano|orchestral|symphonic|mtv|bbc|cover)\b/i

export function isRemix(title: string) {
  if (REMIX_WORD.test(title)) return true
  for (const m of title.matchAll(VERSION_TAG)) {
    const tag = m[1] ?? m[2] ?? ''
    if (TAG_REMIX.test(tag) && !TAG_KEEP.test(tag)) return true
  }
  return false
}

/** Remix, live, acoustic, instrumental, 8D — anything that isn't the studio recording */
export function isAltVersion(title: string) {
  if (isRemix(title) || ALT_WORD.test(title)) return true
  for (const m of title.matchAll(VERSION_TAG)) {
    const tag = m[1] ?? m[2] ?? ''
    if (TAG_ALT.test(tag)) return true
  }
  return false
}

/**
 * How much to hold alt versions back: none if you rate them as well as studio cuts,
 * up to 0.75 if you rarely like them. They inherit their artist's score, so without
 * this a well-liked artist floods For you with remixes and live takes.
 */
function altPenaltyFor(liked: { alt: [number, number]; studio: [number, number] }) {
  const [studioLiked, studioRated] = liked.studio
  if (studioRated < 10) return 0.25
  const base = studioLiked / studioRated
  const [aLiked, aRated] = liked.alt
  if (aRated < 5) return 0.25
  const share = (aLiked + ALT_PRIOR * base) / (aRated + ALT_PRIOR)
  const ratio = base > 0 ? share / base : 1
  return Math.max(0, Math.min(0.75, 0.15 + 1.3 * (1 - ratio)))
}

const VARIOUS = new Set(['various artists', 'various', 'va'])

function artistKeysOf(s: CatalogSong): string[] {
  const names = [
    s.displayArtist,
    s.artist,
    ...(s.artists ?? []).map((a) => a.name),
    ...(s.albumArtists ?? []).map((a) => a.name),
  ]
  const out = new Set<string>()
  for (const n of names) {
    if (!n) continue
    const k = normKey(n)
    if (k && !VARIOUS.has(k)) out.add(k)
  }
  return [...out]
}

/** `artist|titleCore` keys — singles, remasters and remixes of the same song share these */
function trackKeysOf(s: CatalogSong): string[] {
  const core = titleCore(s.title || '')
  if (!core) return []
  return artistKeysOf(s).map((a) => `${a}|${core}`)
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
  /**
   * Score taken off unproven alt versions (remix / live / acoustic), learned from
   * how you rate them. Also gates recommending alts you haven't played.
   */
  remixPenalty: number
}

export interface Recommendation {
  song: CatalogSong
  score: number
  reason: string
  bpm?: number
}

export type SongPlays = { plays: number; last: number }

/** Named auto-playlist flavours sharing one taste profile */
export type MixId = 'forYou' | 'discover' | 'rediscover'

export type MixProfile = {
  id: MixId
  /** Play-count bias: familiar boosts often-played; fresh wants unknowns */
  familiarity: 'any' | 'familiar' | 'fresh'
  /** stale = only songs not heard in STALE_DAYS */
  recency: 'any' | 'stale'
  /** Rediscover may surface songs you've already rated */
  ratedOk: boolean
  /** Discover: skip artists you already rate highly */
  requireUnheardArtist: boolean
  /** Multipliers on FEATURE_WEIGHT */
  featureScale: Partial<Record<FeatureKind, number>>
  soundScale: number
}

export const MIX_PROFILES: Record<MixId, MixProfile> = {
  forYou: {
    id: 'forYou',
    familiarity: 'familiar',
    recency: 'any',
    ratedOk: false,
    requireUnheardArtist: false,
    featureScale: {},
    soundScale: 1,
  },
  discover: {
    id: 'discover',
    familiarity: 'fresh',
    recency: 'any',
    ratedOk: false,
    requireUnheardArtist: true,
    featureScale: { artist: 0.35, album: 0.4, genre: 1.35, mood: 1.25, decade: 1 },
    soundScale: 1.4,
  },
  rediscover: {
    id: 'rediscover',
    familiarity: 'familiar',
    recency: 'stale',
    ratedOk: true,
    requireUnheardArtist: false,
    featureScale: { artist: 1.1, album: 1, genre: 0.8, mood: 0.8, decade: 1.2 },
    soundScale: 0.7,
  },
}

export interface DailyMix {
  id: string
  title: string
  subtitle: string
  picks: Recommendation[]
}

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
  // Full-library distance sort is O(n·k); sample on big indexes — percentiles stay stable
  const MAX = 6_000
  const sample =
    points.length <= MAX
      ? points
      : (() => {
          const step = points.length / MAX
          const out: SoundPoint[] = new Array(MAX)
          for (let i = 0; i < MAX; i++) out[i] = points[Math.floor(i * step)]!
          return out
        })()
  const ds = new Float64Array(sample.length)
  sample.forEach((p, i) => (ds[i] = nearestCluster(p, clusters).d))
  ds.sort()
  const near = percentile(ds, 0.05)
  const typical = percentile(ds, 0.5)
  return (d: number) => (typical > near ? Math.max(0, Math.min(1, (typical - d) / (typical - near))) : 0)
}

function median(xs: number[]) {
  const s = [...xs].sort((a, b) => a - b)
  return s[Math.floor(s.length / 2)] ?? 0
}

function soundReason(
  c: Cluster,
  energyZ: number,
  pulseZ: number,
  song?: CatalogSong,
): string {
  const liked = c.five + c.four
  const who =
    c.five >= 2 && c.five >= c.four
      ? `${c.five} of your 5★ songs`
      : liked
        ? `${plural(liked, 'song')} you rated 4★+`
        : c.plays
          ? 'songs you play a lot'
          : "songs you've loved"
  // Prefer what’s on the track (genre/mood) over generic energy tags
  const flavor =
    (song && (songGenreLabels(song)[0] || song.moods?.[0]?.trim())) || undefined
  const traits: string[] = []
  if (flavor) traits.push(flavor)
  else {
    traits.push(`~${Math.round(median(c.bpms))} BPM`)
    if (energyZ > 0.5) traits.push('high-energy')
    else if (energyZ < -0.5) traits.push('mellow')
    if (pulseZ > 0.5) traits.push('driving beat')
    else if (pulseZ < -0.7) traits.push('loose rhythm')
  }
  return `Sounds like ${who} · ${traits.join(', ')}`
}

function featureWeight(mix: MixProfile, kind: FeatureKind) {
  return FEATURE_WEIGHT[kind] * (mix.featureScale[kind] ?? 1)
}

function daySeed(now: number) {
  const d = new Date(now * 1000)
  return d.getUTCFullYear() * 10_000 + (d.getUTCMonth() + 1) * 100 + d.getUTCDate()
}

function clusterVibe(c: Cluster): string[] {
  const traits: string[] = []
  const ez = timbreZ(c, ENERGY_DIM)
  const pz = timbreZ(c, PULSE_DIM)
  if (ez > 0.5) traits.push('high-energy')
  else if (ez < -0.5) traits.push('mellow')
  if (pz > 0.5) traits.push('driving')
  else if (pz < -0.7) traits.push('laid-back')
  return traits
}

function clusterSubtitle(c: Cluster): string {
  const traits = [`~${Math.round(median(c.bpms))} BPM`, ...clusterVibe(c)]
  if (traits.length === 1 && traits[0]!.startsWith('~')) {
    // Keep a readable fallback when the lane has no strong vibe tag
    return traits[0]!
  }
  return traits.join(' · ')
}

/** Rank string labels by how often they appear in the mix. */
function topLabels(labels: Iterable<string>, n: number): string[] {
  const counts = new Map<string, number>()
  for (const raw of labels) {
    const label = raw.trim()
    if (!label || VARIOUS.has(normKey(label))) continue
    counts.set(label, (counts.get(label) ?? 0) + 1)
  }
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, n)
    .map(([k]) => k)
}

function songArtistLabel(s: CatalogSong): string {
  return (s.displayArtist || s.artist || s.artists?.[0]?.name || '').trim()
}

function songGenreLabels(s: CatalogSong): string[] {
  if (s.genres?.length) return s.genres.map((g) => g.name).filter(Boolean)
  return s.genre ? [s.genre] : []
}

/**
 * Card blurb for a Daily Mix — who/what is in the lane, not just BPM/energy tags.
 * e.g. "Post Malone, Sheppard + more · dance pop"
 */
function dailyMixSubtitle(c: Cluster, picks: Recommendation[]): string {
  const artists = topLabels(
    picks.map((p) => songArtistLabel(p.song)),
    3,
  )
  const genres = topLabels(
    picks.flatMap((p) => songGenreLabels(p.song)),
    2,
  )
  const moods = topLabels(
    picks.flatMap((p) => p.song.moods ?? []),
    1,
  )

  const parts: string[] = []
  if (artists.length >= 2) {
    const more = artists.length > 2 || picks.length > artists.length
    parts.push(`${artists[0]}, ${artists[1]}${more ? ' + more' : ''}`)
  } else if (artists.length === 1) {
    parts.push(artists[0]!)
  }

  const flavor = genres[0] || moods[0]
  if (flavor) {
    const already = parts.some((p) => p.toLowerCase().includes(flavor.toLowerCase()))
    if (!already) parts.push(flavor)
  } else {
    // No tags on the library — fall back to one short vibe word
    const vibe = clusterVibe(c)[0]
    if (vibe) parts.push(vibe)
  }

  return parts.length ? parts.join(' · ') : clusterSubtitle(c)
}

function staleReason(last: number, now: number, rating: number): string {
  if (!last) {
    return rating >= 4 ? `You rated this ${rating}★ · not played in a while` : 'Not played in a while'
  }
  const days = Math.floor((now - last) / 86_400)
  const when =
    days >= 365 ? `${Math.floor(days / 365)}y ago` : days >= 30 ? `${Math.floor(days / 30)}mo ago` : `${days}d ago`
  if (rating >= 5) return `You rated this 5★ · last played ${when}`
  if (rating >= 4) return `You rated this 4★ · last played ${when}`
  return `Last played ${when}`
}

type RecOpts = {
  count: number
  mix?: MixId
  now?: number
  jitter?: number
  plays?: Map<string, SongPlays>
  sound?: Map<string, SoundFeatures | null>
  /** Daily Mix: only boost / prefer this liked sound cluster */
  cluster?: Cluster
  /** Override RNG for day-stable Daily Mixes */
  rng?: () => number
  /**
   * Mood mixes: allow already-rated songs into a forYou-style pool
   * (caller enforces a max share of rated picks).
   */
  includeRated?: boolean
}

export function recommend(
  catalog: CatalogSong[],
  opts: RecOpts,
): { profile: TasteProfile; picks: Recommendation[]; enoughSignal: boolean; likedClusters: Cluster[] } {
  const mix = MIX_PROFILES[opts.mix ?? 'forYou']
  const now = opts.now ?? Math.floor(Date.now() / 1000)
  const jitter = opts.jitter ?? JITTER
  const rnd = opts.rng ?? Math.random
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
  const alts = new Set<string>()
  /** Already-rated songs, keyed artist|titleCore — blocks singles/remasters/remixes of the same track */
  const ratedTracks = new Set<string>()
  const likedByVersion = { alt: [0, 0] as [number, number], studio: [0, 0] as [number, number] }
  /** Artists with enough 4★+ that Discover should look elsewhere */
  const familiarArtists = new Set<string>()

  for (const s of catalog) {
    const r = s.userRating ?? 0
    const alt = isAltVersion(s.title || '')
    if (alt) alts.add(s.id)
    if (r >= 1) {
      for (const k of trackKeysOf(s)) ratedTracks.add(k)
      const t = likedByVersion[alt ? 'alt' : 'studio']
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

  for (const [key, st] of stats) {
    if (st.kind === 'artist' && st.five + st.four >= 2) familiarArtists.add(key)
  }

  const altPenalty = altPenaltyFor(likedByVersion)
  profile.remixPenalty = Math.round(altPenalty * 100) / 100
  /**
   * When you dislike alt versions, only recommend ones you've already played.
   * When the dislike is strong (you rate remixes/live ~½ as often as studio cuts),
   * drop alts from mixes entirely — they were drowning out studio songs.
   */
  const skipAlts = altPenalty >= 0.55
  const altPlayMin = skipAlts ? Infinity : altPenalty >= 0.35 ? PLAYS_MIN : 0
  const explicit = profile.fiveStar + profile.fourStar + profile.loved
  if (explicit + profile.oftenPlayed < MIN_POSITIVE) {
    return { profile, picks: [], enoughSignal: false, likedClusters: [] }
  }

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
  const targetCluster = opts.cluster ?? null
  // Precompute once — never call affinityScale inside the per-song loop
  const targetScale = targetCluster ? affinityScale(allPoints, [targetCluster]) : null

  type Part = { contribution: number; reason: () => string }
  type Scored = Recommendation & {
    artistKey: string
    albumKey: string
    trackKey: string
    alt: boolean
  }
  const includeRated = !!opts.includeRated
  const scored: Scored[] = []
  for (const s of catalog) {
    const rating = s.userRating ?? 0
    if (!mix.ratedOk && !includeRated && rating > 0) continue
    if (mix.ratedOk) {
      // Rediscover: favourites (or heavily played) you haven't hit lately
      const pl = playsOf.get(s.id)
      const plays = pl?.plays ?? 0
      const last = pl?.last ?? 0
      const likedSong = rating >= 4 || !!s.starred || plays >= 5
      if (!likedSong) continue
      if (last && now - last < STALE_DAYS * 86_400) continue
      if (rating > 0 && rating < 4 && !s.starred && plays < 5) continue
    }
    if (s.duration != null && s.duration > 0 && s.duration < MIN_DURATION_S) continue
    // Already rated this song under another version (skip for rediscover of that id itself)
    if (!mix.ratedOk && !includeRated && trackKeysOf(s).some((k) => ratedTracks.has(k))) continue
    // Mood pool: keep the rated cut itself; still skip unrated alt versions of rated tracks
    if (includeRated && rating === 0 && trackKeysOf(s).some((k) => ratedTracks.has(k))) continue
    if (mix.ratedOk && rating === 0 && trackKeysOf(s).some((k) => ratedTracks.has(k))) continue

    const pl = playsOf.get(s.id)
    const plays = pl?.plays ?? 0
    const alt = alts.has(s.id)
    if (alt && plays < altPlayMin) continue

    if (mix.familiarity === 'fresh' && plays > DISCOVER_MAX_PLAYS) continue

    let primaryArtist = ''
    const feats = featuresOf(s)
    for (const f of feats) {
      if (f.kind === 'artist' && !primaryArtist) primaryArtist = f.key
    }
    if (mix.requireUnheardArtist && primaryArtist && familiarArtists.has(primaryArtist)) continue

    // Leave this song's own signal out, so often-played / mood-rated songs aren't scored by themselves
    const own = mix.ratedOk && rating > 0 ? null : signals.get(s.id)
    const byKind = new Map<FeatureKind, number[]>()
    let best: Part | null = null
    for (const f of feats) {
      const st = stats.get(f.key)
      if (!st) continue
      const n = st.n - (own ? 1 : 0)
      if (n <= 0) continue
      const v = (st.sum - (own?.u ?? 0)) / (n + SHRINK)
      const list = byKind.get(f.kind) ?? []
      list.push(v)
      byKind.set(f.kind, list)
      const contribution = v * featureWeight(mix, f.kind)
      if (contribution > 0 && (!best || contribution > best.contribution)) {
        const counts = own?.tag ? { ...st, [own.tag]: st[own.tag] - 1 } : st
        best = { contribution, reason: () => reasonFor(counts) }
      }
    }

    let score = 0
    for (const [kind, vals] of byKind) {
      score += featureWeight(mix, kind) * (Math.max(0, ...vals) + Math.min(0, ...vals))
    }

    const soundW = SOUND_WEIGHT * mix.soundScale
    const p = points.get(s.id)
    if (p && likedScale) {
      const near = targetCluster
        ? { cluster: targetCluster, d: Math.sqrt(dist2(p, targetCluster)) }
        : nearestCluster(p, liked)
      if (near.cluster) {
        let sound =
          (targetScale ? targetScale(near.d) : likedScale(near.d)) *
          Math.min(1, near.cluster.weight / 2)
        if (dislikedScale && !targetCluster) {
          const bad = nearestCluster(p, disliked)
          if (bad.d < near.d) {
            sound -= SOUND_NEGATIVE_SHARE * dislikedScale(bad.d) * Math.min(1, bad.cluster!.weight / 2)
          }
        }
        // Daily Mix: hard prefer the target cluster
        if (targetCluster && likedScale) sound = Math.max(sound, likedScale(near.d) * 0.5)
        score += soundW * sound
        const contribution = soundW * sound
        if (contribution > 0 && (!best || contribution > best.contribution)) {
          const c = near.cluster
          best = {
            contribution,
            reason: () =>
              targetCluster
                ? `Your ${clusterSubtitle(c)} lane`
                : soundReason(c, timbreZ(c, ENERGY_DIM), timbreZ(c, PULSE_DIM), s),
          }
        }
      }
    } else if (targetCluster) {
      // Daily Mix needs a fingerprint to stay in-lane
      continue
    }

    if (mix.familiarity === 'familiar' && plays >= PLAYS_MIN && !s.starred && rating === 0) {
      const bonus = playsBonus(plays)
      score += bonus
      if (!best || bonus > best.contribution) {
        best = { contribution: bonus, reason: () => `Played ${plays} times but never rated` }
      }
    }
    if (mix.familiarity === 'fresh' && !plays) score += UNPLAYED_BONUS * 3
    else if (!plays && mix.recency !== 'stale') score += UNPLAYED_BONUS

    if (mix.ratedOk && (rating >= 4 || s.starred)) {
      const u = rating >= 1 ? RATING_UTILITY[rating] ?? LOVED_UTILITY : LOVED_UTILITY
      score += u * 0.85
      const last = pl?.last ?? 0
      best = {
        contribution: u,
        reason: () => staleReason(last, now, rating),
      }
    }

    if (!best) continue

    if (mix.recency !== 'stale' && pl?.last && now - pl.last < RECENT_PLAY_DAYS * 86_400) {
      score -= RECENT_PLAY_PENALTY
    }
    if (alt) score -= altPenalty * 0.35
    score += rnd() * jitter
    if (score < MIN_SCORE) continue

    const trackKey = trackKeysOf(s)[0] || `song:${s.id}`
    scored.push({
      song: s,
      score,
      reason: best.reason(),
      bpm: opts.sound?.get(s.id)?.bpm,
      alt,
      artistKey: primaryArtist || `song:${s.id}`,
      albumKey: s.albumId || `song:${s.id}`,
      trackKey,
    })
  }

  scored.sort((a, b) => b.score - a.score)
  const pool = scored.slice(0, Math.max(400, opts.count * 10))
  const artistPicks = new Map<string, number>()
  const albumPicks = new Map<string, number>()
  const trackPicks = new Map<string, number>()
  const picks: Recommendation[] = []
  let altPicks = 0
  while (picks.length < opts.count && pool.length) {
    let bestIdx = 0
    let bestVal = -Infinity
    for (let i = 0; i < pool.length; i++) {
      const c = pool[i]
      const val =
        c.score *
        ARTIST_REPEAT_DECAY ** (artistPicks.get(c.artistKey) ?? 0) *
        ALBUM_REPEAT_DECAY ** (albumPicks.get(c.albumKey) ?? 0) *
        TRACK_REPEAT_DECAY ** (trackPicks.get(c.trackKey) ?? 0) *
        (c.alt && altPenalty > 0 ? ALT_REPEAT_DECAY ** altPicks : 1)
      if (val > bestVal) {
        bestVal = val
        bestIdx = i
      }
    }
    const [c] = pool.splice(bestIdx, 1)
    if (c.alt) altPicks++
    artistPicks.set(c.artistKey, (artistPicks.get(c.artistKey) ?? 0) + 1)
    albumPicks.set(c.albumKey, (albumPicks.get(c.albumKey) ?? 0) + 1)
    trackPicks.set(c.trackKey, (trackPicks.get(c.trackKey) ?? 0) + 1)
    picks.push({ song: c.song, score: Math.round(c.score * 1000) / 1000, reason: c.reason, bpm: c.bpm })
  }
  return { profile, picks, enoughSignal: true, likedClusters: liked }
}

/**
 * Spotify-style Daily Mixes — one playlist per liked sound cluster, sticky for the UTC day.
 * One forYou pass (clusters + pool), then bucket picks into taste lanes.
 */
export function dailyMixes(
  catalog: CatalogSong[],
  opts: Omit<RecOpts, 'mix' | 'cluster' | 'count'> & { count?: number; maxMixes?: number },
): { profile: TasteProfile; mixes: DailyMix[]; enoughSignal: boolean } {
  const count = opts.count ?? 30
  const maxMixes = opts.maxMixes ?? 5
  const now = opts.now ?? Math.floor(Date.now() / 1000)
  const seed = daySeed(now)
  const rng = mulberry32(seed)

  // Enough songs to fill ~maxMixes lanes without a second full-library score pass
  const pool = recommend(catalog, {
    ...opts,
    mix: 'forYou',
    count: Math.min(180, Math.max(count * 2, count * maxMixes)),
    now,
    jitter: 0.02,
    rng,
  })
  if (!pool.enoughSignal || pool.likedClusters.length < 2) {
    return { profile: pool.profile, mixes: [], enoughSignal: pool.enoughSignal }
  }

  const ordered = [...pool.likedClusters].sort((a, b) => b.weight - a.weight)
  const top = ordered.slice(0, Math.min(maxMixes + 2, ordered.length))
  for (let i = top.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1))
    ;[top[i], top[j]] = [top[j], top[i]]
  }
  const chosen = top.slice(0, Math.min(maxMixes, top.length))
  const buckets: Recommendation[][] = chosen.map(() => [])

  const sound = opts.sound
  const points = sound ? soundPoints(catalog, sound) : new Map<string, SoundPoint>()
  for (const p of pool.picks) {
    const pt = points.get(p.song.id)
    if (!pt) continue
    let bestI = 0
    let bestD = Infinity
    for (let i = 0; i < chosen.length; i++) {
      const d = dist2(pt, chosen[i])
      if (d < bestD) {
        bestD = d
        bestI = i
      }
    }
    buckets[bestI].push({
      ...p,
      reason: `Your ${clusterSubtitle(chosen[bestI]!)} lane`,
    })
  }

  const mixes: DailyMix[] = []
  for (let i = 0; i < chosen.length; i++) {
    const picks = buckets[i]!.slice(0, count)
    if (picks.length < 8) continue
    const subtitle = dailyMixSubtitle(chosen[i]!, picks)
    const head = subtitle.split(' · ')[0] || subtitle
    mixes.push({
      id: `daily-${i + 1}`,
      title: `Daily Mix ${i + 1}`,
      subtitle,
      picks: picks.map((p) => ({
        ...p,
        // Replace generic "Your high-energy lane" with who this mix is for
        reason: p.reason.startsWith('Your ') ? `Fits ${head}` : p.reason,
      })),
    })
  }
  return { profile: pool.profile, mixes, enoughSignal: true }
}

// ── Mood mixes (curated vibes × taste) ──

type SoftRange = { lo: number; hi: number; soft?: number }

type MoodRecipe = {
  id: string
  title: string
  blurb: string
  bpm?: SoftRange
  /** Absolute SoundFeatures.energy (dBFS — louder is less negative) */
  energy?: SoftRange
  pulse?: SoftRange
  brightness?: SoftRange
  bass?: SoftRange
  /** Matched against moods + genres (case-insensitive substring) */
  tags: string[]
}

/** Soft trapezoid membership: 1 inside [lo,hi], falls to 0 over `soft` outside. */
function rangeFit(v: number, r: SoftRange): number {
  const soft = r.soft ?? Math.max(4, (r.hi - r.lo) * 0.35)
  if (v >= r.lo && v <= r.hi) return 1
  if (v < r.lo) return Math.max(0, 1 - (r.lo - v) / soft)
  return Math.max(0, 1 - (v - r.hi) / soft)
}

export const MOOD_RECIPES: MoodRecipe[] = [
  {
    id: 'happy',
    title: 'Happy',
    blurb: 'Bright and upbeat',
    bpm: { lo: 100, hi: 140, soft: 18 },
    energy: { lo: -18, hi: -4, soft: 8 },
    pulse: { lo: 0.35, hi: 1, soft: 0.25 },
    brightness: { lo: 9.5, hi: 14, soft: 1.5 },
    tags: ['happy', 'upbeat', 'joyful', 'cheerful', 'feel good', 'feel-good', 'positive'],
  },
  {
    id: 'sad',
    title: 'Sad',
    blurb: 'Melancholy and soft',
    bpm: { lo: 55, hi: 95, soft: 16 },
    energy: { lo: -28, hi: -14, soft: 8 },
    pulse: { lo: 0, hi: 0.55, soft: 0.25 },
    brightness: { lo: 6, hi: 10.5, soft: 1.5 },
    tags: ['sad', 'melancholy', 'melancholic', 'heartbreak', 'ballad', 'blue', 'sorrow'],
  },
  {
    id: 'workout',
    title: 'Workout',
    blurb: 'High energy push',
    bpm: { lo: 118, hi: 165, soft: 16 },
    energy: { lo: -16, hi: -2, soft: 7 },
    pulse: { lo: 0.45, hi: 1, soft: 0.2 },
    tags: ['workout', 'gym', 'running', 'fitness', 'motivational', 'training'],
  },
  {
    id: 'picnic',
    title: 'Picnic',
    blurb: 'Easy afternoon sun',
    bpm: { lo: 85, hi: 120, soft: 16 },
    energy: { lo: -22, hi: -10, soft: 7 },
    pulse: { lo: 0.2, hi: 0.7, soft: 0.25 },
    brightness: { lo: 8.5, hi: 12.5, soft: 1.5 },
    tags: ['acoustic', 'folk', 'sunshine', 'summer', 'easy listening', 'indie folk'],
  },
  {
    id: 'coastalDrive',
    title: 'Coastal drive',
    blurb: 'Windows down, salt air',
    bpm: { lo: 92, hi: 128, soft: 16 },
    energy: { lo: -20, hi: -8, soft: 7 },
    brightness: { lo: 9, hi: 13, soft: 1.5 },
    bass: { lo: 0.15, hi: 0.55, soft: 0.2 },
    tags: ['surf', 'tropical', 'summer', 'indie', 'chillwave', 'road trip', 'beach'],
  },
  {
    id: 'lateNightDrive',
    title: 'Late night drive',
    blurb: 'Highway glow after dark',
    bpm: { lo: 75, hi: 115, soft: 16 },
    energy: { lo: -26, hi: -12, soft: 7 },
    brightness: { lo: 6.5, hi: 10.5, soft: 1.5 },
    pulse: { lo: 0.15, hi: 0.65, soft: 0.25 },
    tags: ['night', 'nocturnal', 'dark', 'dreamy', 'atmospheric', 'synthwave', 'late night'],
  },
  {
    id: 'campfire',
    title: 'Campfire',
    blurb: 'Acoustic and close',
    bpm: { lo: 65, hi: 110, soft: 16 },
    energy: { lo: -26, hi: -12, soft: 7 },
    pulse: { lo: 0.1, hi: 0.55, soft: 0.25 },
    brightness: { lo: 7, hi: 11, soft: 1.5 },
    tags: ['acoustic', 'folk', 'campfire', 'singer-songwriter', 'country', 'americana', 'unplugged'],
  },
  {
    id: 'focus',
    title: 'Focus',
    blurb: 'Steady and clear-headed',
    bpm: { lo: 70, hi: 115, soft: 16 },
    energy: { lo: -24, hi: -10, soft: 7 },
    pulse: { lo: 0.2, hi: 0.75, soft: 0.25 },
    tags: ['instrumental', 'ambient', 'study', 'focus', 'classical', 'minimal', 'concentration'],
  },
  {
    id: 'party',
    title: 'Party',
    blurb: 'Dance-floor energy',
    bpm: { lo: 112, hi: 140, soft: 14 },
    energy: { lo: -15, hi: -2, soft: 7 },
    pulse: { lo: 0.5, hi: 1, soft: 0.2 },
    bass: { lo: 0.3, hi: 0.85, soft: 0.2 },
    tags: ['party', 'dance', 'club', 'disco', 'edm', 'house', 'celebration'],
  },
  {
    id: 'chill',
    title: 'Chill',
    blurb: 'Low-key unwind',
    bpm: { lo: 65, hi: 105, soft: 16 },
    energy: { lo: -28, hi: -12, soft: 7 },
    pulse: { lo: 0.05, hi: 0.55, soft: 0.25 },
    tags: ['chill', 'lo-fi', 'lofi', 'relax', 'downtempo', 'mellow', 'calm'],
  },
]

const MOOD_MIN_PICKS = 8
const MOOD_FIT_FLOOR = 0.28
/**
 * 4★/5★ songs may fill up to this share of a mood mix (0–60%).
 * 3★ songs are free — liked enough for specialised vibes, not your core rotation.
 */
const MOOD_MAX_RATED_SHARE = 0.6
const moodCountsTowardRatedCap = (rating: number) => rating >= 4

function songTagHaystack(s: CatalogSong): string {
  const parts = [
    ...(s.moods ?? []),
    ...songGenreLabels(s),
    s.genre ?? '',
  ]
  return parts.join(' | ').toLowerCase()
}

function tagFit(s: CatalogSong, tags: string[]): number {
  if (!tags.length) return 0
  const hay = songTagHaystack(s)
  if (!hay.trim()) return 0
  let hits = 0
  for (const t of tags) {
    if (hay.includes(t.toLowerCase())) hits++
  }
  if (!hits) return 0
  return Math.min(1, 0.45 + 0.2 * hits)
}

function soundMoodFit(f: SoundFeatures | null | undefined, recipe: MoodRecipe): number {
  if (!f || !(f.bpm > 0)) return 0
  const dims: number[] = []
  if (recipe.bpm) dims.push(rangeFit(f.bpm, recipe.bpm))
  if (recipe.energy) dims.push(rangeFit(f.energy, recipe.energy))
  if (recipe.pulse) dims.push(rangeFit(f.pulse, recipe.pulse))
  if (recipe.brightness) dims.push(rangeFit(f.brightness, recipe.brightness))
  if (recipe.bass) dims.push(rangeFit(f.bass, recipe.bass))
  if (!dims.length) return 0
  // Geometric mean so one bad dimension can't be ignored
  const logSum = dims.reduce((a, v) => a + Math.log(Math.max(0.02, v)), 0)
  return Math.exp(logSum / dims.length)
}

function moodFit(
  song: CatalogSong,
  recipe: MoodRecipe,
  sound: Map<string, SoundFeatures | null> | undefined,
): number {
  const soundPart = soundMoodFit(sound?.get(song.id), recipe)
  const tagPart = tagFit(song, recipe.tags)
  if (soundPart <= 0 && tagPart <= 0) return 0
  if (soundPart <= 0) return tagPart * 0.75
  if (tagPart <= 0) return soundPart
  return Math.min(1, 0.65 * soundPart + 0.45 * tagPart)
}

function moodMixSubtitle(recipe: MoodRecipe, picks: Recommendation[]): string {
  const artists = topLabels(
    picks.map((p) => songArtistLabel(p.song)),
    3,
  )
  const parts: string[] = []
  if (artists.length >= 2) {
    const more = artists.length > 2 || picks.length > artists.length
    parts.push(`${artists[0]}, ${artists[1]}${more ? ' + more' : ''}`)
  } else if (artists.length === 1) {
    parts.push(artists[0]!)
  }
  parts.push(recipe.blurb)
  return parts.join(' · ')
}

/**
 * Curated mood playlists gated by taste — forYou pool (+ optional rated) rescored by
 * sound/tag mood fit. 4★/5★ may fill 0–60% of each mix; 3★ vibe picks are uncapped.
 * Sticky for the UTC day via caller cache; omit moods with fewer than MOOD_MIN_PICKS.
 */
export function moodMixes(
  catalog: CatalogSong[],
  opts: Omit<RecOpts, 'mix' | 'cluster' | 'count'> & { count?: number },
): { profile: TasteProfile; mixes: DailyMix[]; enoughSignal: boolean } {
  const count = opts.count ?? 30
  const now = opts.now ?? Math.floor(Date.now() / 1000)
  const seed = daySeed(now)
  const rng = mulberry32(seed ^ 0x6d6f6f64) // "mood"
  const maxRated = Math.floor(count * MOOD_MAX_RATED_SHARE)

  const pool = recommend(catalog, {
    ...opts,
    mix: 'forYou',
    includeRated: true,
    count: Math.min(320, Math.max(count * 8, 150)),
    now,
    jitter: 0.02,
    rng,
  })
  if (!pool.enoughSignal) {
    return { profile: pool.profile, mixes: [], enoughSignal: false }
  }

  const mixes: DailyMix[] = []
  for (const recipe of MOOD_RECIPES) {
    type Scored = Recommendation & {
      artistKey: string
      albumKey: string
      trackKey: string
      rated: boolean
    }
    const scored: Scored[] = []
    for (const p of pool.picks) {
      const fit = moodFit(p.song, recipe, opts.sound)
      if (fit < MOOD_FIT_FLOOR) continue
      const score = p.score * (1 + fit)
      const rating = p.song.userRating ?? 0
      const rated = moodCountsTowardRatedCap(rating)
      const tagHit = tagFit(p.song, recipe.tags) > 0
      const reason =
        rating >= 4
          ? tagHit
            ? `${recipe.title} · ${rating}★ · tagged vibe`
            : `${recipe.title} · ${rating}★ · fits the mood`
          : rating === 3
            ? tagHit
              ? `${recipe.title} · 3★ vibe pick · tagged`
              : `${recipe.title} · 3★ vibe pick · fits the mood`
            : tagHit
              ? `${recipe.title} · tagged vibe · still in your taste`
              : `${recipe.title} · sounds like the mood · your taste`
      scored.push({
        song: p.song,
        score: Math.round(score * 1000) / 1000,
        reason,
        bpm: p.bpm,
        rated,
        artistKey: artistKeysOf(p.song)[0] || `song:${p.song.id}`,
        albumKey: p.song.albumId || `song:${p.song.id}`,
        trackKey: trackKeysOf(p.song)[0] || `song:${p.song.id}`,
      })
    }
    scored.sort((a, b) => b.score - a.score)

    const artistPicks = new Map<string, number>()
    const albumPicks = new Map<string, number>()
    const trackPicks = new Map<string, number>()
    const picks: Recommendation[] = []
    const work = scored.slice()
    let ratedPicked = 0
    while (picks.length < count && work.length) {
      let bestIdx = -1
      let bestVal = -Infinity
      for (let i = 0; i < work.length; i++) {
        const c = work[i]!
        if (c.rated && ratedPicked >= maxRated) continue
        const val =
          c.score *
          ARTIST_REPEAT_DECAY ** (artistPicks.get(c.artistKey) ?? 0) *
          ALBUM_REPEAT_DECAY ** (albumPicks.get(c.albumKey) ?? 0) *
          TRACK_REPEAT_DECAY ** (trackPicks.get(c.trackKey) ?? 0)
        if (val > bestVal) {
          bestVal = val
          bestIdx = i
        }
      }
      if (bestIdx < 0) break
      const [c] = work.splice(bestIdx, 1)
      if (c.rated) ratedPicked++
      artistPicks.set(c.artistKey, (artistPicks.get(c.artistKey) ?? 0) + 1)
      albumPicks.set(c.albumKey, (albumPicks.get(c.albumKey) ?? 0) + 1)
      trackPicks.set(c.trackKey, (trackPicks.get(c.trackKey) ?? 0) + 1)
      picks.push({ song: c.song, score: c.score, reason: c.reason, bpm: c.bpm })
    }

    if (picks.length < MOOD_MIN_PICKS) continue
    mixes.push({
      id: recipe.id,
      title: recipe.title,
      subtitle: moodMixSubtitle(recipe, picks),
      picks,
    })
  }

  return { profile: pool.profile, mixes, enoughSignal: true }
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

async function loadRecContext(
  deps: Deps,
  user: UserRecord,
  cfg: ServerConfigStored,
  refresh: boolean,
) {
  const up = await deps.resolveUpstream(cfg)
  const key = `${user.id}|${cfg.url}|${cfg.username}`
  const catalog = await catalogFor(key, up, cfg, refresh)
  const plays = songPlays(catalog, playsByTrack(user.id))
  const soundKey = cfg.url.replace(/\/+$/, '')
  ensureSoundIndex(soundKey, up, cfg, soundQueue(catalog, plays))
  return { catalog, plays, soundKey, sound: soundFeatures(soundKey) }
}

function packPicks(picks: Recommendation[]) {
  return {
    songs: picks.map((p) => p.song),
    reasons: Object.fromEntries(picks.map((p) => [p.song.id, p.reason])),
    bpm: Object.fromEntries(picks.filter((p) => p.bpm).map((p) => [p.song.id, Math.round(p.bpm!)])),
  }
}

/** Scoring a big library is expensive — cache mixes briefly; daily sticks for the UTC day */
const MIX_CACHE_MS = 8 * 60_000
const mixResponseCache = new Map<string, { at: number; day: number; body: unknown }>()

function utcDayNum(ms = Date.now()) {
  const d = new Date(ms)
  return d.getUTCFullYear() * 10_000 + (d.getUTCMonth() + 1) * 100 + d.getUTCDate()
}

function cachedMix(key: string, daily: boolean, refresh: boolean): unknown | null {
  if (refresh) return null
  const hit = mixResponseCache.get(key)
  if (!hit) return null
  if (daily) return hit.day === utcDayNum() ? hit.body : null
  return Date.now() - hit.at < MIX_CACHE_MS ? hit.body : null
}

function storeMix(key: string, body: unknown) {
  mixResponseCache.set(key, { at: Date.now(), day: utcDayNum(), body })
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
        mix: z.enum(['forYou', 'discover', 'rediscover']).default('forYou'),
      })
      .parse(req.query)

    const cacheKey = `mix|${user.id}|${cfg.url}|${cfg.username}|${q.mix}|${q.count}`
    const hit = cachedMix(cacheKey, false, q.refresh === '1')
    if (hit) return hit

    let ctx: Awaited<ReturnType<typeof loadRecContext>>
    try {
      ctx = await loadRecContext(deps, user, cfg, q.refresh === '1')
    } catch (err) {
      return reply.code(502).send({ error: err instanceof Error ? err.message : String(err) })
    }
    const { profile, picks, enoughSignal } = recommend(ctx.catalog, {
      count: q.count,
      mix: q.mix,
      plays: ctx.plays,
      sound: ctx.sound,
    })
    const body = {
      status: enoughSignal ? 'ok' : 'needsRatings',
      mix: q.mix,
      ...packPicks(picks),
      profile: { ...profile, librarySize: ctx.catalog.length },
      analysis: soundIndexStatus(ctx.soundKey, ctx.catalog.length),
      generatedAt: Date.now(),
    }
    storeMix(cacheKey, body)
    return body
  })

  app.get('/api/recommendations/daily', async (req, reply) => {
    const user = deps.authUser(req)
    if (!user) return reply.code(401).send({ error: 'Unauthorized' })
    const cfg = deps.serverConfig(user)
    if (!cfg) return reply.code(400).send({ error: 'Connect a music server first' })
    if (cfg.kind === 'local') {
      return reply.code(501).send({ error: 'Recommendations need a Navidrome server' })
    }
    const q = z
      .object({
        count: z.coerce.number().int().min(1).max(100).default(30),
        refresh: z.enum(['0', '1']).optional(),
      })
      .parse(req.query)

    const cacheKey = `daily|${user.id}|${cfg.url}|${cfg.username}|${q.count}`
    const hit = cachedMix(cacheKey, true, q.refresh === '1')
    if (hit) return hit

    let ctx: Awaited<ReturnType<typeof loadRecContext>>
    try {
      ctx = await loadRecContext(deps, user, cfg, q.refresh === '1')
    } catch (err) {
      return reply.code(502).send({ error: err instanceof Error ? err.message : String(err) })
    }
    const { profile, mixes, enoughSignal } = dailyMixes(ctx.catalog, {
      count: q.count,
      plays: ctx.plays,
      sound: ctx.sound,
    })
    const body = {
      status: enoughSignal ? 'ok' : 'needsRatings',
      mixes: mixes.map((m) => ({
        id: m.id,
        title: m.title,
        subtitle: m.subtitle,
        ...packPicks(m.picks),
      })),
      profile: { ...profile, librarySize: ctx.catalog.length },
      analysis: soundIndexStatus(ctx.soundKey, ctx.catalog.length),
      generatedAt: Date.now(),
    }
    storeMix(cacheKey, body)
    return body
  })

  app.get('/api/recommendations/moods', async (req, reply) => {
    const user = deps.authUser(req)
    if (!user) return reply.code(401).send({ error: 'Unauthorized' })
    const cfg = deps.serverConfig(user)
    if (!cfg) return reply.code(400).send({ error: 'Connect a music server first' })
    if (cfg.kind === 'local') {
      return reply.code(501).send({ error: 'Recommendations need a Navidrome server' })
    }
    const q = z
      .object({
        count: z.coerce.number().int().min(1).max(100).default(30),
        refresh: z.enum(['0', '1']).optional(),
      })
      .parse(req.query)

    const cacheKey = `moods|${user.id}|${cfg.url}|${cfg.username}|${q.count}`
    const hit = cachedMix(cacheKey, true, q.refresh === '1')
    if (hit) return hit

    let ctx: Awaited<ReturnType<typeof loadRecContext>>
    try {
      ctx = await loadRecContext(deps, user, cfg, q.refresh === '1')
    } catch (err) {
      return reply.code(502).send({ error: err instanceof Error ? err.message : String(err) })
    }
    const { profile, mixes, enoughSignal } = moodMixes(ctx.catalog, {
      count: q.count,
      plays: ctx.plays,
      sound: ctx.sound,
    })
    const body = {
      status: enoughSignal ? 'ok' : 'needsRatings',
      mixes: mixes.map((m) => ({
        id: m.id,
        title: m.title,
        subtitle: m.subtitle,
        ...packPicks(m.picks),
      })),
      profile: { ...profile, librarySize: ctx.catalog.length },
      analysis: soundIndexStatus(ctx.soundKey, ctx.catalog.length),
      generatedAt: Date.now(),
    }
    storeMix(cacheKey, body)
    return body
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
