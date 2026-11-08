import { create } from 'zustand'
import { persist } from 'zustand/middleware'
import type { Song } from '../api/types'
import type { ServerConfig } from '../api/types'
import { getRandomSongs, scrobble } from '../api/subsonic'
import { reportPlayingNow, submitListen } from '../api/listens'
import { audioEngine } from '../lib/audio-engine'
import { isNetworkError, isOffline } from '../lib/network'
import { useHistoryStore } from './history'
import { useOutboxStore } from './outbox'
import { usePlaylistPlaysStore } from './playlistPlays'
import { usePrefsStore } from './prefs'

export type RepeatMode = 'off' | 'all' | 'one'

/** Where the current queue came from — shown in queue dock chrome */
export type QueueSource =
  | 'album'
  | 'playlist'
  | 'radio'
  | 'search'
  | 'likes'
  | 'manual'
  | 'autoplay'
  | null

export interface PlayQueueOpts {
  autoplay?: boolean
  source?: QueueSource
  sourceLabel?: string | null
  /** Playlist id when the queue is a playlist — feeds per-playlist play counts */
  sourceId?: string | null
  /**
   * When true and the same song stays current, do not reset currentTime
   * or bump seekToken (keeps audio playing through queue reshapes).
   */
  soft?: boolean
}

/** How many tracks to keep ahead in autoplay / radio mode */
const AUTOPLAY_BATCH = 100
/** Refill when fewer than this many tracks remain after the current one */
const AUTOPLAY_BUFFER = 12

interface PlayerState {
  queue: Song[]
  queueIndex: number
  isPlaying: boolean
  currentTime: number
  duration: number
  volume: number
  muted: boolean
  shuffle: boolean
  /** Default is 'all' so albums/playlists wrap instead of stopping */
  repeat: RepeatMode
  originalQueue: Song[]
  scrobbled: boolean
  /**
   * Bumped whenever we want the audio element to hard-seek to the start
   * of the current track (same song restart, prev button, etc.).
   */
  seekToken: number
  /** Expanded now-playing (large cover + lyrics) */
  nowPlayingOpen: boolean
  /**
   * Unlimited random radio — keeps fetching random tracks forever
   * (no fixed queue cap like other open-source clients).
   */
  autoplay: boolean
  autoplayFilling: boolean
  /** Playback source badge in queue dock */
  queueSource: QueueSource
  queueSourceLabel: string | null
  queueSourceId: string | null
  /** Right-side queue dock open */
  queueOpen: boolean

  playSong: (song: Song, queue?: Song[], opts?: PlayQueueOpts) => void
  playQueue: (songs: Song[], startIndex?: number, opts?: PlayQueueOpts) => void
  /** Insert songs immediately after the currently playing track */
  playNext: (songs: Song | Song[]) => void
  appendToQueue: (songs: Song | Song[]) => void
  /**
   * Replace everything after the current track without restarting playback.
   * Used by “keep this vibe” / mood radio so the song doesn’t jump to 0:00.
   */
  replaceUpcoming: (
    songs: Song[],
    opts?: {
      source?: QueueSource
      sourceLabel?: string | null
      sourceId?: string | null
      autoplay?: boolean
    },
  ) => void
  togglePlay: () => void
  setPlaying: (playing: boolean) => void
  next: () => void
  prev: () => void
  seek: (time: number) => void
  setCurrentTime: (time: number) => void
  setDuration: (duration: number) => void
  setVolume: (volume: number) => void
  toggleMute: () => void
  toggleShuffle: () => void
  cycleRepeat: () => void
  removeFromQueue: (index: number) => void
  /** Reorder queue (drag-and-drop); keeps current track index correct */
  moveInQueue: (from: number, to: number) => void
  clearQueue: () => void
  restartCurrent: () => void
  setNowPlayingOpen: (open: boolean) => void
  setQueueOpen: (open: boolean) => void
  toggleQueueOpen: () => void
  setQueueSource: (source: QueueSource, label?: string | null) => void
  setAutoplay: (on: boolean) => void
  /** Patch fields on a song already in the queue (e.g. userRating) */
  patchSongInQueue: (id: string, patch: Partial<Song>) => void
  /** Start unlimited random radio from the server */
  startAutoplay: (config: ServerConfig) => Promise<void>
  /** Pull more random tracks if the buffer is low */
  refillAutoplay: (config: ServerConfig) => Promise<void>
  onEnded: (config: ServerConfig | null) => void
  onPlayStart: (config: ServerConfig | null) => void
  /** Tell the server we're listening (Navidrome "now playing"). Safe to repeat. */
  reportNowPlaying: (config: ServerConfig | null) => void
  /**
   * Count the play once we've heard enough of it (half the track or 4 min,
   * Last.fm rules). No-op if already submitted for this play.
   */
  submitScrobble: (config: ServerConfig | null) => void
}

