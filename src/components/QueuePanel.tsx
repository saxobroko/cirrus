import { useMemo, useRef, useState } from 'react'
import { Capacitor } from '@capacitor/core'
import type { Song } from '../api/types'
import { createPlaylist } from '../api/subsonic'
import { useConfigStore } from '../stores/config'
import { usePlayerStore } from '../stores/player'
import { useHistoryStore } from '../stores/history'
import {
  streamMaxBitRate,
  usePrefsStore,
  type StreamQuality,
} from '../stores/prefs'
import { useToastStore } from '../stores/toast'
import { useLibraryStore } from '../stores/library'
import { musicOnLan, useLanRouteStore } from '../lib/lan-route'
import { CoverArt } from './CoverArt'
import { ExplicitBadge } from './ExplicitBadge'
import { isExplicit } from '../lib/explicit'
import { EmptyState } from './EmptyState'
import { formatDuration } from '../lib/format'
import { useLongPress } from '../lib/use-long-press'
import { openActionSheet } from '../stores/actionSheet'
import {
  IconX,
  IconPlus,
  IconList,
  IconMusic,
  IconRadio,
  IconCloud,
  IconCloudOff,
} from './Icons'
import { isDirectMode } from '../lib/connection-mode'
import { setQueueSyncEnabled } from '../lib/queue-sync'
import { useAuthStore } from '../stores/auth'

function sourceLabel(
  source: string | null,
  label: string | null,
  autoplay: boolean,
): string {
  if (autoplay || source === 'autoplay') return 'Radio · unlimited'
  if (source === 'radio') return label ? `Radio · ${label}` : 'Radio'
  if (source === 'album') return label ? `Album · ${label}` : 'Album'
  if (source === 'playlist') return label ? `Playlist · ${label}` : 'Playlist'
  if (source === 'search') return 'Search'
  if (source === 'likes') return 'Liked songs'
  if (source === 'manual') return label || 'Queue'
  return label || 'Queue'
}

function qualityLabel(q: StreamQuality): string {
  switch (q) {
    case 'raw':
      return 'Original / lossless'
    case 'high':
      return 'High · 320 kbps'
    case 'medium':
      return 'Medium · 160 kbps'
  }
}

function deviceLabel(): string {
  if (Capacitor.isNativePlatform()) {
    const p = Capacitor.getPlatform()
    if (p === 'ios') return 'This device · iOS'
    if (p === 'android') return 'This device · Android'
    return 'This device · App'
  }
  return 'This device · Cirrus'
}

function QueueRow({
  song,
  index,
  active,
  draggable,
  onPlay,
  onRemove,
  onDragStart,
  onDragOver,
  onDrop,
}: {
  song: Song
  index: number
  active?: boolean
  draggable?: boolean
  onPlay: () => void
  onRemove: () => void
  onDragStart?: (i: number) => void
  onDragOver?: (e: React.DragEvent, i: number) => void
  onDrop?: (i: number) => void
}) {
  const press = useLongPress<Song>((s) => openActionSheet({ kind: 'song', song: s }))
  return (
    <div
      className={`queue-item ${active ? 'active' : ''} ${draggable ? 'queue-item--draggable' : ''}`}
      draggable={draggable}
      onDragStart={() => onDragStart?.(index)}
      onDragOver={(e) => {
        if (!draggable) return
        e.preventDefault()
        onDragOver?.(e, index)
      }}
      onDrop={(e) => {
        e.preventDefault()
        onDrop?.(index)
      }}
    >
      <button type="button" className="queue-item-main" onClick={onPlay} {...press(song)}>
        <CoverArt
          song={song}
          id={song.coverArt || song.albumId}
          size={96}
          className="queue-cover"
        />
        <div className="queue-item-meta">
          <div className="queue-title">
            <span className="title-text">{song.title}</span>
            {isExplicit(song) && <ExplicitBadge className="explicit-badge--sm" />}
          </div>
          <div className="queue-sub">{song.artist}</div>
        </div>
        <span className="queue-dur">{formatDuration(song.duration)}</span>
      </button>
      <button
        type="button"
        className="icon-btn"
        onClick={onRemove}
        title="Remove from queue"
        aria-label={`Remove ${song.title}`}
      >
        <IconX size={14} />
      </button>
    </div>
  )
}

