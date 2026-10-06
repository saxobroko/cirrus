import { useCallback, useEffect, useRef, useState } from 'react'
import {
  adminBeetsCancel,
  adminBeetsConfig,
  adminBeetsJob,
  adminBeetsNeeds,
  adminBeetsRun,
  adminBeetsSaveConfig,
  adminBeetsStatus,
  type BeetsAction,
  type BeetsJob,
  type BeetsNeed,
  type BeetsNeeds,
  type BeetsStatus,
} from '../api/account'
import {
  IconDisc,
  IconList,
  IconMusic,
  IconRefresh,
  IconSettings,
  IconSparkles,
  IconX,
} from './Icons'

const GROUPS: { id: BeetsAction['group']; title: string; icon: typeof IconMusic }[] = [
  { id: 'import', title: 'Import', icon: IconMusic },
  { id: 'metadata', title: 'Metadata', icon: IconSparkles },
  { id: 'files', title: 'Folders', icon: IconDisc },
  { id: 'report', title: 'Reports', icon: IconList },
]

const STATUS_LABEL: Record<BeetsJob['status'], string> = {
  running: 'Running',
  done: 'Done',
  failed: 'Failed',
  cancelled: 'Cancelled',
}

function duration(s: number): string {
  if (s < 60) return `${s}s`
  if (s < 3600) return `${Math.floor(s / 60)}m ${s % 60}s`
  return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`
}

function elapsed(job: BeetsJob): string {
  const end = job.endedAt ? new Date(job.endedAt).getTime() : Date.now()
  return duration(Math.max(0, Math.round((end - new Date(job.startedAt).getTime()) / 1000)))
}

function JobProgress({ job }: { job: BeetsJob }) {
  const p = job.progress
  if (!p) return null
  const running = job.status === 'running'
  const counted = p.total !== null && p.total > 0
  const pct = counted ? Math.min(100, (p.done / p.total!) * 100) : 0
  let eta = ''
  if (running && counted && p.done > 0 && p.done < p.total!) {
    const spent = (Date.now() - new Date(p.stepStartedAt).getTime()) / 1000
    const left = Math.round((spent / p.done) * (p.total! - p.done))
    if (spent > 5) eta = `about ${duration(left)} left`
  }
  const unit = p.unit ?? 'items'
  return (
    <div className="tools-progress">
      <div className="tools-progress-meta">
        <span>
          {p.steps > 1 ? `Step ${p.step} of ${p.steps} · ` : ''}
          {p.label}
        </span>
        {eta && <span>{eta}</span>}
      </div>
      <div
        className={`tools-progress-bar ${running && !counted ? 'indeterminate' : ''}`}
        role="progressbar"
        aria-valuemin={0}
        aria-valuemax={counted ? p.total! : undefined}
        aria-valuenow={counted ? p.done : undefined}
      >
        <div
          style={{
            width: counted ? `${pct}%` : job.status === 'done' ? '100%' : undefined,
          }}
        />
      </div>
      {p.unit && (
        <p className="tools-progress-count">
          {p.total === null && running && p.done === 0
            ? `Counting ${unit}…`
            : counted
              ? `${p.done.toLocaleString()} of ${p.total!.toLocaleString()} ${unit}`
              : `${p.done.toLocaleString()} ${unit}`}
        </p>
      )}
    </div>
  )
}

function NeedLines({ needs }: { needs: BeetsNeed[] | undefined }) {
  if (!needs?.length) return null
  return (
    <span className="tools-needs">
      {needs.map((n) => (
        <span key={n.text} className={`tools-need ${n.count === 0 && n.clear ? 'tools-need--clear' : ''}`}>
          {n.count === 0 && n.clear
            ? n.clear
            : `${n.count.toLocaleString()}${n.of !== null ? ` of ${n.of.toLocaleString()}` : ''} ${n.unit} ${n.text}`}
        </span>
      ))}
    </span>
  )
}

export function LibraryTools() {
  const [status, setStatus] = useState<BeetsStatus | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [asis, setAsis] = useState(false)

  const [jobId, setJobId] = useState<string | null>(null)
  const [job, setJob] = useState<BeetsJob | null>(null)
  const [lines, setLines] = useState<string[]>([])
  const nextRef = useRef(0)
  const logRef = useRef<HTMLPreElement>(null)
  const jobCardRef = useRef<HTMLDivElement>(null)
  const revealJob = useRef(false)

  const [needs, setNeeds] = useState<BeetsNeeds | null>(null)
  const [needsLoading, setNeedsLoading] = useState(false)

  const [configOpen, setConfigOpen] = useState(false)
  const [configText, setConfigText] = useState('')
  const [configPath, setConfigPath] = useState('')
  const [configMsg, setConfigMsg] = useState<string | null>(null)

  const refresh = useCallback(async () => {
    try {
      const s = await adminBeetsStatus()
      setStatus(s)
      setError(null)
      return s
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
      return null
    }
  }, [])

  const loadNeeds = useCallback(async (force = false) => {
    setNeedsLoading(true)
    try {
      setNeeds(await adminBeetsNeeds(force))
    } catch {
      /* counts are optional */
    } finally {
      setNeedsLoading(false)
    }
  }, [])

  useEffect(() => {
    void loadNeeds()
  }, [loadNeeds])

  useEffect(() => {
    void refresh().then((s) => {
      const initial = s?.current ?? s?.jobs[0]
      if (initial) setJobId(initial.id)
    })
  }, [refresh])

  // Load the selected job's log from scratch, then tail it while running.
  useEffect(() => {
    if (!jobId) return
    let cancelled = false
    let timer = 0
    nextRef.current = 0
    setLines([])
    const tick = async () => {
      try {
        const r = await adminBeetsJob(jobId, nextRef.current)
        if (cancelled) return
        nextRef.current = r.next
        setJob(r.job)
        if (r.lines.length) setLines((prev) => [...prev, ...r.lines].slice(-5000))
        if (r.job.status === 'running') {
          timer = window.setTimeout(() => void tick(), 1000)
        } else {
          void refresh()
          void loadNeeds()
        }
      } catch (e) {
        if (!cancelled) setError(e instanceof Error ? e.message : String(e))
      }
    }
    void tick()
    return () => {
      cancelled = true
      window.clearTimeout(timer)
    }
  }, [jobId, refresh, loadNeeds])

  useEffect(() => {
    const el = logRef.current
    if (el) el.scrollTop = el.scrollHeight
  }, [lines])

  useEffect(() => {
    if (!revealJob.current || job?.id !== jobId) return
    revealJob.current = false
    jobCardRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' })
  }, [job?.id, jobId])

  const run = async (action: BeetsAction) => {
    if (
      action.destructive &&
      !window.confirm(`${action.label}?\n\n${action.description}\n\nThis writes to your music files.`)
    ) {
      return
    }
    setBusy(true)
    setError(null)
    try {
      const r = await adminBeetsRun(action.id, action.id === 'import' ? { asis } : {})
      revealJob.current = true
      setJobId(r.job.id)
      await refresh()
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  const cancel = async () => {
    try {
      await adminBeetsCancel()
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    }
  }

  const openConfig = async () => {
    if (configOpen) {
      setConfigOpen(false)
      return
    }
    setConfigMsg(null)
    try {
      const c = await adminBeetsConfig()
      setConfigText(c.text)
      setConfigPath(c.path)
      setConfigOpen(true)
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    }
  }

  const saveConfig = async () => {
    setConfigMsg(null)
    try {
      await adminBeetsSaveConfig(configText)
      setConfigMsg('Saved')
      await refresh()
    } catch (e) {
      setConfigMsg(e instanceof Error ? e.message : String(e))
    }
  }

  const running = Boolean(status?.current)

  return (
    <section className="content-section you-page library-tools">
      <div className="prefs-card">
        <div className="prefs-card-head">
          <IconMusic size={16} />
          <h3>beets</h3>
          {status?.version && <span className="role-pill role-pill--user">v{status.version}</span>}
        </div>
        {!status && !error && <p className="field-hint">Checking server…</p>}
        {status && !status.available && (
          <div className="alert alert-error">
            beets isn&apos;t available on the Cirrus server
            {status.error ? ` (${status.error})` : ''}. Rebuild the Cirrus image, or set{' '}
            <code>CIRRUS_BEETS_CMD</code>.
          </div>
        )}
        {status && (
          <p className="field-hint library-tools-paths">
            Library <code>{status.libraryDir}</code>
            <br />
            Inbox <code>{status.inbox}</code>
            {status.inboxExists ? '' : ' (not mounted)'}
          </p>
        )}
        {needs && (
          <div className="tools-coverage">
            <span>
              {needs.beetsSongs === null
                ? 'beets hasn’t imported anything yet'
                : needs.librarySongs !== null
                  ? `beets manages ${needs.beetsSongs.toLocaleString()} of ${needs.librarySongs.toLocaleString()} songs. Cover, lyrics, genre and ReplayGain counts only include those.`
                  : `beets manages ${needs.beetsSongs.toLocaleString()} songs`}
            </span>
            <button
              type="button"
              className="btn btn-ghost btn-sm touch-44"
              disabled={needsLoading}
              onClick={() => void loadNeeds(true)}
            >
              <IconRefresh size={14} /> {needsLoading ? 'Counting…' : 'Recount'}
            </button>
          </div>
        )}
        {needs?.error && <p className="field-hint">{needs.error}</p>}
        {status?.available && !status.libraryWritable && (
          <div className="alert alert-error">
            The music folder is read-only on the server. Remove <code>:ro</code> from the
            music volume so beets can write tags and move files.
          </div>
        )}
        {error && <div className="alert alert-error">{error}</div>}
      </div>

      {job && (
        <div ref={jobCardRef} className="prefs-card library-tools-job">
          <div className="prefs-card-head">
            <h3>{job.label}</h3>
            <span className={`tools-status tools-status--${job.status}`}>
              {STATUS_LABEL[job.status]} · {elapsed(job)}
            </span>
          </div>
          <JobProgress job={job} />
          <pre ref={logRef} className="tools-log">
            {lines.length ? lines.join('\n') : 'Waiting for output…'}
          </pre>
          {job.status === 'running' && (
            <div className="prefs-actions">
              <button type="button" className="btn btn-secondary btn-sm touch-44" onClick={() => void cancel()}>
                <IconX size={14} /> Cancel
              </button>
            </div>
          )}
        </div>
      )}

      {status?.available &&
        GROUPS.map((g) => {
          const actions = status.actions.filter((a) => a.group === g.id)
          if (!actions.length) return null
          return (
            <div key={g.id} className="prefs-card">
              <div className="prefs-card-head">
                <g.icon size={16} />
                <h3>{g.title}</h3>
              </div>
              {g.id === 'import' && (
                <label className="prefs-toggle">
                  <div className="prefs-label">
                    <strong>Import unmatched as-is</strong>
                    <span>Off: albums without a confident match stay in the inbox</span>
                  </div>
                  <input type="checkbox" checked={asis} onChange={(e) => setAsis(e.target.checked)} />
                </label>
              )}
              {actions.map((a) => (
                <div key={a.id} className="prefs-row tools-action">
                  <div className="prefs-label">
                    <strong>{a.label}</strong>
                    <span>{a.unavailable ?? a.description}</span>
                    <NeedLines needs={needs?.items[a.id]} />
                  </div>
                  <button
                    type="button"
                    className={`btn btn-sm touch-44 ${a.destructive ? 'btn-primary' : 'btn-secondary'}`}
                    disabled={busy || running || Boolean(a.unavailable)}
                    aria-label={`Run ${a.label}`}
                    onClick={() => void run(a)}
                  >
                    Run
                  </button>
                </div>
              ))}
            </div>
          )
        })}

      {status && status.jobs.length > 0 && (
        <div className="prefs-card">
          <div className="prefs-card-head">
            <IconList size={16} />
            <h3>Recent jobs</h3>
          </div>
          {status.jobs.map((j) => (
            <button
              key={j.id}
              type="button"
              className={`prefs-row tools-job-row ${j.id === jobId ? 'active' : ''}`}
              onClick={() => {
                revealJob.current = true
                setJobId(j.id)
              }}
            >
              <div className="prefs-label">
                <strong>{j.label}</strong>
                <span>
                  {new Date(j.startedAt).toLocaleString()} · {elapsed(j)}
                </span>
              </div>
              <span className={`tools-status tools-status--${j.status}`}>{STATUS_LABEL[j.status]}</span>
            </button>
          ))}
        </div>
      )}

      {status && (
        <div className="prefs-card">
          <div className="prefs-card-head">
            <IconSettings size={16} />
            <h3>Config</h3>
          </div>
          <div className="prefs-row">
            <div className="prefs-label">
              <strong>beets config.yaml</strong>
              <span>Path format, plugins and import behaviour</span>
            </div>
            <button type="button" className="btn btn-secondary btn-sm touch-44" onClick={() => void openConfig()}>
              {configOpen ? 'Close' : 'Edit'}
            </button>
          </div>
          {configOpen && (
            <>
              <p className="field-hint">
                <code>{configPath}</code>
              </p>
              <textarea
                className="tools-config"
                value={configText}
                onChange={(e) => setConfigText(e.target.value)}
                spellCheck={false}
                autoCapitalize="none"
                autoCorrect="off"
              />
              <div className="prefs-actions">
                <button
                  type="button"
                  className="btn btn-primary btn-sm touch-44"
                  disabled={running}
                  onClick={() => void saveConfig()}
                >
                  Save
                </button>
                {configMsg && <span className="field-hint">{configMsg}</span>}
              </div>
            </>
          )}
        </div>
      )}
    </section>
  )
}
