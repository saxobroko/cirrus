/**
 * CarPlay bridge.
 *
 * The native CarPlay scene renders list templates but owns no library or
 * playback logic. It asks this module for pages (`browse`) and actions
 * (`play`) over the CarPlay plugin, so CarPlay reuses the web player's auth,
 * LAN/WAN routing, queue and scrobbling.
 */
import { Capacitor, registerPlugin } from '@capacitor/core'
import {
  coverArtUrl,
  getAlbum,
  getAlbumList2,
  getArtist,
  getArtists,
  getPlaylist,
  getPlaylists,
  getStarred2,
  musicDirectHeaders,
} from '../api/subsonic'
import type { Album, AlbumListType, Artist, ServerConfig, Song } from '../api/types'
import { useConfigStore } from '../stores/config'
import { useHistoryStore } from '../stores/history'
import { useLikedStore } from '../stores/liked'
import { type QueueSource, usePlayerStore } from '../stores/player'
import { getHostAccessHeaders } from './api-base'
import { cachedCoverSrc } from './cover-cache'
import { formatDuration } from './format'

interface PlayTarget {
  node: string
  songId?: string
  index?: number
  shuffle?: boolean
}

interface CarPlayRow {
  title: string
  subtitle?: string
  artworkUrl?: string
  /** SF Symbol shown when there's no artwork */
  symbol?: string
  /** Node to push when tapped */
  browse?: string
  /** Action to run when tapped */
  play?: PlayTarget
  playing?: boolean
}

interface CarPlayPage {
  title: string
  sections: { title?: string; items: CarPlayRow[] }[]
  artworkHeaders?: Record<string, string>
  emptyMessage?: string
}

type CarPlayRequest =
  | ({ requestId: string; action: 'browse' } & { node: string })
  | ({ requestId: string; action: 'play' } & PlayTarget)

interface CarPlayPlugin {
  ready(): Promise<void>
  respond(opts: { requestId: string; result?: object; error?: string }): Promise<void>
  invalidate(): Promise<void>
  syncSession(opts: object): Promise<void>
  sceneState(): Promise<{ connected: boolean }>
  addListener(
    event: 'request' | 'scene' | 'takeover',
    cb: (payload: CarPlayRequest | { connected?: boolean }) => void,
  ): Promise<{ remove: () => Promise<void> }>
}

const CarPlay = registerPlugin<CarPlayPlugin>('CarPlay')

const SERVER_WAIT_MS = 10_000
const HOME_RAIL_COUNT = 8
const ALBUM_LIST_SIZE = 100
const QUEUE_AHEAD = 60
const ARTWORK_PX = 200

const ALBUM_LISTS: { type: AlbumListType; title: string; symbol: string }[] = [
  { type: 'newest', title: 'Recently added', symbol: 'sparkles' },
  { type: 'recent', title: 'Recently played', symbol: 'clock.arrow.circlepath' },
  { type: 'frequent', title: 'Most played', symbol: 'flame.fill' },
  { type: 'starred', title: 'Starred', symbol: 'star.fill' },
  { type: 'random', title: 'Random', symbol: 'dice.fill' },
  { type: 'alphabeticalByName', title: 'A–Z', symbol: 'textformat' },
]

interface SongList {
  songs: Song[]
  source: QueueSource
  label: string
  sourceId?: string
}

/** Tracks from the last page shown per node, so a tap plays without refetching. */
const songLists = new Map<string, SongList>()
let artistsCache: { serverKey: string; artists: Artist[] } | null = null

function serverKey(cfg: ServerConfig): string {
  return `${cfg.url}|${cfg.username}`
}

function waitForServer(): Promise<ServerConfig> {
  const current = useConfigStore.getState().server
  if (current) return Promise.resolve(current)
  return new Promise((resolve, reject) => {
    const timer = window.setTimeout(() => {
      unsubscribe()
      reject(new Error('Open Cirrus on your iPhone and sign in to your music server.'))
    }, SERVER_WAIT_MS)
    const unsubscribe = useConfigStore.subscribe((s) => {
      if (!s.server) return
      window.clearTimeout(timer)
      unsubscribe()
      resolve(s.server)
    })
  })
}