export function QueuePanel({ onClose }: { onClose: () => void }) {
  const server = useConfigStore((s) => s.server)
  const queue = usePlayerStore((s) => s.queue)
  const queueIndex = usePlayerStore((s) => s.queueIndex)
  const autoplay = usePlayerStore((s) => s.autoplay)
  const queueSource = usePlayerStore((s) => s.queueSource)
  const queueSourceLabel = usePlayerStore((s) => s.queueSourceLabel)
  const playQueue = usePlayerStore((s) => s.playQueue)
  const removeFromQueue = usePlayerStore((s) => s.removeFromQueue)
  const clearQueue = usePlayerStore((s) => s.clearQueue)
  const moveInQueue = usePlayerStore((s) => s.moveInQueue)
  const streamQuality = usePrefsStore((s) => s.streamQuality)
  const losslessOnLan = usePrefsStore((s) => s.losslessOnLan)
  const queueSyncEnabled = usePrefsStore((s) => s.queueSyncEnabled)
  useLanRouteStore((s) => s.host + s.musicLanUrl)
  const lanLossless = losslessOnLan && musicOnLan(useConfigStore.getState().server)
  const setStreamQuality = usePrefsStore((s) => s.setStreamQuality)
  const toast = useToastStore((s) => s.show)
  const loadPlaylist = useLibraryStore((s) => s.loadPlaylist)
  const historyEntries = useHistoryStore((s) => s.entries)
  const signedIn = useAuthStore((s) => Boolean(s.user))
  const showQueueSync = signedIn && !isDirectMode()

  const dragFrom = useRef<number | null>(null)
  const [saving, setSaving] = useState(false)

  const syncPress = useLongPress<null>(() => {
    toast('Sync queue to server', 2200)
  })

  const current = queue[queueIndex] ?? null
  const upNext = useMemo(
    () =>
      queue
        .slice(queueIndex + 1)
        .map((song, i) => ({ song, index: queueIndex + 1 + i })),
    [queue, queueIndex],
  )
  const played = useMemo(
    () =>
      queue
        .slice(0, Math.max(0, queueIndex))
        .map((song, i) => ({ song, index: i }))
        .reverse(),
    [queue, queueIndex],
  )

  const saveAsPlaylist = async () => {
    if (!server || !queue.length) return
    const name = window.prompt(
      'Playlist name',
      `Queue · ${new Date().toLocaleDateString()}`,
    )
    if (!name?.trim()) return
    setSaving(true)
    try {
      const pl = await createPlaylist(
        server,
        name.trim(),
        queue.map((s) => s.id),
      )
      toast('Queue saved as playlist')
      if (pl?.id) void loadPlaylist(server, pl.id)
    } catch (e) {
      toast(e instanceof Error ? e.message : 'Could not save playlist')
    } finally {
      setSaving(false)
    }
  }

  const onClear = () => {
    if (queue.length > 20 && !window.confirm(`Clear ${queue.length} tracks?`)) {
      return
    }
    clearQueue()
  }

  return (
    <aside className="queue-dock" aria-label="Queue">
      <div className="queue-dock-head">
        <div className="queue-dock-head-top">
          <h3>Queue</h3>
          <div className="queue-actions">
            {showQueueSync && (
              <button
                type="button"
                className={`icon-btn ${queueSyncEnabled ? 'active' : ''}`}
                title={
                  queueSyncEnabled
                    ? 'Sync queue to server'
                    : 'Queue is local only'
                }
                aria-label={
                  queueSyncEnabled
                    ? 'Sync queue to server (on)'
                    : 'Sync queue to server (off)'
                }
                aria-pressed={queueSyncEnabled}
                {...syncPress(null)}
                onClick={() => {
                  const next = !queueSyncEnabled
                  void setQueueSyncEnabled(next)
                  toast(
                    next
                      ? 'Queue sync on — shared across devices'
                      : 'Queue sync off — this device only',
                  )
                }}
              >
                {queueSyncEnabled ? (
                  <IconCloud size={18} />
                ) : (
                  <IconCloudOff size={18} />
                )}
              </button>
            )}
            {queue.length > 0 && (
              <>
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  onClick={() => void saveAsPlaylist()}
                  disabled={saving}
                  title="Save queue as playlist"
                >
                  <IconList size={14} /> Save
                </button>
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  onClick={onClear}
                >
                  Clear
                </button>
              </>
            )}
            <button
              type="button"
              className="icon-btn"
              onClick={onClose}
              aria-label="Close queue"
            >
              <IconX size={18} />
            </button>
          </div>
        </div>

        {current && (
          <div className="queue-now">
            <CoverArt
              song={current}
              id={current.coverArt || current.albumId}
              size={200}
              priority
              className="queue-now-cover"
            />
            <div className="queue-now-meta">
              <div className="queue-now-title">{current.title}</div>
              <div className="queue-now-artist">{current.artist}</div>
              <div className="queue-source-badge">
                {autoplay ? <IconRadio size={12} /> : <IconMusic size={12} />}
                <span>{sourceLabel(queueSource, queueSourceLabel, autoplay)}</span>
              </div>
            </div>
          </div>
        )}

        <div className="queue-chrome">
          <label className="queue-chrome-row">
            <span>Quality</span>
            <select
              value={streamQuality}
              onChange={(e) =>
                setStreamQuality(e.target.value as StreamQuality)
              }
              title="Applies on the next track"
            >
              <option value="raw">Original</option>
              <option value="high">High (320)</option>
              <option value="medium">Medium (160)</option>
            </select>
          </label>
          <div className="queue-chrome-hint">
            {qualityLabel(streamQuality)}
            {lanLossless
              ? ' · lossless on LAN'
              : streamMaxBitRate(streamQuality)
                ? ` · max ${streamMaxBitRate(streamQuality)} kbps`
                : ''}
          </div>
          <div className="queue-chrome-device">{deviceLabel()}</div>
        </div>
      </div>

      <div className="queue-dock-body">
        {queue.length === 0 ? (
          <EmptyState
            title="Queue is empty"
            body="Play an album, start radio, or add tracks from search."
            icon={<IconMusic size={28} />}
          />
        ) : (
          <>
            {current && (
              <section className="queue-section">
                <h4 className="queue-section-title">Now playing</h4>
                <QueueRow
                  song={current}
                  index={queueIndex}
                  active
                  onPlay={() => playQueue(queue, queueIndex)}
                  onRemove={() => removeFromQueue(queueIndex)}
                />
              </section>
            )}

            <section className="queue-section">
              <h4 className="queue-section-title">
                Up next · {upNext.length}
              </h4>
              {upNext.length === 0 ? (
                <div className="queue-section-empty muted">
                  Nothing queued after this track
                  {autoplay ? ' — radio will fetch more' : ''}
                </div>
              ) : (
                upNext.map(({ song, index }) => (
                  <QueueRow
                    key={`up-${song.id}-${index}`}
                    song={song}
                    index={index}
                    draggable
                    onPlay={() => playQueue(queue, index)}
                    onRemove={() => removeFromQueue(index)}
                    onDragStart={(i) => {
                      dragFrom.current = i
                    }}
                    onDrop={(to) => {
                      const from = dragFrom.current
                      dragFrom.current = null
                      if (from != null && from !== to) moveInQueue(from, to)
                    }}
                  />
                ))
              )}
            </section>

            {(played.length > 0 || historyEntries.length > 0) && (
              <section className="queue-section">
                <h4 className="queue-section-title">
                  History · {played.length || historyEntries.length}
                </h4>
                {played.length > 0
                  ? played.map(({ song, index }) => (
                      <QueueRow
                        key={`hist-${song.id}-${index}`}
                        song={song}
                        index={index}
                        onPlay={() => playQueue(queue, index)}
                        onRemove={() => removeFromQueue(index)}
                      />
                    ))
                  : historyEntries.slice(0, 12).map((e) => (
                      <QueueRow
                        key={`gh-${e.song.id}-${e.playedAt}`}
                        song={e.song}
                        index={-1}
                        onPlay={() =>
                          playQueue([e.song], 0, {
                            source: 'manual',
                            sourceLabel: 'History',
                          })
                        }
                        onRemove={() =>
                          useHistoryStore.getState().remove(e.song.id)
                        }
                      />
                    ))}
              </section>
            )}
          </>
        )}
      </div>

      {queue.length > 0 && (
        <div className="queue-dock-foot">
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={() => void saveAsPlaylist()}
            disabled={saving}
          >
            <IconPlus size={14} /> Save as playlist
          </button>
        </div>
      )}
    </aside>
  )
}
