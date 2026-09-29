/**
 * Offset streams for DLNA renderers. Many receivers (Yamaha RX-V6A included)
 * can't seek HTTP FLAC reliably — they only jump inside their read-ahead
 * buffer or request nonsense byte ranges. Instead, seeking reloads the track
 * from a stream that starts at the wanted time: ffmpeg decodes the original to
 * PCM, served as a WAV with an exact length (receivers choke on open-ended
 * streams) and byte ranges that map straight to sample offsets.
 */
import { execFile, spawn, spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { promisify } from 'node:util'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'

const execFileAsync = promisify(execFile)

type PcmFormat = { sampleRate: number; channels: number; bits: 16 | 24; frames: number }

type OffsetStream = {
  source: string
  offset: number
  expires: number
  format?: Promise<PcmFormat>
}

const STREAM_TTL_MS = 12 * 60 * 60 * 1000
const HEADER_BYTES = 44
const MAX_SAMPLE_RATE = 192000
const streams = new Map<string, OffsetStream>()

let ffmpegOk: boolean | null = null

export function offsetStreamsAvailable(): boolean {
  if (ffmpegOk == null) {
    try {
      ffmpegOk =
        spawnSync('ffmpeg', ['-version'], { timeout: 5000 }).status === 0 &&
        spawnSync('ffprobe', ['-version'], { timeout: 5000 }).status === 0
    } catch {
      ffmpegOk = false
    }
  }
  return ffmpegOk
}

function prune() {
  const now = Date.now()
  for (const [key, s] of streams) if (s.expires < now) streams.delete(key)
}

/** Register a stream of `source` starting at `offset` seconds; returns its key */
export function createOffsetStream(source: string, offset: number): string {
  prune()
  const key = randomBytes(12).toString('hex')
  streams.set(key, { source, offset, expires: Date.now() + STREAM_TTL_MS })
  return key
}

async function probe(stream: OffsetStream): Promise<PcmFormat> {
  const { stdout } = await execFileAsync(
    'ffprobe',
    [
      '-v',
      'error',
      '-select_streams',
      'a:0',
      '-show_entries',
      'stream=sample_rate,channels,bits_per_raw_sample,bits_per_sample,duration:format=duration',
      '-of',
      'json',
      stream.source,
    ],
    { timeout: 15000 },
  )
  const info = JSON.parse(stdout) as {
    streams?: Array<Record<string, string | number | undefined>>
    format?: { duration?: string }
  }
  const s = info.streams?.[0]
  if (!s) throw new Error('No audio stream')
  const sampleRate = Math.min(Number(s.sample_rate) || 44100, MAX_SAMPLE_RATE)
  const channels = Math.min(Number(s.channels) || 2, 2)
  const depth = Number(s.bits_per_raw_sample) || Number(s.bits_per_sample) || 16
  const duration = Number(info.format?.duration) || Number(s.duration) || 0
  if (!duration) throw new Error('Unknown duration')
  const frames = Math.max(0, Math.floor((duration - stream.offset) * sampleRate))
  return { sampleRate, channels, bits: depth > 16 ? 24 : 16, frames }
}

function wavHeader(f: PcmFormat): Buffer {
  const blockAlign = f.channels * (f.bits / 8)
  const dataBytes = f.frames * blockAlign
  const h = Buffer.alloc(HEADER_BYTES)
  h.write('RIFF', 0)
  h.writeUInt32LE(36 + dataBytes, 4)
  h.write('WAVE', 8)
  h.write('fmt ', 12)
  h.writeUInt32LE(16, 16)
  h.writeUInt16LE(1, 20)
  h.writeUInt16LE(f.channels, 22)
  h.writeUInt32LE(f.sampleRate, 24)
  h.writeUInt32LE(f.sampleRate * blockAlign, 28)
  h.writeUInt16LE(blockAlign, 32)
  h.writeUInt16LE(f.bits, 34)
  h.write('data', 36)
  h.writeUInt32LE(dataBytes, 40)
  return h
}

async function serve(req: FastifyRequest, reply: FastifyReply) {
  const { key } = req.params as { key: string }
  const stream = streams.get(key.replace(/\.wav$/, ''))
  if (!stream || stream.expires < Date.now()) {
    return reply.code(404).send({ error: 'Stream expired' })
  }
  stream.format ??= probe(stream)
  let f: PcmFormat
  try {
    f = await stream.format
  } catch (err) {
    stream.format = undefined
    req.log.warn({ err: String(err) }, 'renderer offset stream probe failed')
    return reply.code(502).send({ error: 'Could not read track' })
  }

  const header = wavHeader(f)
  const blockAlign = f.channels * (f.bits / 8)
  const total = HEADER_BYTES + f.frames * blockAlign

  let start = 0
  let end = total - 1
  const range = /bytes=(\d*)-(\d*)/.exec(String(req.headers.range || ''))
  if (range && (range[1] || range[2])) {
    if (range[1]) {
      start = Number(range[1])
      if (range[2]) end = Math.min(Number(range[2]), total - 1)
    } else {
      start = Math.max(0, total - Number(range[2]))
    }
    if (start >= total || start > end) {
      reply.code(416).header('Content-Range', `bytes */${total}`)
      return reply.send()
    }
  }
  const length = end - start + 1

  const headers: Record<string, string | number> = {
    'Content-Type': 'audio/wav',
    'Content-Length': length,
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'no-store',
    'transferMode.dlna.org': 'Streaming',
    'contentFeatures.dlna.org':
      'DLNA.ORG_OP=01;DLNA.ORG_CI=1;DLNA.ORG_FLAGS=01700000000000000000000000000000',
  }
  if (range) headers['Content-Range'] = `bytes ${start}-${end}/${total}`
  reply.raw.writeHead(range ? 206 : 200, headers)
  if (req.method === 'HEAD' || length <= 0) {
    reply.raw.end()
    return reply
  }

  let remaining = length
  const write = (chunk: Buffer) => {
    if (remaining <= 0) return
    const part = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk
    remaining -= part.length
    return reply.raw.write(part)
  }

  if (start < HEADER_BYTES) write(header.subarray(start, Math.min(HEADER_BYTES, end + 1)))
  if (remaining <= 0) {
    reply.raw.end()
    return reply
  }

  const pcmStart = Math.max(0, start - HEADER_BYTES)
  const startFrame = Math.floor(pcmStart / blockAlign)
  let skip = pcmStart - startFrame * blockAlign

  const ff = spawn(
    'ffmpeg',
    [
      '-hide_banner',
      '-loglevel',
      'error',
      '-ss',
      (stream.offset + startFrame / f.sampleRate).toFixed(6),
      '-i',
      stream.source,
      '-map',
      '0:a:0',
      '-ac',
      String(f.channels),
      '-ar',
      String(f.sampleRate),
      '-f',
      f.bits === 24 ? 's24le' : 's16le',
      'pipe:1',
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] },
  )
  let stderr = ''
  ff.stderr.on('data', (d: Buffer) => {
    if (stderr.length < 2000) stderr += d.toString()
  })
  ff.stdout.on('data', (chunk: Buffer) => {
    if (skip) {
      const n = Math.min(skip, chunk.length)
      chunk = chunk.subarray(n)
      skip -= n
    }
    if (!chunk.length) return
    if (write(chunk) === false) {
      ff.stdout.pause()
      reply.raw.once('drain', () => ff.stdout.resume())
    }
    if (remaining <= 0) ff.kill('SIGKILL')
  })
  ff.on('close', (code) => {
    if (remaining > 0 && code !== 0) {
      if (!reply.raw.destroyed) {
        req.log.warn({ code, stderr: stderr.trim() }, 'renderer offset stream failed')
      }
      reply.raw.destroy()
      return
    }
    // Decoder came up a few frames short of the probed length — pad so Content-Length holds
    if (remaining > 0 && remaining <= f.sampleRate * blockAlign) {
      write(Buffer.alloc(remaining))
    }
    reply.raw.end()
  })
  reply.raw.on('close', () => ff.kill('SIGKILL'))
  return reply
}

export function registerOffsetStreamRoute(app: FastifyInstance) {
  app.get('/api/renderers/stream/:key', serve)
}