function art(cfg: ServerConfig, id: string | undefined): string | undefined {
  // Prefer on-disk when available; CarPlay still accepts capacitor file URLs
  // for rows that were already cached with downloads / browsing.
  return cachedCoverSrc(id, ARTWORK_PX) ?? coverArtUrl(cfg, id, ARTWORK_PX) ?? undefined
}

function currentSongId(): string | undefined {
  const s = usePlayerStore.getState()
  return s.queue[s.queueIndex]?.id
}

function albumRow(cfg: ServerConfig, album: Album, subtitle?: string): CarPlayRow {
  return {
    title: album.name,
    subtitle: subtitle ?? album.artist,
    artworkUrl: art(cfg, album.coverArt || album.id),
    browse: `album:${album.id}`,
  }
}

function songRows(cfg: ServerConfig, node: string, songs: Song[], withArt: boolean): CarPlayRow[] {
  const playingId = currentSongId()
  return songs.map((song) => ({
    title: song.title,
    subtitle: [song.artist, song.duration ? formatDuration(song.duration) : '']
      .filter(Boolean)
      .join(' · '),
    artworkUrl: withArt ? art(cfg, song.coverArt || song.albumId) : undefined,
    symbol: 'music.note',
    play: { node, songId: song.id },
    playing: song.id === playingId,
  }))
}

/** Track list page with a Shuffle row on top; remembers the tracks for `play`. */
function songPage(
  cfg: ServerConfig,
  node: string,
  title: string,
  songs: Song[],
  source: QueueSource,
  withArt: boolean,
  sourceId?: string,
): CarPlayPage {
  songLists.set(node, { songs, source, label: title, sourceId })
  const shuffle: CarPlayRow = {
    title: 'Shuffle',
    symbol: 'shuffle',
    play: { node, shuffle: true },
  }
  return {
    title,
    sections: songs.length
      ? [{ items: [shuffle] }, { items: songRows(cfg, node, songs, withArt) }]
      : [],
    emptyMessage: 'No songs',
  }
}

function artistLetter(name: string): string {
  const first = name.trim().charAt(0).toUpperCase()
  return /[A-Z]/.test(first) ? first : '#'
}

async function loadArtists(cfg: ServerConfig): Promise<Artist[]> {
  const key = serverKey(cfg)
  if (artistsCache?.serverKey === key) return artistsCache.artists
  const artists = await getArtists(cfg)
  artistsCache = { serverKey: key, artists }
  return artists
}

async function likedSongs(cfg: ServerConfig): Promise<Song[]> {
  const liked = useLikedStore.getState()
  if (liked.hydrated) return liked.songs
  return (await getStarred2(cfg)).song ?? []
}

