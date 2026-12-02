/**
 * Extract a usable accent palette from album art for dynamic theming.
 * Samples a downscaled bitmap (avoids CORS taint by fetching as blob first).
 */

import { CapacitorHttp } from '@capacitor/core'
import { getHostAccessHeaders, isNativeShell } from './api-base'

export interface CoverPalette {
  accent: string
  strong: string
  soft: string
  /** Dark wash for app chrome */
  bg: string
  /** Mid muted stage wash (Symfonium-style Now Playing) */
  wash: string
  /** Glow / aurora tint */
  glow: string
  /** Hue in degrees (0–360) for --tint-h */
  hue: number
  /** True when the cover is grayscale / too low-chroma to invent a tint */
  neutral?: boolean
}

type Rgb = { r: number; g: number; b: number }

function clamp(n: number, lo: number, hi: number) {
  return Math.max(lo, Math.min(hi, n))
}

function rgbToHsl(r: number, g: number, b: number): { h: number; s: number; l: number } {
  r /= 255
  g /= 255
  b /= 255
  const max = Math.max(r, g, b)
  const min = Math.min(r, g, b)
  const l = (max + min) / 2
  if (max === min) return { h: 0, s: 0, l }
  const d = max - min
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min)
  let h = 0
  switch (max) {
    case r:
      h = ((g - b) / d + (g < b ? 6 : 0)) / 6
      break
    case g:
      h = ((b - r) / d + 2) / 6
      break
    default:
      h = ((r - g) / d + 4) / 6
  }
  return { h: h * 360, s, l }
}

function hslToRgb(h: number, s: number, l: number): Rgb {
  h = ((h % 360) + 360) % 360
  const c = (1 - Math.abs(2 * l - 1)) * s
  const x = c * (1 - Math.abs(((h / 60) % 2) - 1))
  const m = l - c / 2
  let r = 0
  let g = 0
  let b = 0
  if (h < 60) {
    r = c
    g = x
  } else if (h < 120) {
    r = x
    g = c
  } else if (h < 180) {
    g = c
    b = x
  } else if (h < 240) {
    g = x
    b = c
  } else if (h < 300) {
    r = x
    b = c
  } else {
    r = c
    b = x
  }
  return {
    r: Math.round((r + m) * 255),
    g: Math.round((g + m) * 255),
    b: Math.round((b + m) * 255),
  }
}

function toHex({ r, g, b }: Rgb): string {
  return `#${[r, g, b].map((v) => clamp(v, 0, 255).toString(16).padStart(2, '0')).join('')}`
}

/**
 * Vivid accent score — logos, shirts, pops of colour.
 * High saturation wins; small areas can still become the accent.
 */
function pixelAccentScore(r: number, g: number, b: number): number {
  const { h, s, l } = rgbToHsl(r, g, b)
  if (l < 0.12 || l > 0.9) return 0
  if (s < 0.28) return 0
  const earthBand = h <= 55 || h >= 355
  if (earthBand && !(s > 0.72 && l > 0.42)) return s * 0.08
  const mid = 1 - Math.abs(l - 0.52) * 1.05
  let hueBias = 1
  if (h >= 300 && h <= 350) hueBias = 1.25
  else if (h >= 280 && h < 300) hueBias = 1.15
  const pop = 0.65 + s * 0.75
  return s * s * Math.max(0.15, mid) * hueBias * pop
}

function isEarthHue(h: number): boolean {
  return h <= 55 || h >= 355
}

/**
 * Atmosphere / wash score — large fields of colour (studio backdrops, skies).
 * Near-gray pixels count strongly so a cool slate stage isn’t beaten by
 * a tiny neon logo. Muddy skin / leather / car interiors are demoted so
 * they don’t turn a pink-shirt cover into a brown stage.
 */
