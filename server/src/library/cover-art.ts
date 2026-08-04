/**
 * Cover art delivery with size-aware resize + on-disk cache.
 *
 * Grids request size=200–400 but used to get multi‑MB embedded art every time,
 * saturating the link while audio tried to buffer. We bucket sizes, resize once,
 * and serve the cached thumb forever (covers are content-addressed ids).
 *
 * `sharp` is loaded lazily so a missing native binary never takes down the
 * whole Subsonic API (getAlbumList / stream / etc.).
 */

import { existsSync, promises as fs } from 'node:fs'
import { join } from 'node:path'
import { COVERS_DIR } from './db.js'

/** Standard Subsonic size buckets — keep disk cache bounded */
const SIZE_BUCKETS = [64, 128, 200, 300, 400, 600, 800] as const

// sharp's default export is a callable factory
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type SharpFactory = (input?: Buffer | string) => any

let sharpFactory: SharpFactory | null | undefined

async function getSharp(): Promise<SharpFactory | null> {
  if (sharpFactory !== undefined) return sharpFactory
  try {
    const mod = await import('sharp')
    // CJS/ESM interop — default or module itself
    const factory = (mod as { default?: SharpFactory }).default ?? (mod as unknown as SharpFactory)
    sharpFactory = factory
    return sharpFactory
  } catch (err) {
    console.warn(
      '[cover-art] sharp unavailable — serving original covers only:',
      err instanceof Error ? err.message : err,
    )
    sharpFactory = null
    return null
  }
}

export function bucketCoverSize(raw: unknown): number | null {
  const n = typeof raw === 'string' ? Number(raw) : typeof raw === 'number' ? raw : NaN
  if (!Number.isFinite(n) || n <= 0) return null
  // Anything huge → serve original (detail / lightbox)
  if (n >= 1200) return null
  let best: (typeof SIZE_BUCKETS)[number] = SIZE_BUCKETS[0]
  for (const b of SIZE_BUCKETS) {
    if (b >= n) return b
    best = b
  }
  return best
}

async function readOriginal(
  coverId: string,
): Promise<{ data: Buffer; mime: string } | null> {
  const binPath = join(COVERS_DIR, `${coverId}.bin`)
  if (!existsSync(binPath)) return null

  let mime = 'image/jpeg'
  try {
    mime =
      (await fs.readFile(join(COVERS_DIR, `${coverId}.mime`), 'utf8')).trim() ||
      mime
  } catch {
    /* default */
  }
  const data = await fs.readFile(binPath)
  return { data, mime }
}

export async function loadCoverBytes(
  coverId: string,
  size: number | null,
): Promise<{ data: Buffer; mime: string } | null> {
  const original = await readOriginal(coverId)
  if (!original) return null

  // Full original
  if (size == null) return original

  const thumbPath = join(COVERS_DIR, `${coverId}.s${size}.bin`)
  const thumbMimePath = join(COVERS_DIR, `${coverId}.s${size}.mime`)

  if (existsSync(thumbPath)) {
    const data = await fs.readFile(thumbPath)
    let thumbMime = 'image/jpeg'
    try {
      thumbMime =
        (await fs.readFile(thumbMimePath, 'utf8')).trim() || thumbMime
    } catch {
      /* jpeg default */
    }
    return { data, mime: thumbMime }
  }

  const sharp = await getSharp()
  if (!sharp) {
    // No resizer — still serve something so grids aren't blank / 404
    return original
  }

  // Resize once, cache for every subsequent grid load
  try {
    const meta = await sharp(original.data).metadata()
    const w = meta.width ?? 0
    const h = meta.height ?? 0
    if (w > 0 && h > 0 && w <= size && h <= size) {
      return original
    }

    const out = await sharp(original.data)
      .rotate() // honour EXIF orientation
      .resize(size, size, {
        fit: 'inside',
        withoutEnlargement: true,
      })
      .jpeg({ quality: 82, mozjpeg: true })
      .toBuffer()

    await fs.writeFile(thumbPath, out)
    await fs.writeFile(thumbMimePath, 'image/jpeg')
    return { data: out, mime: 'image/jpeg' }
  } catch (err) {
    // Corrupt / unsupported image → fall back to original bytes
    console.warn('[cover-art] resize failed for', coverId, err)
    return original
  }
}
