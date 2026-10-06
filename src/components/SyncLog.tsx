import { useEffect, useState } from 'react'
import { createPortal } from 'react-dom'
import { useShallow } from 'zustand/react/shallow'
import { useConfigStore } from '../stores/config'
import { useDownloadsStore } from '../stores/downloads'
import { useLikedStore } from '../stores/liked'
import { useOutboxStore, type OutboxItem, type OutboxKind, type SyncedEntry } from '../stores/outbox'
import { useNetworkStore } from '../lib/network'
import { BottomSheet } from './BottomSheet'
import { IconCheck, IconCloud, IconCloudOff, IconHeart, IconMusic, IconRefresh, IconTrash, IconX } from './Icons'

const KIND_LABEL: Record<OutboxKind, string> = {
  scrobble: 'Played',
  star: 'Liked',
  unstar: 'Unliked',
}

function ago(ts: number, now: number): string {
  const s = Math.max(0, Math.round((now - ts) / 1000))
  if (s < 45) return 'just now'
  const m = Math.round(s / 60)
  if (m < 60) return `${m} min ago`
  const h = Math.round(m / 60)
  if (h < 24) return `${h} h ago`
  const d = Math.round(h / 24)
  if (d < 7) return `${d} d ago`
  return new Date(ts).toLocaleDateString()
}

function until(ts: number, now: number): string {
  const s = Math.max(0, Math.round((ts - now) / 1000))
  if (s < 60) return 'in under a minute'
  const m = Math.round(s / 60)
  if (m < 60) return `in ${m} min`
  return `in ${Math.round(m / 60)} h`
}

function useNow(intervalMs = 30_000): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const t = window.setInterval(() => setNow(Date.now()), intervalMs)
    return () => window.clearInterval(t)
  }, [intervalMs])
  return now
}

function useSongLabel(): (entry: Pick<SyncedEntry, 'id' | 'title' | 'artist'>) => string {
  const tracks = useDownloadsStore((s) => s.tracks)
  const likedSongs = useLikedStore((s) => s.songs)
  return (entry) => {
    const song = tracks[entry.id]?.song ?? likedSongs.find((s) => s.id === entry.id)
    const title = entry.title || song?.title
    const artist = entry.artist || song?.artist
    if (!title) return 'Unknown song'
    return artist ? `${title} — ${artist}` : title
  }
}

function useSyncCounts() {
  return useOutboxStore(
    useShallow((s) => ({
      pending: s.items.filter((it) => it.status !== 'failed').length,
      failed: s.items.filter((it) => it.status === 'failed').length,
      synced: s.history.length,
    })),
  )
}

function waitingText(pending: number, failed: number): string {
  const parts: string[] = []
  if (pending) parts.push(`${pending} change${pending === 1 ? '' : 's'} waiting to sync`)
  if (failed) parts.push(`${failed} failed`)
  return parts.join(' · ')
}

function KindIcon({ kind }: { kind: OutboxKind }) {
  if (kind === 'scrobble') return <IconMusic size={16} />
  return <IconHeart size={16} filled={kind === 'star'} />
}

function OutboxRow({
  item,
  label,
  now,
  onRetry,
  onDiscard,
}: {
  item: OutboxItem
  label: string
  now: number
  onRetry: () => void
  onDiscard: () => void
}) {
  const syncing = item.status === 'syncing'
  const failed = item.status === 'failed'
  const retryIn = item.nextAttemptAt && item.nextAttemptAt > now ? item.nextAttemptAt : null
  return (
    <li className={`sync-log-item sync-log-item--${item.status}`}>
      <span className="sync-log-icon" aria-hidden>
        {syncing ? <span className="download-spinner" /> : <KindIcon kind={item.kind} />}
      </span>
      <div className="sync-log-text">
        <strong>
          {KIND_LABEL[item.kind]} · {label}
        </strong>
        <span className="sync-log-meta">
          {ago(item.kind === 'scrobble' ? item.time : item.createdAt, now)}
          {syncing ? ' · Syncing…' : ''}
          {failed ? ' · Failed' : ''}
          {!failed && retryIn ? ` · Retrying ${until(retryIn, now)}` : ''}
          {item.attempts > 0 ? ` · ${item.attempts} attempt${item.attempts === 1 ? '' : 's'}` : ''}
        </span>
        {item.lastError && <span className="sync-log-error">{item.lastError}</span>}
      </div>
      {failed && (
        <button type="button" className="icon-btn touch-44" aria-label={`Retry ${label}`} onClick={onRetry}>
          <IconRefresh size={16} />
        </button>
      )}
      <button
        type="button"
        className="icon-btn touch-44"
        aria-label={`Discard ${label}`}
        disabled={syncing}
        onClick={onDiscard}
      >
        <IconX size={16} />
      </button>
    </li>
  )
}

