/**
 * Server-driven playback on a UPnP renderer.
 *
 * The phone hands over a queue; from then on the server owns it: it loads
 * tracks on the renderer, pre-arms the next one (SetNextAVTransportURI) for
 * gapless transitions, scrobbles, and keeps going with the phone asleep.
 *
 * Each session shows up as a presence device (`renderer-<udn>`), so existing
 * remotes read its state and send commands through /api/presence unchanged.
 */

import {
  decodeXml,
  formatUpnpTime,
  parseUpnpTime,
  escapeXml,
  soap,
  type RendererInfo,
} from './renderers.js'
import {
  registerDevice,
  removeDevice,
  subscribeCommands,
  touchDevice,
  updateDeviceState,
  type PresenceCommand,
  type PresenceSong,
} from './presence.js'
import { TickPhase } from './tick-phase.js'
import { serverDiag } from './diag-log.js'

export type RendererMedia = {
  url: string
  /** Unique per load — identifies our track in the renderer's TrackURI */
  key: string
  mime: string
  /** Original file served as-is (byte-range seekable) vs a live transcode */
  raw: boolean
  /** Stream starts this many seconds into the track (renderer RelTime is relative to it) */
  offset: number
  coverUrl?: string
}

export type RendererContext = {
  userId: string
  media: (song: PresenceSong) => RendererMedia
  /** Seek by reloading from an offset stream instead of the renderer's own Seek */
  offsetSeek: boolean
  /** Stream starting mid-track; null when unsupported (fall back to renderer Seek) */
  offsetMedia: (song: PresenceSong, offset: number) => RendererMedia | null
  scrobble: (song: PresenceSong, submission: boolean) => Promise<void>
  /**
   * The song as the music server knows it now — a rescan (e.g. after beets
   * moves files) gives tracks new ids. null when it's gone for good.
   */
  relink: (song: PresenceSong) => Promise<PresenceSong | null>
}

type SubsonicSong = PresenceSong & { path?: string }

export type SubsonicResponse = {
  status?: string
  error?: { code?: number; message?: string }
  searchResult3?: { song?: SubsonicSong[] }
}

const norm = (s: string | undefined) =>
  (s || '')
    .normalize('NFKD')
    .toLowerCase()
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[^\p{L}\p{N}]+/gu, '')

/** Same recording under a new id: title + artist, and length when both know it */
export function matchSong(song: PresenceSong, candidates: SubsonicSong[]): PresenceSong | null {
  const title = norm(song.title)
  const artist = norm(song.artist)
  const fits = candidates.filter((c) => {
    if (norm(c.title) !== title) return false
    const a = norm(c.artist)
    if (artist && a && !a.includes(artist) && !artist.includes(a)) return false
    return !(song.duration && c.duration && Math.abs(song.duration - c.duration) > 3)
  })
  const best = fits.find((c) => norm(c.album) === norm(song.album)) ?? fits[0]
  if (!best) return null
  return {
    ...song,
    id: best.id,
    title: best.title,
    artist: best.artist,
    album: best.album,
    albumId: best.albumId,
    coverArt: best.coverArt,
    duration: best.duration ?? song.duration,
    suffix: best.suffix,
    size: best.size,
    bitRate: best.bitRate,
  }
}

export type RendererRepeat = 'off' | 'all' | 'one'

const POLL_MS = 1000
/** Renderers report STOPPED/old URIs for a few seconds after a load */
const LOAD_GRACE_MS = 8000
/** A stop this close to the end is a natural track end */
const END_SLOP_S = 4
/** Yamaha hangs its network player on streams shorter than its ~5s buffer */
const MIN_STREAM_TAIL_S = 10
/** Max volume increase per command (0–100) so a stray slider can't blast */
const MAX_VOLUME_STEP = 10
const VOLUME_POLL_EVERY = 5
const MAX_POLL_FAILURES = 5
const IDLE_RELEASE_MS = 30 * 60_000
const SCROBBLE_MIN_SECONDS = 240
const MAX_MISSING_SKIPS = 20

function shouldScrobble(position: number, duration: number): boolean {
  if (position >= SCROBBLE_MIN_SECONDS) return true
  return duration > 0 && position >= duration / 2
}

