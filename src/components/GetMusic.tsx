import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  getAcquireState,
  requestAcquire,
  searchAcquire,
  type AcquireDownload,
  type AcquireKind,
  type AcquireRequest,
  type AcquireResult,
  type AcquireState,
} from '../api/acquire'
import { formatBytes } from '../lib/offline-media'
import { useLongPress } from '../lib/use-long-press'
import { useLibraryStore } from '../stores/library'
import { useToastStore } from '../stores/toast'
import { IconCheck, IconDownload, IconMusic, IconRefresh, IconSearch } from './Icons'

const KINDS: { id: AcquireKind; label: string; placeholder: string }[] = [
  { id: 'song', label: 'Song', placeholder: 'Song title' },
  { id: 'album', label: 'Album', placeholder: 'Album or artist + album' },
  { id: 'artist', label: 'Artist', placeholder: 'Artist name' },
]

const STATUS_LABEL: Record<string, string> = {
  queued: 'Queued',
  resolving: 'Adding to Lidarr',
  running: 'Searching Soulseek',
  done: 'Downloaded',
  partial: 'Partly downloaded',
  'not found': 'Not found',
  error: 'Error',
  'already have it': 'Already have it',
  'nothing missing': 'Nothing missing',
}

const DOWNLOAD_LABEL: Record<string, string> = {
  queued: 'Queued',
  done: 'Done',
  failed: 'Failed',
}

const ACTIVE_STATUSES = new Set(['queued', 'resolving', 'running'])
/** Failed or incomplete — safe to kick off another Soulseek search */
const RETRYABLE_STATUSES = new Set(['error', 'not found', 'partial'])

function statusTone(status: string): string {
  if (status === 'done' || status === 'already have it' || status === 'nothing missing') return 'ok'
  if (status === 'not found' || status === 'error') return 'bad'
  if (status === 'partial') return 'warn'
  return 'busy'
}

function ago(seconds: number): string {
  const s = Math.max(0, Date.now() / 1000 - seconds)
  if (s < 60) return 'just now'
  if (s < 3600) return `${Math.round(s / 60)}m ago`
  if (s < 86_400) return `${Math.round(s / 3600)}h ago`
  return `${Math.round(s / 86_400)}d ago`
}

/** Frosted refresh — hold to re-queue; tap hints. */
function SearchAgainButton({
  busy,
  onHold,
  onHint,
}: {
  busy?: boolean
  onHold: () => void
  onHint: () => void
}) {
  const longPress = useLongPress<null>(() => {
    if (!busy) onHold()
  })
  return (
    <button
      type="button"
      className={`glass-round acq-retry touch-44${busy ? ' is-busy' : ''}`}
      aria-label="Search again — press and hold"
      title="Hold to search again"
      disabled={busy}
      onClick={onHint}
      onContextMenu={(e) => {
        e.preventDefault()
        if (!busy) onHold()
      }}
      {...(busy ? {} : longPress(null))}
    >
      {busy ? <span className="download-spinner" aria-hidden /> : <IconRefresh size={16} />}
    </button>
  )
}

function RequestRow({
  r,
  retrying,
  runningLabel,
  onSearchAgain,
  onHint,
}: {
  r: AcquireRequest
  retrying?: boolean
  runningLabel: string
  onSearchAgain?: (r: AcquireRequest) => void
  onHint?: () => void
}) {
  const tone = statusTone(r.status)
  const label = r.status === 'running' ? runningLabel : (STATUS_LABEL[r.status] ?? r.status)
  const canRetry = RETRYABLE_STATUSES.has(r.status) && onSearchAgain
  const extra = [
    r.total ? `${r.got ?? 0}/${r.total} albums` : '',
    r.attempts && r.attempts > 1 && ACTIVE_STATUSES.has(r.status) ? `attempt ${r.attempts}/3` : '',
    r.note || '',
  ].filter(Boolean)
  return (
    <li className="acq-row">
      <div className="acq-row-text">
        <strong>{r.label}</strong>
        <span title={r.error || undefined}>
          {r.error || r.sub || (r.kind === 'artist' ? 'Discography' : 'Album')}
        </span>
        <span className="acq-row-meta">
          {[ago(r.updated ?? r.created), ...extra].join(' · ')}
        </span>
      </div>
      <div className="acq-row-side">
        <span className={`acq-status acq-status--${tone}`}>
          {tone === 'busy' && <span className="acq-pulse" aria-hidden />}
          {label}
        </span>
        {canRetry && (
          <SearchAgainButton
            busy={retrying}
            onHold={() => onSearchAgain(r)}
            onHint={() => onHint?.()}
          />
        )}
      </div>
    </li>
  )
}

