import { useEffect, useMemo, useState } from 'react'
import { useShallow } from 'zustand/react/shallow'
import type { Song } from '../api/types'
import { useConfigStore } from '../stores/config'
import { useLibraryStore } from '../stores/library'
import { usePlayerStore } from '../stores/player'
import { useToastStore } from '../stores/toast'
import {
  collectionKey,
  collectionStatus,
  isPlaybackCacheOnly,
  useDownloadProgress,
  useDownloadsStore,
  type CollectionKind,
  type DownloadCollection,
} from '../stores/downloads'
import { useLongPress } from '../lib/use-long-press'
import { openActionSheet } from '../stores/actionSheet'
import type { DownloadQuality } from '../api/subsonic'
import { useNetworkStore } from '../lib/network'
import { clearCoverCache } from '../lib/cover-cache'
import { idbClear } from '../lib/idb'
import {
  formatBytes,
  OfflineMedia,
  offlineSupported,
  type OfflineUsage,
} from '../lib/offline-media'
import { CoverArt } from './CoverArt'
import { EmptyState } from './EmptyState'
import { SongTable } from './SongTable'
import { SyncStatusRow } from './SyncLog'
import {
  IconCheck,
  IconCloudOff,
  IconDownload,
  IconPlay,
  IconRefresh,
  IconShuffle,
  IconTrash,
  IconWifi,
  IconX,
} from './Icons'

function shuffled<T>(list: T[]): T[] {
  const a = [...list]
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1))
    ;[a[i], a[j]] = [a[j], a[i]]
  }
  return a
}

/** Download / progress / remove control for a whole album, playlist, or Liked */
export function CollectionDownloadButton({
  kind,
  id,
  name,
  subtitle,
  coverArt,
  songs,
  compact = false,
}: {
  kind: CollectionKind
  id: string
  name: string
  subtitle?: string
  coverArt?: string
  songs: Song[]
  compact?: boolean
}) {
  const server = useConfigStore((s) => s.server)
  const offline = useNetworkStore((s) => s.offline)
  const toast = useToastStore((s) => s.show)
  const key = collectionKey(kind, id)
  const status = useDownloadsStore(useShallow((s) => collectionStatus(s, key)))
  const downloadCollection = useDownloadsStore((s) => s.downloadCollection)
  const removeCollection = useDownloadsStore((s) => s.removeCollection)
  const retryFailed = useDownloadsStore((s) => s.retryFailed)

  if (!offlineSupported()) return null

  const cls = `btn ${compact ? 'btn-sm' : ''} download-btn detail-act--download`
  const start = () => {
    if (!server || !songs.length) return
    void downloadCollection(server, { kind, id, name, subtitle, coverArt }, songs)
    toast(`Downloading ${songs.length} song${songs.length === 1 ? '' : 's'}`)
  }

  if (!status) {
    return (
      <button
        type="button"
        className={`${cls} btn-secondary`}
        disabled={offline || !songs.length}
        onClick={start}
      >
        <IconDownload size={compact ? 14 : 16} /> <span className="btn-label">Download</span>
      </button>
    )
  }

  const missing = status.total - status.done - status.pending - status.failed
  if (status.pending > 0) {
    return (
      <button
        type="button"
        className={`${cls} btn-secondary download-btn--busy`}
        onClick={() => {
          if (window.confirm(`Stop downloading “${name}”? Downloaded songs will be removed.`)) {
            void removeCollection(key)
          }
        }}
        title="Stop downloading"
      >
        <span className="download-spinner" aria-hidden />
        <span className="btn-label">
          {status.done}/{status.total}
        </span>
      </button>
    )
  }
  if (status.failed > 0) {
    return (
      <button
        type="button"
        className={`${cls} btn-secondary`}
        disabled={offline}
        onClick={() => server && void retryFailed(server)}
      >
        <IconRefresh size={compact ? 14 : 16} /> <span className="btn-label">Retry {status.failed}</span>
      </button>
    )
  }
  if (missing > 0 && !offline) {
    return (
      <button type="button" className={`${cls} btn-secondary`} onClick={start}>
        <IconDownload size={compact ? 14 : 16} /> <span className="btn-label">Download {missing} more</span>
      </button>
    )
  }
  return (
    <button
      type="button"
      className={`${cls} btn-secondary download-btn--done`}
      onClick={() => {
        if (window.confirm(`Remove “${name}” from this iPhone?`)) void removeCollection(key)
      }}
      title="Downloaded — tap to remove"
    >
      <IconCheck size={compact ? 14 : 16} /> <span className="btn-label">Downloaded</span>
    </button>
  )
}