async function browse(node: string): Promise<CarPlayPage> {
  const cfg = await waitForServer()
  const [kind, arg = ''] = splitNode(node)

  switch (kind) {
    case 'home': {
      const liked = useLikedStore.getState().songs.length
      const recent = useHistoryStore.getState().recentAlbums.slice(0, HOME_RAIL_COUNT)
      const newest = await getAlbumList2(cfg, 'newest', HOME_RAIL_COUNT).catch(() => [])
      return {
        title: 'Home',
        sections: [
          {
            items: [
              { title: 'Shuffle all', subtitle: 'Endless random mix', symbol: 'shuffle', play: { node: 'radio' } },
              {
                title: 'Liked songs',
                subtitle: liked ? `${liked} songs` : undefined,
                symbol: 'heart.fill',
                browse: 'liked',
              },
            ],
          },
          { title: 'Jump back in', items: recent.map((a) => albumRow(cfg, a)) },
          { title: 'Recently added', items: newest.map((a) => albumRow(cfg, a)) },
        ],
      }
    }

    case 'playlists': {
      const playlists = await getPlaylists(cfg)
      return {
        title: 'Playlists',
        sections: [
          {
            items: playlists.map((p) => ({
              title: p.name,
              subtitle: p.songCount != null ? `${p.songCount} songs` : undefined,
              artworkUrl: art(cfg, p.coverArt),
              symbol: 'music.note.list',
              browse: `playlist:${p.id}`,
            })),
          },
        ],
        emptyMessage: 'No playlists',
      }
    }

    case 'albums': {
      if (!arg) {
        return {
          title: 'Albums',
          sections: [
            {
              items: ALBUM_LISTS.map((l) => ({
                title: l.title,
                symbol: l.symbol,
                browse: `albums:${l.type}`,
              })),
            },
          ],
        }
      }
      const list = ALBUM_LISTS.find((l) => l.type === arg)
      const albums = await getAlbumList2(cfg, arg as AlbumListType, ALBUM_LIST_SIZE)
      return {
        title: list?.title ?? 'Albums',
        sections: [{ items: albums.map((a) => albumRow(cfg, a)) }],
        emptyMessage: 'No albums',
      }
    }

    case 'artists': {
      const artists = await loadArtists(cfg)
      if (!arg) {
        const counts = new Map<string, number>()
        for (const a of artists) {
          const letter = artistLetter(a.name)
          counts.set(letter, (counts.get(letter) ?? 0) + 1)
        }
        const letters = [...counts.keys()].sort((a, b) =>
          a === '#' ? 1 : b === '#' ? -1 : a.localeCompare(b),
        )
        return {
          title: 'Artists',
          sections: [
            {
              items: letters.map((letter) => ({
                title: letter,
                subtitle: `${counts.get(letter)} artists`,
                symbol: 'music.mic',
                browse: `artists:${letter}`,
              })),
            },
          ],
          emptyMessage: 'No artists',
        }
      }
      const inLetter = artists
        .filter((a) => artistLetter(a.name) === arg)
        .sort((a, b) => a.name.localeCompare(b.name))
      return {
        title: arg,
        sections: [
          {
            items: inLetter.map((a) => ({
              title: a.name,
              subtitle: a.albumCount != null ? `${a.albumCount} albums` : undefined,
              artworkUrl: art(cfg, a.coverArt),
              symbol: 'music.mic',
              browse: `artist:${a.id}`,
            })),
          },
        ],
      }
    }

    case 'artist': {
      const artist = await getArtist(cfg, arg)
      const albums = [...(artist?.album ?? [])].sort((a, b) => (b.year ?? 0) - (a.year ?? 0))
      return {
        title: artist?.name ?? 'Artist',
        sections: [
          { items: albums.map((a) => albumRow(cfg, a, a.year ? String(a.year) : undefined)) },
        ],
        emptyMessage: 'No albums',
      }
    }

    case 'album': {
      const album = await getAlbum(cfg, arg)
      return songPage(cfg, node, album?.name ?? 'Album', album?.song ?? [], 'album', false)
    }

    case 'playlist': {
      const playlist = await getPlaylist(cfg, arg)
      return songPage(cfg, node, playlist?.name ?? 'Playlist', playlist?.entry ?? [], 'playlist', true, arg)
    }

    case 'liked':
      return songPage(cfg, node, 'Liked songs', await likedSongs(cfg), 'likes', true)

    case 'queue': {
      const { queue, queueIndex } = usePlayerStore.getState()
      const current = queue[queueIndex]
      const upcoming = queue.slice(queueIndex + 1, queueIndex + 1 + QUEUE_AHEAD)
      const row = (song: Song, index: number): CarPlayRow => ({
        title: song.title,
        subtitle: song.artist,
        artworkUrl: art(cfg, song.coverArt || song.albumId),
        symbol: 'music.note',
        play: { node: 'queue', index },
        playing: index === queueIndex,
      })
      return {
        title: 'Up Next',
        sections: current
          ? [
              { title: 'Now playing', items: [row(current, queueIndex)] },
              { title: 'Up next', items: upcoming.map((s, i) => row(s, queueIndex + 1 + i)) },
            ]
          : [],
        emptyMessage: 'Queue is empty',
      }
    }
  }
  throw new Error(`Unknown CarPlay page: ${node}`)
}