function pixelAreaScore(r: number, g: number, b: number): number {
  const { h, s, l } = rgbToHsl(r, g, b)
  if (l < 0.08 || l > 0.92) return 0
  // Flat / muted fields are first-class atmosphere (cool gray stages)
  if (s < 0.08) return 1.15 * (1 - Math.abs(l - 0.45) * 0.6)
  // Soft sat contribution — don’t let logo red dominate the wash buckets
  let score = (0.9 + s * 0.35) * (1 - Math.abs(l - 0.42) * 0.7)
  if (isEarthHue(h)) {
    // Keep only vivid oranges; dump wood / skin / sepia mud
    score *= s > 0.62 && l > 0.4 ? 0.55 : 0.12
  }
  return score
}

/** Neutral stage colours for grayscale / near-gray covers. */
function neutralPaletteFromAverage(avg: Rgb): CoverPalette {
  const { l } = rgbToHsl(avg.r, avg.g, avg.b)
  const washL = clamp(0.16 + l * 0.22, 0.15, 0.3)
  const wash = hslToRgb(0, 0, washL)
  const bg = hslToRgb(0, 0, 0.06)
  const accent = hslToRgb(0, 0, 0.62)
  const strong = hslToRgb(0, 0, 0.78)
  const softRgb = hslToRgb(0, 0, 0.55)
  const glow = hslToRgb(0, 0, 0.55)
  return {
    accent: toHex(accent),
    strong: toHex(strong),
    soft: `rgba(${softRgb.r}, ${softRgb.g}, ${softRgb.b}, 0.14)`,
    bg: toHex(bg),
    wash: toHex(wash),
    glow: `rgba(${glow.r}, ${glow.g}, ${glow.b}, 0.2)`,
    hue: 0,
    neutral: true,
  }
}

function bucketAverage(bucket: HueBucket): Rgb | null {
  if (bucket.weight < 0.01 || bucket.count < 1) return null
  return {
    r: Math.round(bucket.r / bucket.weight),
    g: Math.round(bucket.g / bucket.weight),
    b: Math.round(bucket.b / bucket.weight),
  }
}

function pickBestBucket(
  buckets: HueBucket[],
  opts: {
    minCount: number
    minWeight: number
    merge: number
    /** Prefer raw area (wash) vs vibrancy (accent) */
    mode?: 'area' | 'vivid'
  },
): { idx: number; score: number } | null {
  const bins = buckets.length
  let bestIdx = -1
  let bestScore = 0
  for (let i = 0; i < bins; i++) {
    const members: number[] = [i]
    for (let d = 1; d <= opts.merge; d++) {
      members.push((i + d) % bins, (i + bins - d) % bins)
    }
    let weight = 0
    let count = 0
    for (const m of members) {
      weight += buckets[m]!.weight
      count += buckets[m]!.count
    }
    if (count < opts.minCount || weight < opts.minWeight) continue
    const avg = weight / Math.max(1, count)
    // Area mode: pixel count dominates. Vivid mode: quality × soft presence.
    const ranked =
      opts.mode === 'area'
        ? count * (0.65 + avg)
        : avg * avg * Math.log2(2 + count)
    if (ranked > bestScore) {
      bestScore = ranked
      let peak = i
      let peakW = buckets[i]!.weight
      for (const m of members) {
        if (buckets[m]!.weight > peakW) {
          peakW = buckets[m]!.weight
          peak = m
        }
      }
      bestIdx = peak
    }
  }
  if (bestIdx < 0) return null
  return { idx: bestIdx, score: bestScore }
}

function hueBin(h: number, bins = 24): number {
  return Math.floor((((h % 360) + 360) % 360) / (360 / bins)) % bins
}

/** Weight center of the cover more — subject colors beat edge backgrounds. */
function centerWeight(x: number, y: number, size: number): number {
  const cx = (x + 0.5) / size - 0.5
  const cy = (y + 0.5) / size - 0.5
  const d = Math.sqrt(cx * cx + cy * cy) // 0 center → ~0.7 corner
  return 1.35 - Math.min(0.85, d * 1.4)
}