/** Seconds of listening after which a play counts regardless of length */
const SCROBBLE_MIN_SECONDS = 240

export function shouldScrobble(position: number, duration: number): boolean {
  if (!Number.isFinite(position) || position <= 0) return false
  if (position >= SCROBBLE_MIN_SECONDS) return true
  return duration > 0 && position >= duration / 2
}

function shuffleArray<T>(arr: T[]): T[] {
  const a = [...arr]
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1))
    ;[a[i], a[j]] = [a[j], a[i]]
  }
  return a
}

export const usePlayerStore = create<PlayerState>()(
  persist(
    (set, get) => ({
      queue: [],
      queueIndex: -1,
      isPlaying: false,
      currentTime: 0,
      duration: 0,
      volume: 0.8,
      muted: false,
      shuffle: false,
      // Loop the current album / playlist / queue by default
      repeat: 'all',
      originalQueue: [],
      scrobbled: false,
      seekToken: 0,
      nowPlayingOpen: false,
      autoplay: false,
      autoplayFilling: false,
      queueSource: null,
      queueSourceLabel: null,
      queueSourceId: null,
      queueOpen: false,

      playSong: (song, queue, opts) => {
        const q = queue ?? [song]
        const idx = q.findIndex((s) => s.id === song.id)
        const { queue: curQ, queueIndex } = get()
        const sameTrack = curQ[queueIndex]?.id === song.id && idx === queueIndex
        set({
          queue: q,
          originalQueue: q,
          queueIndex: idx >= 0 ? idx : 0,
          isPlaying: true,
          currentTime: 0,
          duration: song.duration ?? 0,
          scrobbled: false,
          autoplay: false,
          queueSource: opts?.source ?? 'manual',
          queueSourceLabel: opts?.sourceLabel ?? null,
          queueSourceId: opts?.sourceId ?? null,
          // Force audio restart even when the same song is already loaded
          seekToken: sameTrack ? get().seekToken + 1 : get().seekToken,
        })
        useHistoryStore.getState().pushSong(song)
      },

      playQueue: (songs, startIndex = 0, opts) => {
        if (!songs.length) return
        audioEngine.unlockFromGesture()
        const { queue: curQ, queueIndex, currentTime, duration } = get()
        const nextSong = songs[startIndex]
        const sameTrack =
          curQ[queueIndex]?.id === nextSong?.id && queueIndex === startIndex
        // Soft reload: keep position when re-pointing at the same track
        // (e.g. mood controls rebuild the tail without restarting).
        const soft = Boolean(opts?.soft) && sameTrack
        const isAuto = Boolean(opts?.autoplay)
        set({
          queue: songs,
          originalQueue: songs,
          queueIndex: startIndex,
          isPlaying: true,
          currentTime: soft ? currentTime : 0,
          duration: soft
            ? duration || nextSong?.duration || 0
            : (nextSong?.duration ?? 0),
          scrobbled: soft ? get().scrobbled : false,
          shuffle: isAuto ? true : soft ? get().shuffle : false,
          autoplay: isAuto,
          queueSource:
            opts?.source ?? (isAuto ? 'autoplay' : 'manual'),
          queueSourceLabel: opts?.sourceLabel ?? null,
          queueSourceId: opts?.sourceId ?? null,
          // Never bump seekToken on soft same-track updates
          seekToken: soft
            ? get().seekToken
            : sameTrack
              ? get().seekToken + 1
              : get().seekToken,
        })
        if (nextSong && !soft) useHistoryStore.getState().pushSong(nextSong)
      },

      playNext: (songs) => {
        const list = Array.isArray(songs) ? songs : [songs]
        if (!list.length) return
        const { queue, queueIndex } = get()
        if (!queue.length || queueIndex < 0) {
          get().playQueue(list, 0)
          return
        }
        const insertAt = queueIndex + 1
        const next = [
          ...queue.slice(0, insertAt),
          ...list,
          ...queue.slice(insertAt),
        ]
        set({
          queue: next,
          originalQueue: next,
          isPlaying: true,
        })
      },

      replaceUpcoming: (songs, opts) => {
        const { queue, queueIndex } = get()
        if (!queue.length || queueIndex < 0) {
          if (songs.length) get().playQueue(songs, 0, opts)
          return
        }
        const current = queue[queueIndex]
        const seen = new Set<string>([current.id])
        const tail = songs.filter((s) => {
          if (seen.has(s.id)) return false
          seen.add(s.id)
          return true
        })
        const next = [...queue.slice(0, queueIndex + 1), ...tail]
        set({
          queue: next,
          originalQueue: next,
          autoplay: opts?.autoplay ?? get().autoplay,
          queueSource: opts?.source ?? get().queueSource,
          queueSourceLabel:
            opts?.sourceLabel !== undefined
              ? opts.sourceLabel
              : get().queueSourceLabel,
          queueSourceId:
            opts?.sourceId !== undefined ? opts.sourceId : opts?.source ? null : get().queueSourceId,
          // Do not touch isPlaying / currentTime / seekToken
        })
      },

      appendToQueue: (songs) => {
        const list = Array.isArray(songs) ? songs : [songs]
        if (!list.length) return
        const { queue, queueIndex } = get()
        if (!queue.length || queueIndex < 0) {
          get().playQueue(list, 0)
          return
        }
        const seen = new Set(queue.map((s) => s.id))
        const fresh = list.filter((s) => !seen.has(s.id))
        if (!fresh.length) {
          // Still allow re-queueing if user explicitly asked
          const next = [...queue, ...list]
          set({ queue: next, originalQueue: next })
          return
        }
        const next = [...queue, ...fresh]
        set({ queue: next, originalQueue: next })
      },

      togglePlay: () => set((s) => ({ isPlaying: !s.isPlaying })),
      setPlaying: (isPlaying) => set({ isPlaying }),

      next: () => {
        const { queue, queueIndex, repeat, autoplay, currentTime } = get()
        if (!queue.length) return
        if (repeat === 'one' && !autoplay) {
          set({
            currentTime: 0,
            isPlaying: true,
            scrobbled: false,
            seekToken: get().seekToken + 1,
          })
          return
        }
        const cur = queue[queueIndex]
        const expected = cur?.duration ?? 0
        // Mid-track advances (lock screen, remote, skip) leave no natural-end —
        // log so we can tell a user skip from a silent bug.
        if (expected > 30 && currentTime > 3 && currentTime < expected * 0.85) {
          void import('../lib/playback-log').then(({ logPlayback }) => {
            logPlayback('queue-next', {
              songId: cur?.id,
              title: cur?.title,
              pos: Math.round(currentTime * 10) / 10,
              expected: Math.round(expected),
            })
          })
        }
        const next = queueIndex + 1
        if (next < queue.length) {
          set({
            queueIndex: next,
            isPlaying: true,
            currentTime: 0,
            duration: queue[next].duration ?? 0,
            scrobbled: false,
          })
        } else if (autoplay) {
          // Buffer should normally prevent this; hold position until refill lands
          set({ isPlaying: true })
        } else if (repeat === 'all') {
          // Wrap to start of album/playlist/queue
          set({
            queueIndex: 0,
            isPlaying: true,
            currentTime: 0,
            duration: queue[0].duration ?? 0,
            scrobbled: false,
            seekToken:
              queueIndex === 0 ? get().seekToken + 1 : get().seekToken,
          })
        } else {
          // Repeat off — stop at the end of the queue instead of looping forever
          set({
            isPlaying: false,
            currentTime: 0,
            scrobbled: false,
            seekToken: get().seekToken + 1,
          })
        }
      },

      prev: () => {
        const { queue, queueIndex, currentTime } = get()
        if (!queue.length) return
        if (currentTime > 3) {
          set({
            currentTime: 0,
            seekToken: get().seekToken + 1,
          })
          return
        }
        const prev = queueIndex - 1
        if (prev >= 0) {
          set({
            queueIndex: prev,
            isPlaying: true,
            currentTime: 0,
            duration: queue[prev].duration ?? 0,
            scrobbled: false,
          })
        } else {
          // Wrap to last track of the queue
          const last = queue.length - 1
          set({
            queueIndex: last,
            isPlaying: true,
            currentTime: 0,
            duration: queue[last].duration ?? 0,
            scrobbled: false,
            seekToken: last === queueIndex ? get().seekToken + 1 : get().seekToken,
          })
        }
      },

      seek: (time) => set({ currentTime: time }),
      setCurrentTime: (currentTime) => set({ currentTime }),
      setDuration: (duration) => set({ duration }),
      setVolume: (volume) => set({ volume, muted: volume === 0 }),
      toggleMute: () => set((s) => ({ muted: !s.muted })),

      toggleShuffle: () => {
        const { shuffle, queue, queueIndex, originalQueue } = get()
        const current = queue[queueIndex]
        if (!shuffle) {
          const rest = queue.filter((_, i) => i !== queueIndex)
          const shuffled = current
            ? [current, ...shuffleArray(rest)]
            : shuffleArray(queue)
          set({
            shuffle: true,
            originalQueue: queue,
            queue: shuffled,
            queueIndex: 0,
          })
        } else {
          const idx = current
            ? originalQueue.findIndex((s) => s.id === current.id)
            : 0
          set({
            shuffle: false,
            queue: originalQueue.length ? originalQueue : queue,
            queueIndex: idx >= 0 ? idx : 0,
          })
        }
      },

      cycleRepeat: () => {
        // Cycle: all → one → off → all
        // Default and primary mode is "all" (loop the queue)
        const order: RepeatMode[] = ['all', 'one', 'off']
        const { repeat } = get()
        const next = order[(order.indexOf(repeat) + 1) % order.length]
        set({ repeat: next })
      },

      removeFromQueue: (index) => {
        const { queue, queueIndex, originalQueue } = get()
        const removed = queue[index]
        const next = queue.filter((_, i) => i !== index)
        // Drop one matching entry from the pre-shuffle order too, otherwise
        // toggling shuffle off resurrects the removed track.
        let dropped = false
        const nextOriginal = originalQueue.filter((s) => {
          if (!dropped && removed && s.id === removed.id) {
            dropped = true
            return false
          }
          return true
        })
        let newIndex = queueIndex
        if (index < queueIndex) newIndex--
        else if (index === queueIndex)
          newIndex = Math.min(queueIndex, next.length - 1)
        set({
          queue: next,
          originalQueue: nextOriginal,
          queueIndex: next.length ? newIndex : -1,
          isPlaying: next.length ? get().isPlaying : false,
        })
      },

      moveInQueue: (from, to) => {
        const { queue, queueIndex, originalQueue } = get()
        if (
          from < 0 ||
          to < 0 ||
          from >= queue.length ||
          to >= queue.length ||
          from === to
        ) {
          return
        }
        const next = [...queue]
        const [item] = next.splice(from, 1)
        next.splice(to, 0, item)
        // Keep the same track playing
        let newIndex = queueIndex
        if (queueIndex === from) newIndex = to
        else if (from < queueIndex && to >= queueIndex) newIndex = queueIndex - 1
        else if (from > queueIndex && to <= queueIndex) newIndex = queueIndex + 1
        set({
          queue: next,
          originalQueue: originalQueue.length === queue.length ? next : originalQueue,
          queueIndex: newIndex,
        })
      },

      clearQueue: () =>
        set({
          queue: [],
          queueIndex: -1,
          isPlaying: false,
          currentTime: 0,
          duration: 0,
          originalQueue: [],
          autoplay: false,
          queueSource: null,
          queueSourceLabel: null,
          queueSourceId: null,
        }),

      restartCurrent: () =>
        set({
          currentTime: 0,
          isPlaying: true,
          scrobbled: false,
          seekToken: get().seekToken + 1,
        }),

      setNowPlayingOpen: (nowPlayingOpen) => set({ nowPlayingOpen }),
      setQueueOpen: (queueOpen) => set({ queueOpen }),
      toggleQueueOpen: () => set((s) => ({ queueOpen: !s.queueOpen })),
      setQueueSource: (queueSource, queueSourceLabel = null) =>
        set({ queueSource, queueSourceLabel: queueSourceLabel ?? null, queueSourceId: null }),

      patchSongInQueue: (id, patch) => {
        const { queue, originalQueue } = get()
        const apply = (songs: Song[]) =>
          songs.map((s) => (s.id === id ? { ...s, ...patch } : s))
        set({
          queue: apply(queue),
          originalQueue: originalQueue.length ? apply(originalQueue) : originalQueue,
        })
      },

      setAutoplay: (on) => set({ autoplay: on }),

      startAutoplay: async (config) => {
        set({ autoplayFilling: true, autoplay: true })
        try {
          // Large first batch — then we keep extending forever
          const songs = await getRandomSongs(config, AUTOPLAY_BATCH)
          if (!songs.length) {
            set({ autoplay: false, autoplayFilling: false })
            return
          }
          get().playQueue(songs, 0, {
            autoplay: true,
            source: 'autoplay',
            sourceLabel: 'Unlimited radio',
          })
          set({ autoplayFilling: false, autoplay: true })
          // Kick a second batch immediately so the buffer stays deep
          void get().refillAutoplay(config)
        } catch {
          set({ autoplay: false, autoplayFilling: false })
        }
      },

      refillAutoplay: async (config) => {
        const { autoplay, autoplayFilling, queue, queueIndex } = get()
        if (!autoplay || autoplayFilling) return
        const remaining = queue.length - queueIndex - 1
        if (remaining > AUTOPLAY_BUFFER) return

        set({ autoplayFilling: true })
        try {
          // Keep requesting batches with no hard cap on total queue length
          const batch = await getRandomSongs(config, AUTOPLAY_BATCH)
          if (batch.length) {
            get().appendToQueue(batch)
          }
        } finally {
          set({ autoplayFilling: false })
        }
      },

      reportNowPlaying: (config) => {
        const { queue, queueIndex } = get()
        const song = queue[queueIndex]
        const scrobbleOn = usePrefsStore.getState().scrobbleEnabled !== false
        if (!config || !song || !scrobbleOn || isOffline()) return
        reportPlayingNow(song)
        void scrobble(config, song.id, false).catch((err) => {
          console.warn('[cirrus] now-playing report failed', err)
        })
      },

      submitScrobble: (config) => {
        const { queue, queueIndex, scrobbled } = get()
        const song = queue[queueIndex]
        if (scrobbled || !song) return
        // Mark first so a burst of ticks can't double-submit
        set({ scrobbled: true })
        const scrobbleOn = usePrefsStore.getState().scrobbleEnabled !== false
        if (!config || !scrobbleOn) return
        const time = Date.now()
        submitListen(song, time)
        const outbox = useOutboxStore.getState()
        void scrobble(config, song.id, true, time).then(
          () => void outbox.flush(config),
          (err) => {
            if (isNetworkError(err)) outbox.addScrobble(config, song.id, time, song)
            else console.warn('[cirrus] scrobble failed', err)
          },
        )
      },

      onEnded: (config) => {
        const { repeat, autoplay } = get()
        // A track that reached its end always counts, even if it was short
        get().submitScrobble(config)
        if (repeat === 'one' && !autoplay) {
          set({
            currentTime: 0,
            isPlaying: true,
            scrobbled: false,
            seekToken: get().seekToken + 1,
          })
          return
        }
        if (config && autoplay) {
          void get().refillAutoplay(config)
        }
        get().next()
      },

      onPlayStart: (config) => {
        const { queue, queueIndex, autoplay, queueSource, queueSourceId } = get()
        const song = queue[queueIndex]
        if (song) useHistoryStore.getState().pushSong(song)
        if (song && queueSource === 'playlist' && queueSourceId) {
          usePlaylistPlaysStore.getState().record(queueSourceId)
        }
        get().reportNowPlaying(config)
        if (config && autoplay) {
          void get().refillAutoplay(config)
        }
      },
    }),
    {
      name: 'cirrus-player-prefs',
      partialize: (s) => ({
        volume: s.volume,
        muted: s.muted,
        repeat: s.repeat,
        shuffle: s.shuffle,
      }),
    },
  ),
)

