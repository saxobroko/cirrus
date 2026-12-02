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
 * Score how useful a pixel is as an accent source.
 * Prefers vivid mid-tones; dumps near-black/white, skin/wood, and dark
 * brick/leather reds that otherwise collapse the wash into mud.
 */
function pixelAccentScore(r: number, g: number, b: number): number {
  const { h, s, l } = rgbToHsl(r, g, b)
  if (l < 0.12 || l > 0.9) return 0
  // Ignore weak chroma — JPEG noise on B&W covers must not invent pink
  if (s < 0.22) return 0
  // Peach / wood / skin / car-leather — only keep bright pop oranges/reds
  const earthBand = h <= 55 || h >= 355
  if (earthBand && !(s > 0.72 && l > 0.42)) return s * 0.08
  const mid = 1 - Math.abs(l - 0.52) * 1.05
  // Mild magenta preference (not so strong it tints grayscale covers)
  let hueBias = 1
  if (h >= 300 && h <= 350) hueBias = 1.35
  else if (h >= 280 && h < 300) hueBias = 1.2
  else if (h >= 190 && h <= 250) hueBias = 0.92
  const pop = 0.65 + s * 0.75
  return s * s * Math.max(0.15, mid) * hueBias * pop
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

/** Pick the strongest chromatic hue cluster (not a single lucky pixel). */
function paletteFromImageData(data: Uint8ClampedArray, size: number): CoverPalette {
  const bins = 24
  const buckets: HueBucket[] = Array.from({ length: bins }, () => ({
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
    const { s } = rgbToHsl(r, g, b)
    satSum += s
    if (s >= 0.22) chromaPixels++
    const score = pixelAccentScore(r, g, b) * centerWeight(x, y, size)
    sumR += r
    sumG += g
    sumB += b
    n++
    if (score <= 0) continue
    const { h } = rgbToHsl(r, g, b)
    const bin = hueBin(h, bins)
    const bucket = buckets[bin]!
    // Weight by score so vivid pixels dominate the bucket average
    bucket.r += r * score
    bucket.g += g * score
    bucket.b += b * score
    bucket.weight += score
    bucket.count += 1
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

  // B&W / near-gray covers: never invent a brand colour from noise
  if (n === 0 || meanSat < 0.07 || chromaFrac < 0.05) {
    return neutralPaletteFromAverage(avgRgb)
  }

  let bestIdx = -1
  let bestScore = 0
  for (let i = 0; i < bins; i++) {
    // Merge ±2 hue neighbors so a pink shirt cluster isn’t beaten by a
    // slightly larger single blue-moon bin.
    const members = [
      i,
      (i + 1) % bins,
      (i + 2) % bins,
      (i + bins - 1) % bins,
      (i + bins - 2) % bins,
    ]
    let weight = 0
    let count = 0
    for (const m of members) {
      weight += buckets[m]!.weight
      count += buckets[m]!.count
    }
    if (count < 8 || weight < 0.05) continue
    const avg = weight / count
    const presence = Math.log2(2 + count)
    const ranked = avg * avg * presence
    if (ranked > bestScore) {
      bestScore = ranked
      // Keep the strongest single bin inside the neighborhood as the hue source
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

  if (bestIdx < 0 || bestScore < 0.04) {
    return neutralPaletteFromAverage(avgRgb)
  }

  const bucket = buckets[bestIdx]!
  const best: Rgb = {
    r: Math.round(bucket.r / bucket.weight),
    g: Math.round(bucket.g / bucket.weight),
    b: Math.round(bucket.b / bucket.weight),
  }

  const { h, s } = rgbToHsl(best.r, best.g, best.b)
  // Source colour itself is too gray — don’t floor-sat into a fake accent
  if (s < 0.22) {
    return neutralPaletteFromAverage(avgRgb)
  }

  // Tune lightness for dark UI, but only nudge saturation from what’s in the art
  const accentSat = clamp(s * 1.12, 0.28, 0.88)
  const washSat = clamp(s * 0.62, 0.2, 0.52)
  const accent = hslToRgb(h, accentSat, 0.58)
  const strong = hslToRgb(h, clamp(s * 1.05, 0.28, 0.82), 0.72)
  const softRgb = hslToRgb(h, clamp(s * 0.95, 0.25, 0.75), 0.55)
  const bg = hslToRgb(h, clamp(s * 0.45, 0.12, 0.4), 0.07)
  const wash = hslToRgb(h, washSat, 0.32)
  const glow = hslToRgb(h, clamp(s * 1.0, 0.28, 0.8), 0.55)

  return {
    accent: toHex(accent),
    strong: toHex(strong),
    soft: `rgba(${softRgb.r}, ${softRgb.g}, ${softRgb.b}, 0.16)`,
    bg: toHex(bg),
    wash: toHex(wash),
    glow: `rgba(${glow.r}, ${glow.g}, ${glow.b}, 0.28)`,
    hue: Math.round(h),
  }
}

const cache = new Map<string, CoverPalette>()
/** Bump when scoring changes so in-session caches don’t keep muddy washes. */
const PALETTE_CACHE_VER = 'v9'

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