/** Fetch cover bytes (native uses CapacitorHttp so CF Access headers work). */
export async function fetchCoverBlob(
  url: string,
  extraHeaders?: Record<string, string>,
): Promise<Blob> {
  // On-device cover (capacitor:// file URL) — served by the web view itself
  if (!/^https?:/i.test(url)) {
    const res = await fetch(url)
    if (!res.ok) throw new Error(`cover fetch ${res.status}`)
    return res.blob()
  }
  const headers = { ...getHostAccessHeaders(), ...extraHeaders }
  if (isNativeShell()) {
    const res = await CapacitorHttp.get({
      url,
      headers,
      responseType: 'arraybuffer',
      connectTimeout: 15_000,
      readTimeout: 20_000,
    })
    if (res.status < 200 || res.status >= 300) {
      throw new Error(`cover fetch ${res.status}`)
    }
    const data = res.data
    let bytes: Uint8Array
    if (data instanceof ArrayBuffer) {
      bytes = new Uint8Array(data)
    } else if (typeof data === 'string') {
      // Some Capacitor builds return base64 for arraybuffer
      const bin = atob(data)
      bytes = new Uint8Array(bin.length)
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
    } else {
      throw new Error('unexpected cover payload')
    }
    const ct =
      (res.headers &&
        (res.headers['Content-Type'] ||
          res.headers['content-type'] ||
          'image/jpeg')) ||
      'image/jpeg'
    // Copy into a fresh ArrayBuffer — Uint8Array may be a view with nonzero byteOffset
    const copy = new Uint8Array(bytes.byteLength)
    copy.set(bytes)
    return new Blob([copy.buffer], { type: String(ct) })
  }

  const res = await fetch(url, {
    mode: 'cors',
    credentials: 'omit',
    cache: 'force-cache',
    headers,
  })
  if (!res.ok) throw new Error(`cover fetch ${res.status}`)
  return res.blob()
}

/** data: URL for Media Session — iOS lock screen can't auth-fetch Subsonic covers. */
export async function coverBlobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result))
    reader.onerror = () => reject(reader.error ?? new Error('read failed'))
    reader.readAsDataURL(blob)
  })
}

type HueBucket = {
  r: number
  g: number
  b: number
  weight: number
  count: number
}

/**
 * Split atmosphere (large fields) from accent (vivid pops).
 * Wash follows the cover’s dominant stage colour; accent may be a logo/shirt.
 */