export function getCurrentSong(): Song | null {
  const { queue, queueIndex } = usePlayerStore.getState()
  return queue[queueIndex] ?? null
}

/* ── Session restore ─────────────────────────────────────────────
   The queue + position survive a reload (paused). Kept outside the
   zustand `persist` partialize because the queue can be hundreds of
   songs — we only write when the queue/track changes, plus a slow
   position ticker, never on every timeupdate. */

const SESSION_KEY = 'cirrus-session-v1'
const SESSION_POS_KEY = 'cirrus-session-pos-v1'
const SESSION_MAX = 400

interface SavedSession {
  queue: Song[]
  queueIndex: number
  time: number
  /** ISO — used to decide local vs server queue on sync */
  updatedAt?: string
}

let pendingRestore: { songId: string; time: number } | null = null

/** PlayerBar consumes this once to seek the restored track back into place. */
export function consumeRestoredTime(songId: string): number | null {
  if (pendingRestore && pendingRestore.songId === songId) {
    const t = pendingRestore.time
    pendingRestore = null
    return t
  }
  return null
}

/** Resume `songId` at `time` the next time PlayerBar loads it (e.g. back from a receiver). */
export function setRestoreTime(songId: string, time: number) {
  pendingRestore = { songId, time }
}

/** Timestamp of the last local session write (for queue-sync conflict checks). */
export function getLocalSessionUpdatedAt(): string | null {
  try {
    const raw = localStorage.getItem(SESSION_KEY)
    if (!raw) return null
    const parsed = JSON.parse(raw) as { updatedAt?: unknown }
    return typeof parsed.updatedAt === 'string' ? parsed.updatedAt : null
  } catch {
    return null
  }
}

