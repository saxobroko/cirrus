/**
 * Settings → CarPlay diagnostics: session, audio route, native player, event log.
 * Use this after a car test to see why browse failed or what sample rate played.
 */
import { Capacitor } from '@capacitor/core'
import { useCallback, useEffect, useState } from 'react'
import {
  fetchCarPlayDiagnostics,
  probeCarPlaySession,
  syncCarPlaySession,
  type CarPlayDiagnosticsSnapshot,
} from '../lib/carplay-session'
import { IconSpeaker, IconRefresh } from './Icons'

function fmtRate(n?: number | null) {
  if (n == null || !Number.isFinite(n)) return '—'
  return `${Math.round(n)} Hz`
}

function ago(iso?: string | null) {
  if (!iso) return '—'
  const t = Date.parse(iso)
  if (!Number.isFinite(t)) return iso
  const s = Math.round((Date.now() - t) / 1000)
  if (s < 60) return `${s}s ago`
  if (s < 3600) return `${Math.round(s / 60)}m ago`
  return `${Math.round(s / 3600)}h ago`
}

export function CarPlayDiagnosticsCard() {
  const [snap, setSnap] = useState<CarPlayDiagnosticsSnapshot | null>(null)
  const [probeMsg, setProbeMsg] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const ios = Capacitor.getPlatform() === 'ios'

  const refresh = useCallback(async () => {
    if (!ios) return
    setBusy(true)
    try {
      syncCarPlaySession()
      const d = await fetchCarPlayDiagnostics()
      setSnap(d)
    } finally {
      setBusy(false)
    }
  }, [ios])

  useEffect(() => {
    void refresh()
  }, [refresh])

  if (!ios) return null

  const copy = async () => {
    if (!snap) return
    const text = JSON.stringify(snap, null, 2)
    try {
      await navigator.clipboard.writeText(text)
      setProbeMsg('Copied diagnostics JSON')
    } catch {
      setProbeMsg('Could not copy')
    }
  }

  const probe = async () => {
    setBusy(true)
    setProbeMsg(null)
    try {
      syncCarPlaySession()
      const r = await probeCarPlaySession()
      setProbeMsg(r.ok ? `Probe OK — ${r.message}` : `Probe failed — ${r.message}`)
      await refresh()
    } finally {
      setBusy(false)
    }
  }

  const session = snap?.session
  const rate = snap?.audio.sampleRate
  const rateNote =
    rate == null
      ? null
      : Math.abs(rate - 48000) < 100
        ? '48 kHz (typical CarPlay)'
        : Math.abs(rate - 44100) < 100
          ? '44.1 kHz — if this plays over CarPlay via HTML5 it often sounds wrong'
          : `${fmtRate(rate)}`

  return (
    <div className="prefs-card">
      <div className="prefs-card-head">
        <IconSpeaker size={16} />
        <h3>CarPlay diagnostics</h3>
      </div>
      <p className="account-purpose-lead">
        After a car test, refresh here. We need a saved public session (not only
        LAN) so browse works without opening the phone.
      </p>

      <div className="carplay-diag-grid">
        <div>
          <span className="muted">Scene</span>
          <strong>{snap?.sceneConnected ? 'Connected' : 'Not connected'}</strong>
        </div>
        <div>
          <span className="muted">Saved session</span>
          <strong>
            {snap?.hasSession
              ? `${session?.kind ?? '?'} · ${session?.useProxy ? 'proxy' : 'direct'}`
              : 'Missing — open Cirrus signed-in, then Refresh'}
          </strong>
        </div>
        <div>
          <span className="muted">Public base</span>
          <strong className="mono">{session?.apiBase || '—'}</strong>
        </div>
        <div>
          <span className="muted">LAN base</span>
          <strong className="mono">{session?.apiBaseLan || '—'}</strong>
        </div>
        <div>
          <span className="muted">REST roots</span>
          <strong className="mono">{(session?.roots ?? []).join(' → ') || '—'}</strong>
        </div>
        <div>
          <span className="muted">Last browse</span>
          <strong>
            {snap?.lastBrowseOk == null
              ? '—'
              : snap.lastBrowseOk
                ? `OK (${ago(snap.lastBrowseAt)})`
                : `Failed (${ago(snap.lastBrowseAt)})`}
          </strong>
        </div>
        <div>
          <span className="muted">Last error</span>
          <strong>{snap?.lastError || '—'}</strong>
        </div>
        <div>
          <span className="muted">Audio rate</span>
          <strong>
            {fmtRate(rate)}
            {rateNote ? ` · ${rateNote}` : ''}
          </strong>
        </div>
        <div>
          <span className="muted">Outputs</span>
          <strong className="mono">
            {(snap?.audio.outputs ?? []).map((o) => `${o.type}`).join(', ') || '—'}
          </strong>
        </div>
        <div>
          <span className="muted">Native player</span>
          <strong>
            {snap?.player?.playing
              ? `Playing ${snap.player.songId || ''} @ ${Math.round(snap.player.position || 0)}s`
              : snap?.lastPlayer || 'Idle'}
          </strong>
        </div>
      </div>

      {probeMsg && <p className="muted" style={{ marginTop: '0.5rem' }}>{probeMsg}</p>}

      <div className="prefs-actions wrap" style={{ marginTop: '0.75rem' }}>
        <button type="button" className="btn btn-secondary btn-sm" disabled={busy} onClick={() => void refresh()}>
          <IconRefresh size={14} /> Refresh
        </button>
        <button type="button" className="btn btn-secondary btn-sm" disabled={busy} onClick={() => void probe()}>
          Test session
        </button>
        <button type="button" className="btn btn-secondary btn-sm" disabled={!snap} onClick={() => void copy()}>
          Copy JSON
        </button>
      </div>

      {snap?.events?.length ? (
        <details style={{ marginTop: '0.75rem' }}>
          <summary className="muted">Event log ({snap.events.length})</summary>
          <ul className="carplay-diag-log">
            {snap.events.map((e, i) => (
              <li key={`${e.at}-${i}`}>
                <span className="mono muted">{ago(e.at)}</span> <strong>{e.kind}</strong> {e.detail}
              </li>
            ))}
          </ul>
        </details>
      ) : null}
    </div>
  )
}