export function paletteFromImageData(data: Uint8ClampedArray, size: number): CoverPalette {
  const bins = 24
  const accentBuckets: HueBucket[] = Array.from({ length: bins }, () => ({
    r: 0,
    g: 0,
    b: 0,
    weight: 0,
    count: 0,
  }))
  const areaBuckets: HueBucket[] = Array.from({ length: bins }, () => ({
    r: 0,
    g: 0,
    b: 0,
    weight: 0,
    count: 0,
  }))
  let sumR = 0
  let sumG = 0
  let sumB = 0
  let n = 0
  let satSum = 0
  let chromaPixels = 0

  for (let i = 0; i < data.length; i += 4) {
    const a = data[i + 3]
    if (a < 200) continue
    const px = (i / 4) | 0
    const x = px % size
    const y = (px / size) | 0
    const r = data[i]
    const g = data[i + 1]
    const b = data[i + 2]
    const cw = centerWeight(x, y, size)
    const { h, s } = rgbToHsl(r, g, b)
    satSum += s
    if (s >= 0.22) chromaPixels++
    sumR += r
    sumG += g
    sumB += b
    n++

    const area = pixelAreaScore(r, g, b) * cw
    if (area > 0) {
      const bin = hueBin(h, bins)
      const bucket = areaBuckets[bin]!
      bucket.r += r * area
      bucket.g += g * area
      bucket.b += b * area
      bucket.weight += area
      bucket.count += 1
    }

    const accent = pixelAccentScore(r, g, b) * cw
    if (accent > 0) {
      const bin = hueBin(h, bins)
      const bucket = accentBuckets[bin]!
      bucket.r += r * accent
      bucket.g += g * accent
      bucket.b += b * accent
      bucket.weight += accent
      bucket.count += 1
    }
  }

  const avgRgb: Rgb =
    n > 0
      ? {
          r: Math.round(sumR / n),
          g: Math.round(sumG / n),
          b: Math.round(sumB / n),
        }
      : { r: 40, g: 40, b: 44 }
  const meanSat = n > 0 ? satSum / n : 0
  const chromaFrac = n > 0 ? chromaPixels / n : 0

  // Truly B&W: no meaningful chroma anywhere
  if (n === 0 || meanSat < 0.055 || chromaFrac < 0.035) {
    return neutralPaletteFromAverage(avgRgb)
  }

  const areaPick = pickBestBucket(areaBuckets, {
    minCount: 24,
    minWeight: 0.5,
    merge: 2,
    mode: 'area',
  })
  const accentPick = pickBestBucket(accentBuckets, {
    minCount: 8,
    minWeight: 0.05,
    merge: 2,
    mode: 'vivid',
  })

  const atmosphere =
    (areaPick ? bucketAverage(areaBuckets[areaPick.idx]!) : null) ?? avgRgb
  const vivid =
    accentPick && accentPick.score >= 0.04
      ? bucketAverage(accentBuckets[accentPick.idx]!)
      : null

  const atmHsl = rgbToHsl(atmosphere.r, atmosphere.g, atmosphere.b)
  const vividHsl = vivid ? rgbToHsl(vivid.r, vivid.g, vivid.b) : null

  // Accent only if it’s a real pop AND not the whole stage (logo vs field)
  const vividShare =
    vivid && accentPick ? accentBuckets[accentPick.idx]!.count / Math.max(1, n) : 0
  const atmIsMutedGray = atmHsl.s < 0.14
  const atmIsMuddyEarth =
    isEarthHue(atmHsl.h) && atmHsl.s >= 0.05 && atmHsl.s < 0.5
  const useVividAccent =
    Boolean(vivid && vividHsl && vividHsl.s >= 0.35 && vividShare >= 0.01) &&
    // Prefer atmosphere when vivid is a tiny logo on a large muted field
    !(atmIsMutedGray && vividShare < 0.08 && vividHsl!.s > 0.45)

  // Wash: cool gray field + tiny logo → atmosphere (Måneskin).
  // Muddy earth car/skin field + real pink/blue pop → vivid (Levitating).
  const washFromVivid =
    Boolean(vivid && vividHsl && vividHsl.s >= 0.35 && vividShare >= 0.025) &&
    (atmIsMuddyEarth ||
      (atmHsl.s < 0.22 && vividHsl!.s > atmHsl.s + 0.22 && vividShare >= 0.04)) &&
    !(atmIsMutedGray && vividShare < 0.08)

  const washSrc = washFromVivid && vivid ? vivid : atmosphere
  const accentSrc =
    useVividAccent && vivid
      ? vivid
      : vivid && vividHsl && vividHsl.s >= 0.4 && vividShare >= 0.01
        ? vivid
        : atmosphere

  const washHsl = rgbToHsl(washSrc.r, washSrc.g, washSrc.b)
  const accentFrom = rgbToHsl(accentSrc.r, accentSrc.g, accentSrc.b)

  // Atmosphere too gray → neutral wash (don’t invent burgundy from noise)
  if (washHsl.s < 0.06 && (!accentFrom || accentFrom.s < 0.35 || vividShare < 0.02)) {
    return neutralPaletteFromAverage(avgRgb)
  }

  // Real chroma (pink shirt, blue sky) keeps more sat; gray stages stay soft.
  // Brown car blur still shows in luminance — wash must be saturated enough
  // that mix-blend:color reads pink/blue, not dusty sepia.
  const punchWash =
    washFromVivid || (!isEarthHue(washHsl.h) && washHsl.s >= 0.16)
  const washSat = punchWash
    ? clamp(Math.max(washHsl.s * 0.95, 0.34), 0.3, 0.58)
    : washHsl.s < 0.1
      ? clamp(washHsl.s * 1.2, 0.04, 0.14)
      : clamp(washHsl.s * 0.55, 0.1, 0.36)
  const wash = hslToRgb(washHsl.h, washSat, punchWash ? 0.38 : 0.3)
  const bg = hslToRgb(washHsl.h, clamp(washSat * 0.75, 0.04, 0.32), 0.07)

  // Don’t invent chrome colour from a muted atmosphere — only boost real pops
  const accentSat =
    accentFrom.s < 0.22
      ? clamp(accentFrom.s * 1.1, 0.04, 0.18)
      : clamp(accentFrom.s * 1.08, 0.28, 0.88)
  const accent = hslToRgb(accentFrom.h, accentSat, accentFrom.s < 0.22 ? 0.62 : 0.58)
  const strong = hslToRgb(
    accentFrom.h,
    clamp(accentSat * 0.95, accentFrom.s < 0.22 ? 0.04 : 0.28, 0.82),
    0.72,
  )
  const softRgb = hslToRgb(
    accentFrom.h,
    clamp(accentSat * 0.85, accentFrom.s < 0.22 ? 0.04 : 0.25, 0.75),
    0.55,
  )
  const glow = hslToRgb(
    accentFrom.h,
    clamp(accentSat * 0.9, accentFrom.s < 0.22 ? 0.04 : 0.28, 0.8),
    0.55,
  )

  // Muted cool stage only — pink/blue washes must still tint the blur
  const neutralStage = washHsl.s < 0.14 && !punchWash

  return {
    accent: toHex(accent),
    strong: toHex(strong),
    soft: `rgba(${softRgb.r}, ${softRgb.g}, ${softRgb.b}, 0.16)`,
    bg: toHex(bg),
    wash: toHex(wash),
    glow: `rgba(${glow.r}, ${glow.g}, ${glow.b}, 0.28)`,
    hue: Math.round(washHsl.h),
    neutral: neutralStage,
  }
}