function readSession(): SavedSession | null {
  try {
    const raw = localStorage.getItem(SESSION_KEY)
    if (!raw) return null
    const parsed = JSON.parse(raw) as Partial<SavedSession>
    if (!Array.isArray(parsed.queue) || typeof parsed.queueIndex !== 'number') {
      return null
    }
    // Position lives in its own key so the ticker never rewrites the queue
    let time = typeof parsed.time === 'number' ? parsed.time : 0
    const pos = Number(localStorage.getItem(SESSION_POS_KEY))
    if (Number.isFinite(pos) && pos > 0) time = pos
    return {
      queue: parsed.queue,
      queueIndex: parsed.queueIndex,
      time,
    }
  } catch {
    return null
  }
}

/**
 * Persist the queue. Only call this when the queue or the current track
 * actually changed — serializing up to 400 song objects is not something to
 * do on a timer, and this used to run every 5 seconds during playback.
 */
function writeSession() {
  const s = usePlayerStore.getState()
  if (s.queueIndex < 0 || !s.queue.length) {
    try {
      localStorage.removeItem(SESSION_KEY)
      localStorage.removeItem(SESSION_POS_KEY)
    } catch {
      /* ignore */
    }
    return
  }
  try {
    localStorage.setItem(
      SESSION_KEY,
      JSON.stringify({
        queue: s.queue.slice(0, SESSION_MAX),
        queueIndex: Math.min(s.queueIndex, SESSION_MAX - 1),
        updatedAt: new Date().toISOString(),
      }),
    )
  } catch {
    /* storage full — drop silently */
  }
}