function didl(song: PresenceSong, media: RendererMedia): string {
  const remaining = song.duration ? Math.max(1, song.duration - media.offset) : 0
  const duration = remaining ? ` duration="${formatUpnpTime(remaining)}.000"` : ''
  const size = media.raw && song.size ? ` size="${song.size}"` : ''
  // UPnP bitrate is bytes/sec; renderers derive seek byte offsets from it
  const bytesPerSec =
    media.raw && song.size && song.duration
      ? Math.round(song.size / song.duration)
      : media.raw && song.bitRate
        ? song.bitRate * 125
        : 0
  const bitrate = bytesPerSec ? ` bitrate="${bytesPerSec}"` : ''
  // Without DLNA.ORG_OP=01 renderers won't byte-seek; they re-fetch from 0 and stall
  const dlna = media.raw
    ? 'DLNA.ORG_OP=01;DLNA.ORG_CI=0;DLNA.ORG_FLAGS=01700000000000000000000000000000'
    : 'DLNA.ORG_OP=00;DLNA.ORG_CI=1;DLNA.ORG_FLAGS=01700000000000000000000000000000'
  return (
    '<DIDL-Lite xmlns="urn:schemas-upnp-org:metadata-1-0/DIDL-Lite/" ' +
    'xmlns:dc="http://purl.org/dc/elements/1.1/" ' +
    'xmlns:upnp="urn:schemas-upnp-org:metadata-1-0/upnp/">' +
    `<item id="${escapeXml(song.id)}" parentID="0" restricted="1">` +
    `<dc:title>${escapeXml(song.title || 'Unknown')}</dc:title>` +
    (song.artist
      ? `<dc:creator>${escapeXml(song.artist)}</dc:creator><upnp:artist>${escapeXml(song.artist)}</upnp:artist>`
      : '') +
    (song.album ? `<upnp:album>${escapeXml(song.album)}</upnp:album>` : '') +
    (media.coverUrl
      ? `<upnp:albumArtURI>${escapeXml(media.coverUrl)}</upnp:albumArtURI>`
      : '') +
    '<upnp:class>object.item.audioItem.musicTrack</upnp:class>' +
    `<res protocolInfo="http-get:*:${media.mime}:${dlna}"${duration}${size}${bitrate}>${escapeXml(media.url)}</res>` +
    '</item></DIDL-Lite>'
  )
}

function shuffled<T>(arr: T[]): T[] {
  const a = [...arr]
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1))
    ;[a[i], a[j]] = [a[j], a[i]]
  }
  return a
}

export function rendererDeviceId(r: Pick<RendererInfo, 'id'>): string {
  return `renderer-${r.id}`
}

/** A Cirrus stream the renderer is still playing with no session driving it */
export type LiveStream = {
  song: PresenceSong
  uri: string
  key: string
  /** Offset streams die with the server process that created them */
  offsetStream: boolean
  playing: boolean
  /** Relative to the start of the stream */
  position: number
  /** Of the stream — for offset streams, what was left of the track */
  duration: number
}

