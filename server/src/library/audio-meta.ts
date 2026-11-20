/**
 * Resilient audio tag/duration parsing for the library scanner.
 *
 * music-metadata throws on:
 * - FLAC PICTURE blocks with bad UTF-8 descriptions ("Invalid character")
 * - Truncated/corrupt FLAC metadata after a valid STREAMINFO ("Unexpected
 *   block-stream-info length") — still often playable with good tags earlier
 *
 * Strategy: parse with skipCovers, fall back to a minimal FLAC block walk that
 * stops at the first corrupt header, then filename heuristics as last resort.
 */
import { basename, dirname, extname } from 'node:path'
import { promises as fs } from 'node:fs'
import { parseFile, type IAudioMetadata, type IPicture } from 'music-metadata'

export type ParsedAudio = {
  common: IAudioMetadata['common']
  format: IAudioMetadata['format']
  /** True when we recovered from a parser failure (partial tags) */
  recovered: boolean
}

const FOLDER_COVER_NAMES = [
  'cover.jpg',
  'cover.png',
  'folder.jpg',
  'Folder.jpg',
  'front.jpg',
] as const

export async function parseAudioFile(abs: string): Promise<ParsedAudio> {
  try {
    const meta = await parseFile(abs, { duration: true, skipCovers: true })
    return { common: meta.common, format: meta.format, recovered: false }
  } catch (err) {
    if (extname(abs).toLowerCase() === '.flac') {
      const recovered = await parseFlacResilient(abs)
      if (recovered) return recovered
    }
    throw err
  }
}

/**
 * Best-effort embedded cover. Never fails the index — corrupt picture metadata
 * (Grimes Visions, etc.) is skipped and folder art can fill in.
 */
export async function tryEmbeddedCover(abs: string): Promise<IPicture | null> {
  try {
    const meta = await parseFile(abs, { duration: false, skipCovers: false })
    return meta.common.picture?.[0] ?? null
  } catch {
    return null
  }
}

export { FOLDER_COVER_NAMES }

/** Walk FLAC metadata blocks; stop before corrupt headers. */
async function parseFlacResilient(abs: string): Promise<ParsedAudio | null> {
  const buf = await fs.readFile(abs)
  if (buf.length < 8 || buf.subarray(0, 4).toString('ascii') !== 'fLaC') {
    return null
  }

  let off = 4
  let sampleRate = 0
  let channels = 0
  let bitsPerSample = 0
  let totalSamples = 0
  const tags = new Map<string, string[]>()

  while (off + 4 <= buf.length) {
    const b0 = buf[off]!
    const last = (b0 & 0x80) !== 0
    const type = b0 & 0x7f
    const length = (buf[off + 1]! << 16) | (buf[off + 2]! << 8) | buf[off + 3]!
    const dataOff = off + 4
    if (dataOff + length > buf.length) break

    if (type === 0) {
      // STREAMINFO must be exactly 34 bytes; a second/corrupt one ends the walk.
      if (length !== 34 || sampleRate) break
      const d = buf.subarray(dataOff, dataOff + 34)
      sampleRate = (d[10]! << 12) | (d[11]! << 4) | (d[12]! >> 4)
      channels = ((d[12]! >> 1) & 0x7) + 1
      bitsPerSample = (((d[12]! & 1) << 4) | (d[13]! >> 4)) + 1
      totalSamples =
        (d[13]! & 0x0f) * 2 ** 32 +
        ((d[14]! << 24) | (d[15]! << 16) | (d[16]! << 8) | d[17]!)
    } else if (type === 4) {
      parseVorbisComment(buf.subarray(dataOff, dataOff + length), tags)
    } else if (type > 6) {
      // Reserved / garbage — stop so we keep what we already have
      break
    }

    off = dataOff + length
    if (last) break
  }

  if (!sampleRate && !tags.size) return null

  const duration =
    sampleRate > 0 && totalSamples > 0 ? totalSamples / sampleRate : 0
  let title =
    firstTag(tags, 'TITLE') ||
    basename(abs).replace(/\.[^.]+$/, '') ||
    'Unknown'
  const artist =
    firstTag(tags, 'ALBUMARTIST') ||
    firstTag(tags, 'ARTIST') ||
    guessArtistFromFilename(abs) ||
    'Unknown Artist'
  // "Metric - Black Sheep.flac" with no TITLE → strip artist prefix
  if (!firstTag(tags, 'TITLE') && artist && title.startsWith(`${artist} - `)) {
    title = title.slice(artist.length + 3).trim() || title
  }
  const album = firstTag(tags, 'ALBUM') || 'Unknown Album'
  const trackNo = parseIntTag(tags, 'TRACKNUMBER')
  const discNo = parseIntTag(tags, 'DISCNUMBER')
  const year = parseIntTag(tags, 'DATE') ?? parseIntTag(tags, 'YEAR')
  const genre = firstTag(tags, 'GENRE')

  return {
    recovered: true,
    common: {
      title,
      artist,
      artists: artist ? [artist] : undefined,
      albumartist: firstTag(tags, 'ALBUMARTIST') || artist,
      album,
      track: { no: trackNo, of: null },
      disk: { no: discNo, of: null },
      year: year ?? undefined,
      genre: genre ? [genre] : undefined,
      picture: undefined,
      lyrics: undefined,
    } as IAudioMetadata['common'],
    format: {
      container: 'FLAC',
      codec: 'FLAC',
      lossless: true,
      hasAudio: true,
      duration: duration || undefined,
      sampleRate: sampleRate || undefined,
      numberOfChannels: channels || undefined,
      bitsPerSample: bitsPerSample || undefined,
      bitrate:
        duration > 0 ? Math.round((8 * buf.length) / duration) : undefined,
    } as IAudioMetadata['format'],
  }
}