function DownloadRow({ d }: { d: AcquireDownload }) {
  const pct = d.size > 0 ? Math.min(100, (d.done / d.size) * 100) : 0
  const meta =
    d.status === 'downloading'
      ? `${formatBytes(d.done)} of ${formatBytes(d.size)}${d.speed > 0 ? ` · ${formatBytes(d.speed)}/s` : ''}`
      : `${d.files} file${d.files === 1 ? '' : 's'} · ${formatBytes(d.size)}`
  return (
    <li className={`acq-row acq-dl acq-dl--${d.status}`}>
      <div className="acq-row-text">
        <strong>{d.name}</strong>
        <span>
          {meta} · from {d.user}
        </span>
        {d.status === 'downloading' && (
          <div className="acq-progress" aria-hidden>
            <div style={{ width: `${pct}%` }} />
          </div>
        )}
      </div>
      <span
        className={`acq-status acq-status--${
          d.status === 'done' ? 'ok' : d.status === 'failed' ? 'bad' : 'busy'
        }`}
      >
        {d.status === 'downloading' ? `${Math.round(pct)}%` : (DOWNLOAD_LABEL[d.status] ?? d.status)}
      </span>
    </li>
  )
}

/** Search MusicBrainz/Lidarr and queue downloads through the Cirrus server */
export function GetMusic() {
  const viewParam = useLibraryStore((s) => s.viewParam)
  const toast = useToastStore((s) => s.show)

  const [state, setState] = useState<AcquireState | null>(null)
  const [stateError, setStateError] = useState<string | null>(null)

  const [kind, setKind] = useState<AcquireKind>('song')
  const [query, setQuery] = useState(viewParam ?? '')
  const [byArtist, setByArtist] = useState('')
  const [results, setResults] = useState<AcquireResult[] | null>(null)
  const [searching, setSearching] = useState(false)
  const [searchError, setSearchError] = useState<string | null>(null)
  const [sent, setSent] = useState<Record<string, 'sending' | 'sent' | 'failed'>>({})
  const [retrying, setRetrying] = useState<Record<string, boolean>>({})
  const searchSeq = useRef(0)

  const refresh = useCallback(async () => {
    try {
      setState(await getAcquireState())
      setStateError(null)
    } catch (e) {
      setStateError(e instanceof Error ? e.message : String(e))
    }
  }, [])

  // Poll while visible; the queue and transfers move every few seconds
  useEffect(() => {
    let timer = 0
    let cancelled = false
    const loop = async () => {
      if (document.visibilityState === 'visible') await refresh()
      if (!cancelled) timer = window.setTimeout(() => void loop(), 4000)
    }
    void loop()
    const onVisible = () => {
      if (document.visibilityState === 'visible') void refresh()
    }
    document.addEventListener('visibilitychange', onVisible)
    return () => {
      cancelled = true
      window.clearTimeout(timer)
      document.removeEventListener('visibilitychange', onVisible)
    }
  }, [refresh])

  const runSearch = useCallback(
    async (e?: React.FormEvent) => {
      e?.preventDefault()
      const q = query.trim()
      if (!q) return
      const seq = ++searchSeq.current
      setSearching(true)
      setSearchError(null)
      try {
        const r = await searchAcquire(kind, q, kind === 'song' ? byArtist.trim() : '')
        if (seq === searchSeq.current) setResults(r.results)
      } catch (err) {
        if (seq === searchSeq.current) {
          setSearchError(err instanceof Error ? err.message : String(err))
          setResults(null)
        }
      } finally {
        if (seq === searchSeq.current) setSearching(false)
      }
    },
    [query, kind, byArtist],
  )

  // Arriving from Search with a query: run it straight away
  const autoSearched = useRef(false)
  useEffect(() => {
    if (autoSearched.current || !viewParam || state?.enabled !== true) return
    autoSearched.current = true
    void runSearch()
  }, [viewParam, state?.enabled, runSearch])

  // Switching Song / Album / Artist re-runs whatever is already typed
  const searchedOnce = useRef(false)
  const prevKind = useRef(kind)
  useEffect(() => {
    if (results || searchError) searchedOnce.current = true
  }, [results, searchError])
  useEffect(() => {
    if (prevKind.current === kind) return
    prevKind.current = kind
    if (searchedOnce.current && query.trim()) void runSearch()
  }, [kind, query, runSearch])

  const enabled = state?.enabled === true
  const requests = enabled ? state.requests.items : []
  const requestedIds = useMemo(() => new Map(requests.map((r) => [r.id, r])), [requests])

  const request = async (item: AcquireResult) => {
    setSent((s) => ({ ...s, [item.id]: 'sending' }))
    try {
      await requestAcquire(item)
      setSent((s) => ({ ...s, [item.id]: 'sent' }))
      toast(item.kind === 'artist' ? `Getting ${item.title}'s discography` : `Requested ${item.title}`)
      void refresh()
    } catch (e) {
      setSent((s) => ({ ...s, [item.id]: 'failed' }))
      toast(e instanceof Error ? e.message : 'Request failed')
    }
  }

  const searchAgain = async (r: AcquireRequest) => {
    if (retrying[r.rid]) return
    setRetrying((s) => ({ ...s, [r.rid]: true }))
    try {
      await requestAcquire({ kind: r.kind, id: r.id, title: r.label, sub: r.sub ?? '' })
      toast(`Searching again for ${r.label}`)
      void refresh()
    } catch (e) {
      toast(e instanceof Error ? e.message : 'Search again failed')
    } finally {
      setRetrying((s) => {
        const next = { ...s }
        delete next[r.rid]
        return next
      })
    }
  }

  if (state && !state.enabled) {
    return (
      <section className="content-section you-page acq-page">
        <div className="prefs-card">
          <div className="prefs-card-head">
            <IconDownload size={16} />
            <h3>Get music</h3>
          </div>
          <p className="field-hint acq-hint">
            Music requests aren&apos;t set up on this Cirrus server. An admin can
            connect Lidarr from Get music settings. slskd is optional.
          </p>
        </div>
      </section>
    )
  }

  const downloads = enabled
    ? [...state.downloads].sort((a, b) => {
        const rank = (d: AcquireDownload) =>
          d.status === 'downloading' ? 0 : d.status === 'queued' ? 1 : 2
        return rank(a) - rank(b)
      })
    : []
  const activeDownloads = downloads.filter((d) => d.status === 'downloading' || d.status === 'queued')
  const worker = enabled ? state.requests.worker : null
  const workerBusy = requests.some((r) => r.status === 'running')
  const placeholder = KINDS.find((k) => k.id === kind)!.placeholder
  const lidarrOnly = enabled && state.grabber === 'lidarr'
  const runningLabel = lidarrOnly ? 'Searching Lidarr' : 'Searching Soulseek'

  return (
    <section className="content-section you-page acq-page">
      <div className="prefs-card acq-search-card">
        <div className="prefs-card-head">
          <IconSearch size={16} />
          <h3>Priority request</h3>
        </div>
        <div className="acq-tabs" role="tablist">
          {KINDS.map((k) => (
            <button
              key={k.id}
              type="button"
              role="tab"
              aria-selected={kind === k.id}
              className={`acq-tab ${kind === k.id ? 'on' : ''}`}
              onClick={() => {
                setKind(k.id)
                setResults(null)
                setSearchError(null)
              }}
            >
              {k.label}
            </button>
          ))}
        </div>
        <form className="acq-form" onSubmit={(e) => void runSearch(e)}>
          <div className="field acq-field">
            <input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={placeholder}
              aria-label={placeholder}
              enterKeyHint="search"
              autoCapitalize="off"
              autoCorrect="off"
            />
          </div>
          {kind === 'song' && (
            <div className="field acq-field">
              <input
                value={byArtist}
                onChange={(e) => setByArtist(e.target.value)}
                placeholder="By artist (optional)"
                aria-label="By artist (optional)"
                enterKeyHint="search"
                autoCapitalize="off"
                autoCorrect="off"
              />
            </div>
          )}
          <button
            type="submit"
            className="btn btn-primary acq-submit"
            disabled={searching || !query.trim() || !enabled}
          >
            {searching ? <span className="download-spinner" aria-hidden /> : <IconSearch size={16} />}
            <span>{searching ? 'Searching…' : 'Search'}</span>
          </button>
        </form>
        {kind === 'song' && !results && !searchError && (
          <p className="field-hint acq-hint">
            Finds the albums and singles that contain the song.
            {state?.enabled && state.musicbrainzUrl
              ? ' Using your local MusicBrainz mirror.'
              : ' Song search uses MusicBrainz, so it can take a few seconds.'}
          </p>
        )}
        {searchError && <div className="alert alert-error acq-alert">{searchError}</div>}
        {results && results.length === 0 && (
          <p className="field-hint acq-hint">No matches. Try fewer words, or add the artist.</p>
        )}
        {results && results.length > 0 && (
          <ul className="acq-list acq-results">
            {results.map((x) => {
              const queued = requestedIds.get(x.id)
              const s = sent[x.id]
              const canRetryQueued = queued ? RETRYABLE_STATUSES.has(queued.status) : false
              const done = s === 'sent' || (Boolean(queued) && !canRetryQueued)
              const busy = s === 'sending'
              const retryBusy = queued ? retrying[queued.rid] : false
              return (
                <li key={`${x.kind}-${x.id}`} className="acq-row">
                  <div className="acq-row-text">
                    <strong>{x.title}</strong>
                    <span>{x.sub}</span>
                    {x.inLibrary && <span className="acq-tag">In Lidarr</span>}
                  </div>
                  {canRetryQueued && queued ? (
                    <div className="acq-row-side">
                      <span className={`acq-status acq-status--${statusTone(queued.status)}`}>
                        {queued.status === 'running' ? runningLabel : (STATUS_LABEL[queued.status] ?? queued.status)}
                      </span>
                      <SearchAgainButton
                        busy={retryBusy}
                        onHold={() => void searchAgain(queued)}
                        onHint={() => toast('Hold to search again')}
                      />
                    </div>
                  ) : (
                    <button
                      type="button"
                      className={`btn btn-sm touch-44 acq-get ${done ? 'btn-secondary' : 'btn-primary'}`}
                      disabled={busy || done}
                      onClick={() => void request(x)}
                    >
                      {busy ? (
                        <span className="download-spinner" aria-hidden />
                      ) : done ? (
                        <IconCheck size={14} />
                      ) : (
                        <IconDownload size={14} />
                      )}
                      <span>
                        {done
                          ? queued
                            ? queued.status === 'running'
                              ? runningLabel
                              : (STATUS_LABEL[queued.status] ?? queued.status)
                            : 'Requested'
                          : s === 'failed'
                            ? 'Retry'
                            : x.kind === 'artist'
                              ? 'Discography'
                              : 'Get it'}
                      </span>
                    </button>
                  )}
                </li>
              )
            })}
          </ul>
        )}
      </div>

      {stateError && (
        <div className="alert alert-error acq-alert">
          {stateError}
          <button type="button" className="btn btn-ghost btn-sm" onClick={() => void refresh()}>
            <IconRefresh size={14} /> Retry
          </button>
        </div>
      )}
      {!state && !stateError && <p className="field-hint acq-hint">Connecting…</p>}

      {enabled && (
        <div className="prefs-card">
          <div className="prefs-card-head">
            <IconMusic size={16} />
            <h3>Your requests</h3>
          </div>
          {workerBusy && worker?.phase && (
            <p className="field-hint acq-hint acq-worker">
              <span className="acq-pulse" aria-hidden />
              {worker.phase}
              {worker.current ? `: ${worker.current}` : ''}
            </p>
          )}
          {state.requests.error && (
            <div className="alert alert-error acq-alert">{state.requests.error}</div>
          )}
          {requests.length ? (
            <ul className="acq-list">
              {requests.map((r) => (
                <RequestRow
                  key={r.rid}
                  r={r}
                  retrying={retrying[r.rid]}
                  runningLabel={runningLabel}
                  onSearchAgain={(req) => void searchAgain(req)}
                  onHint={() => toast('Hold to search again')}
                />
              ))}
            </ul>
          ) : (
            <p className="field-hint acq-hint">
              Nothing requested yet. Requests skip the queue: they&apos;re added to Lidarr and
              {lidarrOnly
                ? ' searched with Lidarr’s download clients straight away.'
                : ' searched on Soulseek straight away.'}
            </p>
          )}
        </div>
      )}

      {enabled && (
        <div className="prefs-card">
          <div className="prefs-card-head">
            <IconDownload size={16} />
            <h3>Downloads</h3>
            {activeDownloads.length > 0 && (
              <span className="role-pill role-pill--admin">{activeDownloads.length} active</span>
            )}
          </div>
          <p className="field-hint acq-hint">
            Downloader is {state.soularr.phase === 'idle' ? 'idle' : state.soularr.phase}
            {state.soularr.current ? ` · ${state.soularr.current}` : ''}
            {state.wanted != null ? ` · ${state.wanted.toLocaleString()} albums wanted` : ''}
          </p>
          {downloads.length ? (
            <ul className="acq-list">
              {downloads.slice(0, 15).map((d) => (
                <DownloadRow key={`${d.user}-${d.name}`} d={d} />
              ))}
            </ul>
          ) : (
            <p className="field-hint acq-hint">
              {lidarrOnly ? 'No Lidarr downloads right now.' : 'No Soulseek transfers right now.'}
            </p>
          )}
        </div>
      )}

      {enabled && state.imports.length > 0 && (
        <div className="prefs-card">
          <div className="prefs-card-head">
            <IconCheck size={16} />
            <h3>Recently imported</h3>
          </div>
          <ul className="acq-list">
            {state.imports.slice(0, 10).map((i, n) => (
              <li key={`${i.t}-${n}`} className="acq-row">
                <div className="acq-row-text">
                  <strong>{i.album}</strong>
                  <span>
                    {i.artist} · {ago(new Date(i.t).getTime() / 1000)}
                  </span>
                </div>
              </li>
            ))}
          </ul>
        </div>
      )}
    </section>
  )
}