function didlField(didlXml: string, name: string): string | undefined {
  const m = new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`).exec(didlXml)
  return m ? decodeXml(m[1].trim()) || undefined : undefined
}

/**
 * Sessions live in memory, so a server restart orphans whatever the renderer
 * was playing. Recognise our own stream URLs so a controller can pick the
 * track up where it is instead of reloading it.
 */
export async function probeLiveStream(renderer: RendererInfo): Promise<LiveStream | null> {
  const transport = await soap(renderer.avTransportUrl, 'AVTransport', 'GetTransportInfo')
  const state = transport.CurrentTransportState
  if (state !== 'PLAYING' && state !== 'PAUSED_PLAYBACK') return null
  const pos = await soap(renderer.avTransportUrl, 'AVTransport', 'GetPositionInfo')
  const uri = pos.TrackURI
  let url: URL
  try {
    url = new URL(uri)
  } catch {
    return null
  }
  const offsetKey = /\/api\/renderers\/stream\/([^/.]+)\.wav$/.exec(url.pathname)?.[1]
  const direct =
    /\/rest\/stream(\.view)?$/.test(url.pathname) && url.searchParams.get('c') === 'Cirrus'
  if (!offsetKey && !direct) return null

  // didl() puts the song id on the item, which covers offset streams too
  const meta = pos.TrackMetaData || ''
  const songId = /<item\s[^>]*\bid="([^"]+)"/.exec(meta)?.[1] ?? url.searchParams.get('id')
  if (!songId) return null
  const duration = parseUpnpTime(pos.TrackDuration)
  return {
    song: {
      id: decodeXml(songId),
      title: didlField(meta, 'dc:title') || 'Unknown',
      artist: didlField(meta, 'upnp:artist') ?? didlField(meta, 'dc:creator'),
      album: didlField(meta, 'upnp:album'),
      duration: !offsetKey && duration ? duration : undefined,
    },
    uri,
    key: offsetKey || url.searchParams.get('s') || url.searchParams.get('n') || uri,
    offsetStream: Boolean(offsetKey),
    playing: state === 'PLAYING',
    position: parseUpnpTime(pos.RelTime),
    duration,
  }
}

class RendererSession {
  readonly deviceId: string
  queue: PresenceSong[] = []
  index = -1
  repeat: RendererRepeat = 'all'
  shuffle = false
  /** What the controller asked for — distinguishes a natural end from a takeover */
  wantPlaying = false
  isPlaying = false
  position = 0
  duration = 0
  volume = 0.5
  muted = false
  current: RendererMedia | null = null
  next: { media: RendererMedia; index: number } | null = null
  /** Renderer still has `current` open (playing or paused), per the last poll */
  loadedOnRenderer = false
  loadedAt = 0
  scrobbled = false
  lastActive = Date.now()
  pollCount = 0
  pollFailures = 0
  released = false
  /** Ids the music server confirmed this session */
  private known = new Set<string>()
  /** Stale id → the song it became; controllers keep sending the old ids */
  private relinked = new Map<string, PresenceSong>()
  /** Sub-second RelTime (relative to `current.offset`) while playing */
  private phase = new TickPhase()

  private timer: ReturnType<typeof setTimeout> | null = null
  private unsubCommands: (() => void) | null = null
  private chain: Promise<unknown> = Promise.resolve()

  constructor(
    readonly renderer: RendererInfo,
    public ctx: RendererContext,
  ) {
    this.deviceId = rendererDeviceId(renderer)
    this.register()
    this.schedulePoll(POLL_MS)
  }

  private schedulePoll(delay: number) {
    if (this.released) return
    this.timer = setTimeout(() => {
      void this.run(() => this.poll()).finally(() => {
        this.schedulePoll(this.phase.nextPollDelay(Date.now(), POLL_MS))
      })
    }, delay)
  }

  /** Serialize every renderer operation — UPnP devices hate overlapping calls */
  exec<T>(fn: () => Promise<T>): Promise<T> {
    const result = this.chain.then(fn)
    this.chain = result.catch(() => undefined)
    return result
  }

  /** `exec` for background work: logs instead of rejecting */
  run<T>(fn: () => Promise<T>): Promise<T | undefined> {
    return this.exec(fn).catch((err) => {
      console.warn(`[renderer ${this.renderer.name}]`, err instanceof Error ? err.message : err)
      return undefined
    })
  }

  private register() {
    this.unsubCommands?.()
    registerDevice({
      userId: this.ctx.userId,
      deviceId: this.deviceId,
      name: this.renderer.name,
      platform: 'renderer',
    })
    this.unsubCommands = subscribeCommands(this.ctx.userId, this.deviceId, (cmd) => {
      void this.run(() => this.command(cmd))
    })
  }

  private av(action: string, args: Record<string, string | number> = {}) {
    return soap(this.renderer.avTransportUrl, 'AVTransport', action, args)
  }

  private rc(
    action: string,
    args: Record<string, string | number> = {},
  ): Promise<Record<string, string>> {
    if (!this.renderer.renderingControlUrl) return Promise.resolve({})
    return soap(this.renderer.renderingControlUrl, 'RenderingControl', action, args)
  }

  private nextIndexFor(i: number): number | null {
    if (!this.queue.length) return null
    if (i + 1 < this.queue.length) return i + 1
    return this.repeat === 'all' ? 0 : null
  }

  /** Queue entry `i` with a playable id — stale ones are swapped for their new id */
  private async playable(i: number): Promise<PresenceSong | null> {
    const song = this.queue[i]
    if (!song || this.known.has(song.id)) return song ?? null
    const live = await this.ctx.relink(song)
    if (!live) {
      console.warn(`[renderer ${this.renderer.name}] ${song.title}: not on the music server`)
      return null
    }
    this.known.add(live.id)
    if (live.id !== song.id) {
      this.relinked.set(song.id, live)
      this.queue = this.queue.map((s) => (s.id === song.id ? live : s))
    }
    return live
  }

  private ours(uri: string | undefined, media: RendererMedia | null): boolean {
    return Boolean(uri && media && uri.includes(media.key))
  }

  async setQueue(
    songs: PresenceSong[],
    index: number,
    opts: { startTime?: number; playing?: boolean; repeat?: RendererRepeat },
  ) {
    const before = this.queue[this.index]
    songs = songs.map((s) => this.relinked.get(s.id) ?? s)
    this.queue = songs
    if (opts.repeat) this.repeat = opts.repeat
    const target = songs[index]
    if (!target) {
      await this.stop()
      return
    }
    const sameTrack = Boolean(
      before && this.current && this.loadedOnRenderer && before.id === target.id,
    )
    this.index = index
    if (sameTrack) {
      await this.armNext()
      if (opts.playing === true && !this.isPlaying) await this.play()
      if (opts.playing === false && this.isPlaying) await this.pause()
      this.publish()
      return
    }
    await this.load(index, opts.startTime ?? 0, opts.playing ?? true)
  }

  /** Drive a stream the renderer is already playing without reloading it */
  async adopt(live: LiveStream, songs: PresenceSong[], index: number, repeat?: RendererRepeat) {
    let i = songs.findIndex((s, j) => j >= index && s.id === live.song.id)
    if (i < 0) i = songs.findIndex((s) => s.id === live.song.id)
    if (i < 0) {
      songs = [live.song, ...songs.slice(index + 1)]
      i = 0
    }
    if (repeat) this.repeat = repeat
    this.queue = songs
    this.index = i
    this.known.add(live.song.id)
    if (live.offsetStream) {
      // Its ffmpeg is gone — the renderer stops once its buffer drains, so
      // reopen the same spot now rather than let it fall silent
      const full = songs[i].duration || 0
      const offset = full && live.duration ? Math.max(0, full - live.duration) : 0
      const at = offset + live.position
      this.scrobbled = shouldScrobble(at, full)
      this.lastActive = Date.now()
      await this.load(i, at, live.playing, true)
      return
    }
    serverDiag('renderer-adopt', {
      device: this.deviceId,
      songId: songs[i].id,
      title: songs[i].title,
      at: Math.round(live.position),
      playing: live.playing,
    })
    this.current = { url: live.uri, key: live.key, mime: '', raw: true, offset: 0 }
    this.next = null
    this.loadedOnRenderer = true
    this.loadedAt = 0
    this.position = live.position
    this.duration = live.duration || songs[i].duration || 0
    this.phase.reset()
    // The previous run already scrobbled anything past the threshold
    this.scrobbled = shouldScrobble(live.position, this.duration)
    this.wantPlaying = live.playing
    this.isPlaying = live.playing
    this.lastActive = Date.now()
    await this.armNext()
    this.publish()
  }

  /** `seeking`: same track reopened at a new position — keep scrobble state */
  private async load(index: number, startTime: number, play: boolean, seeking = false) {
    let song = await this.playable(index)
    // A dead id would leave the receiver showing "Unable to play" — skip it
    for (let skips = 0; !song && skips < MAX_MISSING_SKIPS; skips++) {
      const ni = this.nextIndexFor(index)
      if (ni == null || ni === index) break
      index = ni
      startTime = 0
      seeking = false
      song = await this.playable(index)
    }
    if (!song) {
      this.wantPlaying = false
      this.isPlaying = false
      this.publish()
      return
    }
    if (song.duration && startTime > song.duration - MIN_STREAM_TAIL_S) {
      startTime = Math.max(0, song.duration - MIN_STREAM_TAIL_S)
    }
    const offsetMedia = startTime > 1 ? this.ctx.offsetMedia(song, startTime) : null
    const media = offsetMedia ?? this.ctx.media(song)
    serverDiag('renderer-load', {
      device: this.deviceId,
      songId: song.id,
      title: song.title,
      at: startTime,
      seeking,
      raw: media.raw,
      offset: media.offset,
    })
    this.next = null
    await this.av('SetAVTransportURI', {
      CurrentURI: media.url,
      CurrentURIMetaData: didl(song, media),
    })
    this.current = media
    this.loadedOnRenderer = true
    this.index = index
    this.loadedAt = Date.now()
    this.position = startTime
    this.phase.reset()
    this.duration = song.duration || 0
    if (!seeking) this.scrobbled = false
    this.wantPlaying = play
    if (play) {
      await this.av('Play', { Speed: 1 })
      this.isPlaying = true
      this.lastActive = Date.now()
      if (!seeking) void this.ctx.scrobble(song, false).catch(() => {})
    } else {
      this.isPlaying = false
    }
    if (startTime > 1 && !offsetMedia) await this.seekWhenReady(startTime)
    await this.armNext()
    this.publish()
  }

  /**
   * Renderers report PLAYING before the stream is open and silently drop
   * seeks until then — retry until the position actually lands.
   */
  private async seekWhenReady(t: number) {
    const target = formatUpnpTime(t)
    for (let i = 0; i < 16; i++) {
      await new Promise((r) => setTimeout(r, i === 0 ? 300 : 500))
      const pos = await this.av('GetPositionInfo').catch(() => null)
      const rel = parseUpnpTime(pos?.RelTime)
      if (rel >= t - 2) {
        this.position = rel
        this.phase.reset()
        return
      }
      if (!this.ours(pos?.TrackURI, this.current)) continue
      await this.av('Seek', { Unit: 'REL_TIME', Target: target }).catch(() => {})
    }
  }

  private async armNext() {
    const ni = this.nextIndexFor(this.index)
    if (ni == null || ni === this.index) {
      if (this.next) {
        this.next = null
        await this.av('SetNextAVTransportURI', {
          NextURI: '',
          NextURIMetaData: '',
        }).catch(() => {})
      }
      return
    }
    if (this.next && this.next.index === ni && this.known.has(this.queue[ni].id)) return
    const song = await this.playable(ni)
    if (!song) {
      // Let the track end; load() skips past the missing one
      this.next = null
      await this.av('SetNextAVTransportURI', { NextURI: '', NextURIMetaData: '' }).catch(() => {})
      return
    }
    const media = this.ctx.media(song)
    try {
      await this.av('SetNextAVTransportURI', {
        NextURI: media.url,
        NextURIMetaData: didl(song, media),
      })
      this.next = { media, index: ni }
    } catch {
      // Renderer without gapless support — poll() advances on track end
      this.next = null
    }
  }

  private onTrackStarted() {
    const song = this.queue[this.index]
    this.scrobbled = false
    this.loadedAt = Date.now()
    this.position = 0
    this.phase.reset()
    this.duration = song?.duration || 0
    if (song) void this.ctx.scrobble(song, false).catch(() => {})
  }

  private async poll() {
    if (this.released) return
    if (!touchDevice(this.ctx.userId, this.deviceId)) this.register()

    let transport: Record<string, string>
    let position: Record<string, string>
    let posSentAt: number
    let posReceivedAt: number
    try {
      // Position first: the poll is scheduled for when this request goes out
      posSentAt = Date.now()
      position = await this.av('GetPositionInfo')
      posReceivedAt = Date.now()
      transport = await this.av('GetTransportInfo')
      if (this.pollCount++ % VOLUME_POLL_EVERY === 0) {
        const vol = await this.rc('GetVolume', { Channel: 'Master' }).catch(() => null)
        if (vol?.CurrentVolume) this.volume = Number(vol.CurrentVolume) / 100
        const mute = await this.rc('GetMute', { Channel: 'Master' }).catch(() => null)
        if (mute?.CurrentMute) this.muted = mute.CurrentMute === '1'
      }
      this.pollFailures = 0
    } catch {
      if (++this.pollFailures >= MAX_POLL_FAILURES && this.isPlaying) {
        serverDiag('renderer-unreachable', { device: this.deviceId, failures: this.pollFailures })
        this.isPlaying = false
        this.publish()
      }
      return
    }

    const state = transport.CurrentTransportState
    const uri = position.TrackURI
    const rel = parseUpnpTime(position.RelTime)
    const inGrace = Date.now() - this.loadedAt < LOAD_GRACE_MS

    // Some renderers (Yamaha) switch TrackURI to the pre-armed track a few
    // seconds early while the old one plays out — wait for RelTime to reset.
    const onNext = Boolean(this.next && this.ours(uri, this.next.media))
    const curRel = this.position - (this.current?.offset ?? 0)
    const nearEnd = this.duration > 0 && this.duration - this.position <= 3
    const restarted = rel < curRel - 2 || (rel <= 1 && curRel <= 3 && nearEnd)
    const playingOut = onNext && !restarted

    // Renderer moved on to the pre-armed track by itself (gapless)
    if (this.next && onNext && restarted) {
      if (!this.scrobbled) {
        const prev = this.queue[this.index]
        if (prev && shouldScrobble(this.position + END_SLOP_S, this.duration)) {
          void this.ctx.scrobble(prev, true).catch(() => {})
        }
      }
      const prevAt = Math.round(this.position)
      this.index = this.next.index
      this.current = this.next.media
      this.next = null
      serverDiag('renderer-advance', {
        device: this.deviceId,
        songId: this.queue[this.index]?.id,
        title: this.queue[this.index]?.title,
        prevAt,
      })
      this.onTrackStarted()
      await this.armNext()
    }

    const ours = this.ours(uri, this.current) || playingOut
    const stopped = state === 'STOPPED' || state === 'NO_MEDIA_PRESENT'
    // Stopped renderers zero RelTime — keep the last position to detect a natural end
    this.loadedOnRenderer = inGrace || (ours && !stopped)
    if (ours && !stopped) {
      const offset = this.current?.offset ?? 0
      this.position = offset + rel
      const dur = playingOut || offset ? 0 : parseUpnpTime(position.TrackDuration)
      if (dur > 0) this.duration = dur
    }

    if (state === 'PLAYING') {
      if (ours || inGrace) {
        this.isPlaying = true
      } else {
        // Another app / input took over the renderer — stop driving it
        this.wantPlaying = false
        this.isPlaying = false
      }
    } else if (state === 'PAUSED_PLAYBACK') {
      if (!inGrace) {
        this.isPlaying = false
        this.wantPlaying = false
      }
    } else if (stopped) {
      if (this.wantPlaying && !inGrace) {
        const ended = this.duration > 0 && this.position >= this.duration - END_SLOP_S
        if (ended) {
          await this.advanceAfterEnd()
          return
        }
        this.wantPlaying = false
      }
      if (!inGrace) this.isPlaying = false
    }

    if (this.isPlaying) {
      this.lastActive = Date.now()
      const song = this.queue[this.index]
      if (song && !this.scrobbled && shouldScrobble(this.position, this.duration)) {
        this.scrobbled = true
        void this.ctx.scrobble(song, true).catch(() => {})
      }
    }

    if (this.isPlaying && ours && state === 'PLAYING') {
      this.phase.observe(rel, posSentAt, posReceivedAt)
    } else {
      this.phase.reset()
    }

    this.publish()

    if (!this.isPlaying && Date.now() - this.lastActive > IDLE_RELEASE_MS) {
      this.release()
    }
  }

  private async advanceAfterEnd() {
    const song = this.queue[this.index]
    if (song && !this.scrobbled) {
      this.scrobbled = true
      void this.ctx.scrobble(song, true).catch(() => {})
    }
    if (this.repeat === 'one') {
      await this.load(this.index, 0, true)
      return
    }
    const ni = this.nextIndexFor(this.index)
    if (ni == null) {
      this.wantPlaying = false
      this.isPlaying = false
      this.position = 0
      this.publish()
      return
    }
    await this.load(ni, 0, true)
  }

  async play() {
    // Renderers drop the HTTP connection while paused and resume with a bad
    // byte range — reopen at the paused position instead of trusting Play
    const reopen = !this.current || !this.loadedOnRenderer || (this.ctx.offsetSeek && !this.isPlaying)
    if (reopen) {
      if (this.queue[this.index]) await this.load(this.index, this.position, true, true)
      return
    }
    await this.av('Play', { Speed: 1 })
    this.wantPlaying = true
    this.isPlaying = true
    this.lastActive = Date.now()
    this.phase.reset()
  }

  async pause() {
    await this.av('Pause')
    this.wantPlaying = false
    this.isPlaying = false
    this.phase.reset()
  }

  async seek(t: number) {
    const target = Math.max(0, this.duration > 0 ? Math.min(t, this.duration - 1) : t)
    if (this.ctx.offsetSeek && this.queue[this.index]) {
      await this.load(this.index, target, this.wantPlaying || this.isPlaying, true)
      return
    }
    await this.av('Seek', { Unit: 'REL_TIME', Target: formatUpnpTime(target) })
    this.position = target
    this.phase.reset()
  }

  private async command(cmd: PresenceCommand) {
    switch (cmd.type) {
      case 'play':
        await this.play()
        break
      case 'pause':
        await this.pause()
        break
      case 'toggle':
        if (this.isPlaying) await this.pause()
        else await this.play()
        break
      case 'next': {
        const ni =
          this.index + 1 < this.queue.length
            ? this.index + 1
            : this.repeat !== 'off' && this.queue.length
              ? 0
              : null
        if (ni != null) await this.load(ni, 0, true)
        break
      }
      case 'prev': {
        if (this.position > 3 || !this.queue.length) {
          await this.seek(0)
          break
        }
        const pi = this.index > 0 ? this.index - 1 : this.queue.length - 1
        await this.load(pi, 0, true)
        break
      }
      case 'seek':
        if (typeof cmd.value === 'number') await this.seek(cmd.value)
        break
      case 'volume': {
        if (typeof cmd.value !== 'number') break
        const current = Math.round(this.volume * 100)
        const wanted = Math.round(Math.min(1, Math.max(0, cmd.value)) * 100)
        const target = Math.min(wanted, current + MAX_VOLUME_STEP)
        await this.rc('SetVolume', { Channel: 'Master', DesiredVolume: target })
        this.volume = target / 100
        break
      }
      case 'mute':
        await this.rc('SetMute', { Channel: 'Master', DesiredMute: cmd.value ? 1 : 0 })
        this.muted = Boolean(cmd.value)
        break
      case 'repeat':
        if (cmd.value === 'off' || cmd.value === 'all' || cmd.value === 'one') {
          this.repeat = cmd.value
          await this.armNext()
        }
        break
      case 'shuffle': {
        this.shuffle = Boolean(cmd.value)
        if (this.shuffle && this.index >= 0) {
          const head = this.queue.slice(0, this.index + 1)
          this.queue = [...head, ...shuffled(this.queue.slice(this.index + 1))]
          await this.armNext()
        }
        break
      }
      case 'rate': {
        if (typeof cmd.value !== 'string') break
        const sep = cmd.value.lastIndexOf(':')
        const rating = Number(cmd.value.slice(sep + 1))
        if (sep <= 0 || !Number.isInteger(rating) || rating < 0 || rating > 5) break
        const songId = cmd.value.slice(0, sep)
        this.queue = this.queue.map((s) =>
          s.id === songId ? { ...s, userRating: rating } : s,
        )
        break
      }
      default:
        break
    }
    this.publish()
  }

  publish() {
    if (this.released) return
    const song = this.queue[this.index] ?? null
    const now = Date.now()
    const offset = this.current?.offset ?? 0
    const fine = this.isPlaying ? this.phase.positionAt(now) : null
    // The whole-second position is authoritative; only refine within it
    const currentTime =
      fine != null && Math.abs(offset + fine - this.position - 0.5) <= 2
        ? offset + fine
        : this.position
    updateDeviceState(this.ctx.userId, this.deviceId, {
      song,
      isPlaying: this.isPlaying,
      currentTime,
      updatedAt: now,
      duration: this.duration || song?.duration || 0,
      volume: this.volume,
      muted: this.muted,
      shuffle: this.shuffle,
      repeat: this.repeat,
      queueIndex: this.index,
      queuePreview: this.queue.slice(this.index + 1, this.index + 6),
    })
  }

  async stop() {
    await this.av('Stop').catch(() => {})
    this.release()
  }

  release() {
    if (this.released) return
    this.released = true
    if (this.timer) clearTimeout(this.timer)
    this.unsubCommands?.()
    removeDevice(this.ctx.userId, this.deviceId)
    sessions.delete(this.renderer.id)
  }
}

const sessions = new Map<string, RendererSession>()

export function getRendererSession(rendererId: string): RendererSession | null {
  return sessions.get(rendererId) ?? null
}

/** One controller per renderer — a new owner replaces the old session */
export function ensureRendererSession(
  renderer: RendererInfo,
  ctx: RendererContext,
): RendererSession {
  const existing = sessions.get(renderer.id)
  if (existing && existing.ctx.userId === ctx.userId) {
    existing.ctx = ctx
    return existing
  }
  existing?.release()
  const session = new RendererSession(renderer, ctx)
  sessions.set(renderer.id, session)
  return session
}

export function rendererSessionSummary(rendererId: string, userId: string) {
  const s = sessions.get(rendererId)
  if (!s) return null
  return {
    mine: s.ctx.userId === userId,
    isPlaying: s.isPlaying,
    songId: s.queue[s.index]?.id ?? null,
  }
}
