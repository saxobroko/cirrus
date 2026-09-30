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

function saturationScore(r: number, g: number, b: number): number {
  const { s, l } = rgbToHsl(r, g, b)
  // Prefer vivid mid-tones; dump near-black / near-white
  if (l < 0.08 || l > 0.92) return 0
  return s * (1 - Math.abs(l - 0.45) * 1.4)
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

/** Pick the most vivid pixel cluster from a tiny sample grid */
function paletteFromImageData(data: Uint8ClampedArray): CoverPalette {
  let best = { r: 108, g: 140, b: 255, score: 0 }
  let sumR = 0
  let sumG = 0
  let sumB = 0
  let n = 0

  for (let i = 0; i < data.length; i += 4) {
    const a = data[i + 3]
    if (a < 200) continue
    const r = data[i]
    const g = data[i + 1]
    const b = data[i + 2]
    const score = saturationScore(r, g, b)
    sumR += r
    sumG += g
    sumB += b
    n++
    if (score > best.score) best = { r, g, b, score }
  }

  // Fallback to average if nothing vivid
  if (best.score < 0.05 && n > 0) {
    best = {
      r: Math.round(sumR / n),
      g: Math.round(sumG / n),
      b: Math.round(sumB / n),
      score: 1,
    }
  }

  const { h, s } = rgbToHsl(best.r, best.g, best.b)
  // Boost saturation / tune lightness so accents stay readable on dark UI
  const accent = hslToRgb(h, clamp(s, 0.45, 0.85), 0.58)
  const strong = hslToRgb(h, clamp(s, 0.4, 0.8), 0.72)
  const softRgb = hslToRgb(h, clamp(s, 0.35, 0.7), 0.55)
  const bg = hslToRgb(h, clamp(s * 0.55, 0.15, 0.45), 0.06)
  // Flat matte stage colour — mid lightness, desaturated (not near-black)
  const wash = hslToRgb(h, clamp(s * 0.28, 0.06, 0.22), 0.4)
  const glow = hslToRgb(h, clamp(s, 0.4, 0.75), 0.55)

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

export async function extractCoverPalette(url: string): Promise<CoverPalette | null> {
  const hit = cache.get(url)
  if (hit) return hit
  try {
    const blob = await fetchCoverBlob(url)
    const bitmap = await createImageBitmap(blob)
    const size = 48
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
    const palette = paletteFromImageData(data)
    cache.set(url, palette)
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