function parseVorbisComment(data: Buffer, tags: Map<string, string[]>) {
  let p = 0
  const u32 = () => {
    if (p + 4 > data.length) return 0
    const v =
      data[p]! | (data[p + 1]! << 8) | (data[p + 2]! << 16) | (data[p + 3]! << 24)
    p += 4
    return v >>> 0
  }
  const str = () => {
    const n = u32()
    if (!n || p + n > data.length) return ''
    const s = data.subarray(p, p + n).toString('utf8')
    p += n
    return s
  }
  str() // vendor
  const count = u32()
  for (let i = 0; i < count; i++) {
    const raw = str()
    const eq = raw.indexOf('=')
    if (eq <= 0) continue
    const key = raw.slice(0, eq).toUpperCase()
    const value = raw.slice(eq + 1)
    const list = tags.get(key)
    if (list) list.push(value)
    else tags.set(key, [value])
  }
}

function firstTag(tags: Map<string, string[]>, key: string): string | null {
  const v = tags.get(key)?.[0]?.trim()
  return v || null
}

function parseIntTag(tags: Map<string, string[]>, key: string): number | null {
  const raw = firstTag(tags, key)
  if (!raw) return null
  const m = raw.match(/\d+/)
  if (!m) return null
  const n = Number(m[0])
  return Number.isFinite(n) ? n : null
}

const MUSIC_ROOT_NAMES = new Set([
  'music',
  'Music',
  'media',
  'Media',
  'audio',
  'Audio',
])

/**
 * Filename / folder heuristics when vorbis comments are missing.
 * Prefer Artist/Album/Track.flac layout over "01 - Title.flac" prefixes.
 */
function guessArtistFromFilename(abs: string): string | null {
  const base = basename(abs).replace(/\.[^.]+$/, '')
  const albumDir = basename(dirname(abs))
  const artistDir = basename(dirname(dirname(abs)))
  // …/Artist/Album/track.flac (artistDir is not the volume root)
  if (
    artistDir &&
    albumDir &&
    artistDir !== albumDir &&
    !MUSIC_ROOT_NAMES.has(artistDir) &&
    !/^\d/.test(artistDir)
  ) {
    return artistDir
  }
  // …/Artist/track.flac (parent folder is the artist)
  if (albumDir && !MUSIC_ROOT_NAMES.has(albumDir) && !/^\d/.test(albumDir)) {
    const albumParts = albumDir.split(' - ')
    // "Ed Sheeran - Album - 2014" → Ed Sheeran; plain "Metric" → Metric
    if (albumParts[0]!.trim()) return albumParts[0]!.trim()
  }
  const parts = base.split(' - ')
  // Skip "02 - Title" / "0203 - Title" track-number prefixes
  if (parts.length >= 2 && parts[0]!.trim() && !/^\d+$/.test(parts[0]!.trim())) {
    return parts[0]!.trim()
  }
  return null
}