/** Position only — a handful of bytes, safe to write on an interval. */
function writePosition(time: number) {
  try {
    localStorage.setItem(SESSION_POS_KEY, String(Math.round(time)))
  } catch {
    /* ignore */
  }
}

const saved = readSession()
if (
  saved &&
  saved.queue.length > 0 &&
  saved.queueIndex >= 0 &&
  saved.queueIndex < saved.queue.length
) {
  const song = saved.queue[saved.queueIndex]
  pendingRestore = song ? { songId: song.id, time: saved.time } : null
  usePlayerStore.setState({
    queue: saved.queue,
    originalQueue: saved.queue,
    queueIndex: saved.queueIndex,
    currentTime: saved.time,
    duration: song?.duration ?? 0,
    isPlaying: false,
  })
}

let lastQueueSig = ''
usePlayerStore.subscribe((s) => {
  const sig = `${s.queueIndex}:${s.queue.length}:${s.queue[s.queueIndex]?.id ?? ''}`
  if (sig === lastQueueSig) return
  lastQueueSig = sig
  writeSession()
})

// Position ticker — cheap, only while playing
if (typeof window !== 'undefined') {
  window.setInterval(() => {
    const s = usePlayerStore.getState()
    if (!s.isPlaying || s.queueIndex < 0) return
    writePosition(s.currentTime)
  }, 5000)
}