const cache = new Map<string, CoverPalette>()
/** Bump when scoring changes so in-session caches don’t keep muddy washes. */
const PALETTE_CACHE_VER = 'v13'

export async function extractCoverPalette(url: string): Promise<CoverPalette | null> {
  const key = `${PALETTE_CACHE_VER}:${url}`
  const hit = cache.get(key)
  if (hit) return hit
  try {
    const blob = await fetchCoverBlob(url)
    const bitmap = await createImageBitmap(blob)
    const size = 64
    const canvas = document.createElement('canvas')
    canvas.width = size
    canvas.height = size
    const ctx = canvas.getContext('2d', { willReadFrequently: true })
    if (!ctx) {
      bitmap.close()
      return null
    }
    ctx.drawImage(bitmap, 0, 0, size, size)
    bitmap.close()
    const { data } = ctx.getImageData(0, 0, size, size)
    const palette = paletteFromImageData(data, size)
    cache.set(key, palette)
    // Bound cache size
    if (cache.size > 40) {
      const first = cache.keys().next().value
      if (first) cache.delete(first)
    }
    return palette
  } catch (err) {
    console.warn('[cover-theme] extract failed', err)
    return null
  }
}

/** Apply cover palette CSS vars (or clear when null) */
export function applyCoverPalette(palette: CoverPalette | null) {
  const root = document.documentElement
  if (!palette) {
    root.classList.remove('dynamic-theme')
    root.style.removeProperty('--cover-bg')
    root.style.removeProperty('--cover-glow')
    return
  }
  root.classList.add('dynamic-theme')
  root.style.setProperty('--accent', palette.accent)
  root.style.setProperty('--accent-strong', palette.strong)
  root.style.setProperty('--accent-soft', palette.soft)
  root.style.setProperty('--cover-bg', palette.bg)
  root.style.setProperty('--cover-glow', palette.glow)
  root.style.setProperty('--tint-h', String(palette.hue))
  root.dataset.accent = 'dynamic'
}

export function clearCoverPaletteCache() {
  cache.clear()
}
