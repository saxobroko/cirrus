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
  /**
   * Force shuffle on/off for this play. When omitted, keeps the current
   * shuffle mode (and reshuffles the new queue if shuffle is on).
   */
  shuffle?: boolean
  /**
   * Skip the “replace queue?” confirm (CarPlay, cast, soft reshapes).
   * User-facing taps go through the prefs gate instead.
   */
  skipConfirm?: boolean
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

/** Keep the start track first, shuffle everything after it. */
function shuffleQueueFrom(songs: Song[], startIndex: number): Song[] {
  if (songs.length <= 1) return [...songs]
  const current = songs[startIndex]
  if (!current) return shuffleArray(songs)
  const rest = songs.filter((_, i) => i !== startIndex)
  return [current, ...shuffleArray(rest)]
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
        const found = q.findIndex((s) => s.id === song.id)
        get().playQueue(q, found >= 0 ? found : 0, {
          ...opts,
          source: opts?.source ?? 'manual',
        })
      },

      playQueue: (songs, startIndex = 0, opts) => {
        if (!songs.length) return
        audioEngine.unlockFromGesture()
        const {
          queue: curQ,
          queueIndex,
          currentTime,
          duration,
          shuffle: shuffleOn,
        } = get()
        const safeIndex = Math.max(0, Math.min(startIndex, songs.length - 1))
        const nextSong = songs[safeIndex]
        const sameTrack =
          curQ[queueIndex]?.id === nextSong?.id && queueIndex === safeIndex
        // Soft reload: keep position when re-pointing at the same track
        // (e.g. mood controls rebuild the tail without restarting).
        const soft = Boolean(opts?.soft) && sameTrack
        // Jumping inside the already-playing queue (Up next tap) must not
        // reshuffle — only newly supplied lists get a shuffle pass.
        const isCurrentQueue =
          songs.length === curQ.length &&
          songs.every((s, i) => s.id === curQ[i]?.id)
        // Accidental row taps replace the whole queue — ask first when the
        // pref is on and this isn't an in-queue jump / CarPlay / soft update.
        if (
          !opts?.skipConfirm &&
          !soft &&
          !isCurrentQueue &&
          curQ.length > 0 &&
          queueIndex >= 0 &&
          usePrefsStore.getState().confirmReplaceQueue !== false
        ) {
          const title = nextSong?.title?.trim() || 'this track'
          if (
            typeof window !== 'undefined' &&
            !window.confirm(`Replace queue and play “${title}”?`)
          ) {
            return
          }
        }
        const isAuto = Boolean(opts?.autoplay)
        // Keep shuffle mode across new queues unless explicitly overridden.
        // Autoplay always runs shuffled; soft updates keep the current flag.
        const wantShuffle = soft
          ? shuffleOn
          : opts?.shuffle !== undefined
            ? Boolean(opts.shuffle)
            : isAuto
              ? true
              : shuffleOn
        // Explicit shuffle:true (playlist/album Shuffle button) must always
        // reshuffle even when the ordered list already matches the queue —
        // otherwise Play then Shuffle leaves the queue sequential with only
        // the shuffle flag flipped.
        const explicitShuffle = opts?.shuffle === true
        const shouldShuffle =
          wantShuffle &&
          !soft &&
          songs.length > 1 &&
          (explicitShuffle || !isCurrentQueue)
        const playSongs = shouldShuffle
          ? shuffleQueueFrom(songs, safeIndex)
          : songs
        const playIndex = shouldShuffle ? 0 : safeIndex
        const playing = playSongs[playIndex] ?? nextSong
        set({
          queue: playSongs,
          originalQueue: shouldShuffle
            ? songs
            : isCurrentQueue
              ? get().originalQueue.length
                ? get().originalQueue
                : songs
              : songs,
          queueIndex: playIndex,
          isPlaying: true,
          currentTime: soft ? currentTime : 0,
          duration: soft
            ? duration || playing?.duration || 0
            : (playing?.duration ?? 0),
          scrobbled: soft ? get().scrobbled : false,
          shuffle: wantShuffle,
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
        if (playing && !soft) useHistoryStore.getState().pushSong(playing)
      },

      playNext: (songs) => {
        const list = Array.isArray(songs) ? songs : [songs]
        if (!list.length) return
        const { queue, queueIndex, shuffle, originalQueue } = get()
        if (!queue.length || queueIndex < 0) {
          get().playQueue(list, 0)
          return
        }
        const current = queue[queueIndex]
        const insertAt = queueIndex + 1
        const next = [
          ...queue.slice(0, insertAt),
          ...list,
          ...queue.slice(insertAt),
        ]
        let nextOriginal = next
        if (shuffle && originalQueue.length) {
          const oi = current
            ? originalQueue.findIndex((s) => s.id === current.id)
            : -1
          const at = oi >= 0 ? oi + 1 : originalQueue.length
          nextOriginal = [
            ...originalQueue.slice(0, at),
            ...list,
            ...originalQueue.slice(at),
          ]
        }
        set({
          queue: next,
          originalQueue: nextOriginal,
          isPlaying: true,
        })
      },

      replaceUpcoming: (songs, opts) => {
        const { queue, queueIndex, shuffle, originalQueue } = get()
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
        // Preserve pre-shuffle order for tracks already heard; swap the tail.
        let nextOriginal = next
        if (shuffle && originalQueue.length) {
          const playedIds = new Set(
            queue.slice(0, queueIndex + 1).map((s) => s.id),
          )
          const kept = originalQueue.filter((s) => playedIds.has(s.id))
          const withoutCurrent = kept.filter((s) => s.id !== current.id)
          nextOriginal = [...withoutCurrent, current, ...tail]
        }
        set({
          queue: next,
          originalQueue: nextOriginal,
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
        const { queue, queueIndex, shuffle, originalQueue } = get()
        if (!queue.length || queueIndex < 0) {
          get().playQueue(list, 0)
          return
        }
        const seen = new Set(queue.map((s) => s.id))
        const fresh = list.filter((s) => !seen.has(s.id))
        const added = fresh.length ? fresh : list
        const next = [...queue, ...added]
        set({
          queue: next,
          originalQueue:
            shuffle && originalQueue.length
              ? [...originalQueue, ...added]
              : next,
        })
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
          const shuffled = current
            ? shuffleQueueFrom(queue, queueIndex)
            : shuffleArray(queue)
          set({
            shuffle: true,
            originalQueue: queue,
            queue: shuffled,
            queueIndex: current ? 0 : queueIndex,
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
  shuffle?: boolean
  /** Pre-shuffle order so toggle-off still works after a reload */
  originalQueue?: Song[]
}

let pendingRestore: { songId: string; time: number } | null = null

/** Peek session/cast resume position without clearing (StrictMode remount safe). */
export function peekRestoredTime(songId: string): number | null {
  if (pendingRestore && pendingRestore.songId === songId) return pendingRestore.time
  return null
}

/** Clear after a load is committed so a remount can still peek. */
export function clearRestoredTime(songId?: string) {
  if (!songId || pendingRestore?.songId === songId) pendingRestore = null
}

/** @deprecated Prefer peek + clearRestoredTime — consuming early lost position on remount. */
export function consumeRestoredTime(songId: string): number | null {
  const t = peekRestoredTime(songId)
  if (t != null) clearRestoredTime(songId)
  return t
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
    const originalQueue = Array.isArray(parsed.originalQueue)
      ? parsed.originalQueue
      : undefined
    return {
      queue: parsed.queue,
      queueIndex: parsed.queueIndex,
      time,
      shuffle: typeof parsed.shuffle === 'boolean' ? parsed.shuffle : undefined,
      originalQueue,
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
    const payload: SavedSession & { updatedAt: string } = {
      queue: s.queue.slice(0, SESSION_MAX),
      queueIndex: Math.min(s.queueIndex, SESSION_MAX - 1),
      time: 0,
      updatedAt: new Date().toISOString(),
      shuffle: s.shuffle,
    }
    // Only persist originalQueue when it differs — saves space when shuffle is off
    if (
      s.shuffle &&
      s.originalQueue.length &&
      s.originalQueue !== s.queue
    ) {
      payload.originalQueue = s.originalQueue.slice(0, SESSION_MAX)
    }
    localStorage.setItem(SESSION_KEY, JSON.stringify(payload))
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
    originalQueue:
      saved.originalQueue?.length && saved.shuffle
        ? saved.originalQueue
        : saved.queue,
    queueIndex: saved.queueIndex,
    currentTime: saved.time,
    duration: song?.duration ?? 0,
    isPlaying: false,
    ...(typeof saved.shuffle === 'boolean' ? { shuffle: saved.shuffle } : {}),
  })
}

/** Fingerprint queue order so shuffle reshuffles are persisted (index+id alone miss that). */
function sessionQueueSig(s: {
  queue: Song[]
  queueIndex: number
  shuffle: boolean
  originalQueue: Song[]
}): string {
  const q = s.queue
  const n = q.length
  const cur = q[s.queueIndex]?.id ?? ''
  const head = q
    .slice(0, 4)
    .map((t) => t.id)
    .join(',')
  const mid = n > 4 ? (q[Math.floor(n / 2)]?.id ?? '') : ''
  const tail = q
    .slice(Math.max(0, n - 3))
    .map((t) => t.id)
    .join(',')
  const origHead = s.originalQueue
    .slice(0, 2)
    .map((t) => t.id)
    .join(',')
  return `${n}:${s.queueIndex}:${cur}:${s.shuffle}:${head}:${mid}:${tail}:${origHead}`
}

let lastQueueSig = ''
usePlayerStore.subscribe((s) => {
  const sig = sessionQueueSig(s)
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