function splitNode(node: string): [string, string?] {
  const i = node.indexOf(':')
  return i < 0 ? [node] : [node.slice(0, i), node.slice(i + 1)]
}

function shuffled<T>(arr: T[]): T[] {
  const a = [...arr]
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1))
    ;[a[i], a[j]] = [a[j], a[i]]
  }
  return a
}

async function play(target: PlayTarget): Promise<void> {
  const cfg = await waitForServer()
  const player = usePlayerStore.getState()

  if (target.node === 'radio') {
    await player.startAutoplay(cfg)
    return
  }

  if (target.node === 'queue') {
    const { queue, queueSource, queueSourceLabel, queueSourceId, autoplay } = player
    if (target.index == null || !queue[target.index]) throw new Error('That track left the queue.')
    player.playQueue(queue, target.index, {
      source: queueSource ?? undefined,
      sourceLabel: queueSourceLabel,
      sourceId: queueSourceId,
      autoplay,
    })
    return
  }

  let list = songLists.get(target.node)
  if (!list) {
    await browse(target.node)
    list = songLists.get(target.node)
  }
  if (!list?.songs.length) throw new Error('Nothing to play.')

  const songs = target.shuffle ? shuffled(list.songs) : list.songs
  const index = target.songId ? Math.max(0, songs.findIndex((s) => s.id === target.songId)) : 0
  player.playQueue(songs, index, {
    source: list.source,
    sourceLabel: list.label,
    sourceId: list.sourceId,
  })
}

function artworkHeaders(): Record<string, string> {
  const cfg = useConfigStore.getState().server
  return { ...getHostAccessHeaders(), ...(cfg ? musicDirectHeaders(cfg) : {}) }
}

async function handle(req: CarPlayRequest) {
  try {
    if (req.action === 'browse') {
      const page = await browse(req.node)
      await CarPlay.respond({
        requestId: req.requestId,
        result: { ...page, artworkHeaders: artworkHeaders() },
      })
    } else {
      await play(req)
      await CarPlay.respond({ requestId: req.requestId })
    }
  } catch (err) {
    await CarPlay.respond({
      requestId: req.requestId,
      error: err instanceof Error ? err.message : String(err),
    }).catch(() => {})
  }
}

function silenceHtml5() {
  void import('./audio-engine').then(({ audioEngine }) => audioEngine.shutdown())
  document.querySelectorAll('audio').forEach((el) => {
    try {
      el.pause()
      el.volume = 0
    } catch {
      /* ignore */
    }
  })
}

export function startCarPlayBridge(): () => void {
  if (Capacitor.getPlatform() !== 'ios') return () => {}

  const listener = CarPlay.addListener('request', (req) => void handle(req as CarPlayRequest))
  const sceneListener = CarPlay.addListener('scene', (payload) => {
    if ((payload as { connected?: boolean }).connected) silenceHtml5()
  })
  const takeoverListener = CarPlay.addListener('takeover', () => silenceHtml5())
  void listener.then(() => CarPlay.ready()).catch(() => {})
  void import('./carplay-session').then(({ syncCarPlaySession }) => {
    syncCarPlaySession()
    // Again shortly after boot — token/LAN often arrive after first paint.
    window.setTimeout(() => syncCarPlaySession(), 2_000)
    window.setTimeout(() => syncCarPlaySession(), 8_000)
  })
  void CarPlay.sceneState()
    .then((s) => {
      if (s.connected) silenceHtml5()
    })
    .catch(() => {})

  const initial = useConfigStore.getState().server
  let lastKey = initial ? serverKey(initial) : null
  const unsubscribe = useConfigStore.subscribe((s) => {
    const key = s.server ? serverKey(s.server) : null
    if (key === lastKey) return
    lastKey = key
    songLists.clear()
    artistsCache = null
    void import('./carplay-session').then(({ syncCarPlaySession }) => syncCarPlaySession())
    void CarPlay.invalidate().catch(() => {})
  })

  return () => {
    unsubscribe()
    void listener.then((l) => l.remove())
    void sceneListener.then((l) => l.remove())
    void takeoverListener.then((l) => l.remove())
  }
}