/** Thin strip under the header while the music server can't be reached */
export function OfflineBanner() {
  const offline = useNetworkStore((s) => s.offline)
  const deviceOnline = useNetworkStore((s) => s.deviceOnline)
  const view = useLibraryStore((s) => s.view)
  const navigate = useLibraryStore((s) => s.navigate)
  const hasDownloads = useDownloadsStore((s) => Object.keys(s.tracks).length > 0)
  if (!offline) return null
  return (
    <div className="offline-banner" role="status">
      <IconCloudOff size={16} />
      <span>
        {deviceOnline ? "Can't reach your music server" : "You're offline"}
        {hasDownloads ? ' — downloaded music still plays' : ''}
      </span>
      {hasDownloads && view !== 'downloads' && (
        <button type="button" className="offline-banner-action" onClick={() => navigate('downloads')}>
          Downloads
        </button>
      )}
    </div>
  )
}

function useOfflineUsage(dep: unknown): OfflineUsage | null {
  const [usage, setUsage] = useState<OfflineUsage | null>(null)
  useEffect(() => {
    if (!offlineSupported()) return
    let cancelled = false
    void OfflineMedia.usage()
      .then((u) => {
        if (!cancelled) setUsage(u)
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [dep])
  return usage
}

export function DownloadsEmpty({ freeBytes }: { freeBytes?: number }) {
  const server = useConfigStore((s) => s.server)
  const frequent = useLibraryStore((s) => s.frequentAlbums)
  const recent = useLibraryStore((s) => s.recentAlbums)
  const loadAlbum = useLibraryStore((s) => s.loadAlbum)
  const navigate = useLibraryStore((s) => s.navigate)
  const picks = (frequent.length ? frequent : recent).slice(0, 2)
  const [figure, unit] = freeBytes ? formatBytes(freeBytes).split(' ') : []

  return (
    <div className="matte-empty" role="status">
      {figure && (
        <>
          <div className="matte-empty-figure">
            {figure}
            <small>{unit}</small>
          </div>
          <div className="kicker matte-empty-kicker">free on this iPhone</div>
        </>
      )}
      <h3 className="matte-empty-title">Nothing downloaded yet</h3>
      <p className="matte-empty-body">
        Keep albums and playlists on this iPhone for flights and bad signal.
      </p>
      {picks.length > 0 ? (
        <div className="matte-empty-suggest">
          <h4 className="subhead matte-empty-suggest-title">Suggested downloads</h4>
          <div className="matte-empty-cards">
            {picks.map((album) => (
              <button
                key={album.id}
                type="button"
                className="matte-card"
                onClick={() => server && void loadAlbum(server, album.id)}
              >
                <CoverArt id={album.coverArt || album.id} size={96} className="matte-card-art" alt="" />
                <span className="matte-card-text">
                  <strong>{album.name}</strong>
                  <span>{album.artist}</span>
                </span>
                <span className="glass-round matte-card-action" aria-hidden>
                  <IconDownload size={16} />
                </span>
              </button>
            ))}
          </div>
        </div>
      ) : (
        <button type="button" className="btn btn-secondary btn-sm" onClick={() => navigate('albums')}>
          Browse albums
        </button>
      )}
    </div>
  )
}

export function DownloadsView() {
  const server = useConfigStore((s) => s.server)
  const { tracks, collections, jobs } = useDownloadsStore(
    useShallow((s) => ({ tracks: s.tracks, collections: s.collections, jobs: s.jobs })),
  )
  const cancelAll = useDownloadsStore((s) => s.cancelAll)
  const retryFailed = useDownloadsStore((s) => s.retryFailed)
  const removeCollection = useDownloadsStore((s) => s.removeCollection)
  const progress = useDownloadProgress()
  const offline = useNetworkStore((s) => s.offline)
  const metered = useNetworkStore((s) => s.metered)
  const wifiOnly = useDownloadsStore((s) => s.wifiOnly)
  const waitingForWifi = wifiOnly && metered
  const playQueue = usePlayerStore((s) => s.playQueue)
  const navigate = useLibraryStore((s) => s.navigate)
  const loadAlbum = useLibraryStore((s) => s.loadAlbum)
  const loadPlaylist = useLibraryStore((s) => s.loadPlaylist)
  const press = useLongPress<DownloadCollection>((c) => {
    if (c.kind === 'album') {
      openActionSheet({
        kind: 'album',
        album: { id: c.id, name: c.name, artist: c.subtitle, coverArt: c.coverArt },
      })
    } else if (c.kind === 'playlist') {
      openActionSheet({
        kind: 'playlist',
        playlist: { id: c.id, name: c.name, comment: c.subtitle, coverArt: c.coverArt },
      })
    }
  })

  const songs = useMemo(
    () =>
      Object.values(tracks)
        .filter((t) => !isPlaybackCacheOnly(t.refs))
        .sort((a, b) => b.addedAt - a.addedAt)
        .map((t) => t.song),
    [tracks],
  )
  const usage = useOfflineUsage(songs.length)
  const collectionList = useMemo(
    () => Object.values(collections).sort((a, b) => b.addedAt - a.addedAt),
    [collections],
  )
  const jobList = Object.values(jobs).filter((j) => !isPlaybackCacheOnly(j.refs))
  const pending = jobList.filter((j) => j.status === 'queued')
  const failed = jobList.filter((j) => j.status === 'failed')
  const active = Object.values(progress)
  const activeFraction = active.length
    ? active.reduce((sum, p) => sum + (p.total > 0 ? Math.min(1, p.written / p.total) : 0), 0)
    : 0

  if (!offlineSupported()) {
    return (
      <section className="content-section">
        <h2 className="section-title">Downloads</h2>
        <EmptyState
          icon={<IconDownload size={28} />}
          title="Downloads live in the iPhone app"
          body="Open Cirrus on your iPhone to keep albums and playlists on the device for offline listening."
        />
      </section>
    )
  }

  const openCollection = (kind: CollectionKind, id: string) => {
    if (kind === 'liked') navigate('stars')
    else if (server && kind === 'album') void loadAlbum(server, id)
    else if (server && kind === 'playlist') void loadPlaylist(server, id)
  }

  return (
    <section className="content-section downloads-page">
      <div className="section-title-row">
        <h2 className="section-title">
          <IconDownload size={22} /> Downloads
        </h2>
        {songs.length > 0 && (
          <div className="detail-actions downloads-play">
            <button
              type="button"
              className="btn btn-primary btn-sm"
              onClick={() => playQueue(songs, 0, { source: 'manual', sourceLabel: 'Downloads' })}
            >
              <IconPlay size={14} /> Play
            </button>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={() =>
                playQueue(shuffled(songs), 0, { source: 'manual', sourceLabel: 'Downloads' })
              }
            >
              <IconShuffle size={14} /> Shuffle
            </button>
          </div>
        )}
      </div>
      <p className={`hint section-hint ${songs.length === 0 ? 'section-hint--empty' : ''}`}>
        {songs.length} song{songs.length === 1 ? '' : 's'}
        {usage ? ` · ${formatBytes(usage.tracksBytes + usage.pinnedCoversBytes)}` : ''}
        {usage?.freeBytes ? ` · ${formatBytes(usage.freeBytes)} free on this iPhone` : ''}
      </p>

      <SyncStatusRow />

      {(pending.length > 0 || failed.length > 0) && (
        <div className="prefs-card downloads-queue">
          {pending.length > 0 && (
            <div className="downloads-queue-row">
              {waitingForWifi ? <IconWifi size={16} /> : <span className="download-spinner" aria-hidden />}
              <div className="downloads-queue-text">
                <strong>
                  {waitingForWifi ? 'Waiting for Wi-Fi' : 'Downloading'} · {pending.length} song
                  {pending.length === 1 ? '' : 's'}
                </strong>
                {waitingForWifi && (
                  <span className="muted">Wi-Fi only is on in Settings — downloads resume on Wi-Fi</span>
                )}
                <div
                  className="download-progress"
                  style={{
                    ['--p' as string]: `${Math.round(
                      ((Object.keys(tracks).length + activeFraction) /
                        Math.max(1, Object.keys(tracks).length + pending.length)) *
                        100,
                    )}%`,
                  }}
                />
              </div>
              <button
                type="button"
                className="icon-btn"
                aria-label="Cancel downloads"
                title="Cancel"
                onClick={() => void cancelAll()}
              >
                <IconX size={16} />
              </button>
            </div>
          )}
          {failed.length > 0 && (
            <div className="downloads-queue-row">
              <IconRefresh size={16} />
              <div className="downloads-queue-text">
                <strong>
                  {failed.length} download{failed.length === 1 ? '' : 's'} failed
                </strong>
                <span className="muted">{failed[0]?.error}</span>
              </div>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                disabled={offline || !server}
                onClick={() => server && void retryFailed(server)}
              >
                Retry
              </button>
            </div>
          )}
        </div>
      )}

      {songs.length === 0 && pending.length === 0 && (
        <DownloadsEmpty freeBytes={usage?.freeBytes} />
      )}

      {collectionList.length > 0 && (
        <>
          <h3 className="subhead">Albums & playlists</h3>
          <div className="history-list">
            {collectionList.map((c) => {
              const st = collectionStatus({ collections, tracks, jobs }, c.key)
              const busy = st && st.pending > 0
              return (
                <div key={c.key} className="history-row">
                  <button
                    type="button"
                    className="history-row-main"
                    onClick={() => openCollection(c.kind, c.id)}
                    {...press(c)}
                  >
                    <CoverArt id={c.coverArt} size={80} className="history-cover" alt="" />
                    <div>
                      <div className="history-title">{c.name}</div>
                      <div className="history-sub">
                        {c.kind === 'album' ? 'Album' : c.kind === 'playlist' ? 'Playlist' : 'Liked songs'}
                        {c.subtitle ? ` · ${c.subtitle}` : ''}
                      </div>
                      <div className="history-time">
                        {busy
                          ? `Downloading ${st.done}/${st.total}`
                          : st && st.failed
                            ? `${st.done}/${st.total} · ${st.failed} failed`
                            : `${st?.done ?? 0} song${st?.done === 1 ? '' : 's'}`}
                      </div>
                    </div>
                  </button>
                  <button
                    type="button"
                    className="icon-btn"
                    title="Remove download"
                    aria-label={`Remove ${c.name}`}
                    onClick={() => {
                      if (window.confirm(`Remove “${c.name}” from this iPhone?`)) {
                        void removeCollection(c.key)
                      }
                    }}
                  >
                    <IconTrash size={16} />
                  </button>
                </div>
              )
            })}
          </div>
        </>
      )}

      {songs.length > 0 && (
        <>
          <h3 className="subhead">Songs</h3>
          <SongTable songs={songs} showAlbum numberByPosition allowAddToPlaylist={!offline} />
        </>
      )}
    </section>
  )
}

/** Settings → Downloads & offline */
export function OfflineSettingsCard() {
  const quality = useDownloadsStore((s) => s.quality)
  const setQuality = useDownloadsStore((s) => s.setQuality)
  const wifiOnly = useDownloadsStore((s) => s.wifiOnly)
  const setWifiOnly = useDownloadsStore((s) => s.setWifiOnly)
  const removeAll = useDownloadsStore((s) => s.removeAll)
  const trackCount = useDownloadsStore((s) => Object.keys(s.tracks).length)
  const navigate = useLibraryStore((s) => s.navigate)
  const toast = useToastStore((s) => s.show)
  const [bump, setBump] = useState(0)
  const usage = useOfflineUsage(`${trackCount}-${bump}`)

  if (!offlineSupported()) return null

  return (
    <div className="prefs-card">
      <div className="prefs-card-head">
        <IconDownload size={16} />
        <h3>Downloads & offline</h3>
      </div>

      <div className="prefs-row">
        <div className="prefs-label">
          <strong>Downloads</strong>
          <span>
            {trackCount} song{trackCount === 1 ? '' : 's'}
            {usage ? ` · ${formatBytes(usage.tracksBytes)}` : ''}
            {usage?.freeBytes ? ` · ${formatBytes(usage.freeBytes)} free` : ''}
          </span>
        </div>
        <button type="button" className="btn btn-secondary btn-sm" onClick={() => navigate('downloads')}>
          Manage
        </button>
      </div>

      <div className="prefs-row">
        <div className="prefs-label">
          <strong>Download quality</strong>
          <span>Applies to new downloads. MP3 plays everywhere; original keeps FLAC/ALAC untouched.</span>
        </div>
        <select
          className="prefs-select"
          value={quality}
          onChange={(e) => setQuality(e.target.value as DownloadQuality)}
        >
          <option value="mp3-320">MP3 320 kbps (recommended)</option>
          <option value="mp3-192">MP3 192 kbps (smaller)</option>
          <option value="original">Original file</option>
        </select>
      </div>

      <label className="prefs-toggle">
        <div className="prefs-label">
          <strong>Download on Wi-Fi only</strong>
          <span>On mobile data or a hotspot, downloads wait and resume on Wi-Fi</span>
        </div>
        <input type="checkbox" checked={wifiOnly} onChange={(e) => setWifiOnly(e.target.checked)} />
      </label>

      <div className="prefs-row">
        <div className="prefs-label">
          <strong>Cached library & covers</strong>
          <span>
            Albums, playlists and art you&apos;ve browsed stay available offline
            {usage ? ` · covers ${formatBytes(usage.coversBytes)}` : ''}
          </span>
        </div>
      </div>

      <div className="prefs-actions wrap">
        <button
          type="button"
          className="btn btn-secondary btn-sm"
          onClick={() => {
            void Promise.all([clearCoverCache(), idbClear('api')]).then(() => {
              setBump((n) => n + 1)
              toast('Cleared cached library & covers')
            })
          }}
        >
          Clear cached library & covers
        </button>
        {trackCount > 0 && (
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            onClick={() => {
              if (window.confirm('Remove all downloaded music from this iPhone?')) {
                void removeAll().then(() => {
                  setBump((n) => n + 1)
                  toast('Removed all downloads')
                })
              }
            }}
          >
            <IconTrash size={14} /> Remove all downloads
          </button>
        )}
      </div>
    </div>
  )
}