export function SyncLogSheet({ open, onClose }: { open: boolean; onClose: () => void }) {
  const server = useConfigStore((s) => s.server)
  const offline = useNetworkStore((s) => s.offline)
  const deviceOnline = useNetworkStore((s) => s.deviceOnline)
  const { items, history, flushing, lastFlushAt } = useOutboxStore(
    useShallow((s) => ({
      items: s.items,
      history: s.history,
      flushing: s.flushing,
      lastFlushAt: s.lastFlushAt,
    })),
  )
  const flush = useOutboxStore((s) => s.flush)
  const retryFailed = useOutboxStore((s) => s.retryFailed)
  const discard = useOutboxStore((s) => s.discard)
  const clearHistory = useOutboxStore((s) => s.clearHistory)
  const [expanded, setExpanded] = useState(false)
  const now = useNow()
  const labelFor = useSongLabel()

  const waiting = [...items].reverse()
  const failedCount = items.filter((it) => it.status === 'failed').length
  const pendingCount = items.length - failedCount

  const statusText = offline
    ? deviceOnline
      ? "Can't reach your music server — changes sync when it's back"
      : "You're offline — changes sync when you reconnect"
    : flushing
      ? 'Syncing…'
      : items.length
        ? waitingText(pendingCount, failedCount)
        : 'Everything is synced'

  return createPortal(
    <BottomSheet
      open={open}
      onClose={onClose}
      title="Offline sync"
      expanded={expanded}
      onToggleExpand={() => setExpanded((v) => !v)}
    >
      <div className={`sync-log-status ${offline ? 'is-offline' : 'is-online'}`} role="status">
        {offline ? <IconCloudOff size={18} /> : <IconCloud size={18} />}
        <div className="sync-log-text">
          <strong>{offline ? 'Offline' : 'Online'}</strong>
          <span className="sync-log-meta">
            {statusText}
            {lastFlushAt && !offline ? ` · last sync ${ago(lastFlushAt, now)}` : ''}
          </span>
        </div>
      </div>

      <div className="sync-log-actions">
        <button
          type="button"
          className="btn btn-primary btn-sm"
          disabled={!server || offline || flushing || pendingCount === 0}
          onClick={() => server && void flush(server, { force: true })}
        >
          <IconRefresh size={14} /> {flushing ? 'Syncing…' : 'Sync now'}
        </button>
        {failedCount > 0 && (
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            disabled={offline || flushing}
            onClick={() => retryFailed()}
          >
            Retry {failedCount} failed
          </button>
        )}
      </div>

      <h4 className="sync-log-subhead">Waiting · {items.length}</h4>
      {waiting.length === 0 ? (
        <p className="sync-log-empty">
          <IconCheck size={14} /> Nothing waiting. Plays and likes made offline show up here.
        </p>
      ) : (
        <ul className="sync-log-list">
          {waiting.map((it) => (
            <OutboxRow
              key={it.uid}
              item={it}
              label={labelFor(it)}
              now={now}
              onRetry={() => retryFailed(it.uid)}
              onDiscard={() => {
                if (window.confirm('Discard this change? The server will never get it.')) discard(it.uid)
              }}
            />
          ))}
        </ul>
      )}

      <div className="sync-log-subhead-row">
        <h4 className="sync-log-subhead">Recently synced · {history.length}</h4>
        {history.length > 0 && (
          <button type="button" className="btn btn-secondary btn-sm" onClick={clearHistory}>
            <IconTrash size={14} /> Clear
          </button>
        )}
      </div>
      {history.length === 0 ? (
        <p className="sync-log-empty">No offline changes synced yet.</p>
      ) : (
        <ul className="sync-log-list">
          {history.map((h) => (
            <li key={h.uid} className="sync-log-item sync-log-item--done">
              <span className="sync-log-icon" aria-hidden>
                <KindIcon kind={h.kind} />
              </span>
              <div className="sync-log-text">
                <strong>
                  {KIND_LABEL[h.kind]} · {labelFor(h)}
                </strong>
                <span className="sync-log-meta">
                  Synced {ago(h.syncedAt, now)} · made {ago(h.createdAt, now)}
                </span>
              </div>
            </li>
          ))}
        </ul>
      )}
    </BottomSheet>,
    document.body,
  )
}

/** Settings row: sync status + entry to the log */
export function SyncLogCard() {
  const offline = useNetworkStore((s) => s.offline)
  const { pending, failed, synced } = useSyncCounts()
  const [open, setOpen] = useState(false)
  const waiting = waitingText(pending, failed)

  return (
    <div className="prefs-card">
      <div className="prefs-card-head">
        <IconRefresh size={16} />
        <h3>Offline sync</h3>
      </div>
      <div className="prefs-row">
        <div className="prefs-label">
          <strong>
            Sync log
            {pending + failed > 0 && <span className="sync-badge">{pending + failed}</span>}
          </strong>
          <span>
            {waiting || 'Everything is synced'}
            {offline && waiting ? ' — sent when the server is back' : ''}
            {!waiting && synced ? ` · ${synced} recent` : ''}
          </span>
        </div>
        <button type="button" className="btn btn-secondary btn-sm" onClick={() => setOpen(true)}>
          View
        </button>
      </div>
      <SyncLogSheet open={open} onClose={() => setOpen(false)} />
    </div>
  )
}

/** Compact "N changes waiting to sync" row; renders nothing when all synced */
export function SyncStatusRow() {
  const offline = useNetworkStore((s) => s.offline)
  const flushing = useOutboxStore((s) => s.flushing)
  const { pending, failed } = useSyncCounts()
  const [open, setOpen] = useState(false)

  if (pending + failed === 0 && !open) return null

  return (
    <>
      {pending + failed > 0 && (
        <button type="button" className="prefs-card sync-status-row" onClick={() => setOpen(true)}>
          {flushing ? (
            <span className="download-spinner" aria-hidden />
          ) : offline ? (
            <IconCloudOff size={16} />
          ) : (
            <IconRefresh size={16} />
          )}
          <span className="sync-status-text">
            {flushing ? 'Syncing…' : waitingText(pending, failed)}
          </span>
          <span className="sync-status-cta">View</span>
        </button>
      )}
      <SyncLogSheet open={open} onClose={() => setOpen(false)} />
    </>
  )
}
