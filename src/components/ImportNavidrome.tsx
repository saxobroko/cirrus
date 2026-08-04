import { useMemo, useState } from 'react'
import {
  importFromNavidrome,
  type ImportNavidromeReport,
} from '../api/account'
import { useConfigStore } from '../stores/config'
import { isLocalLibrary } from '../api/types'
import { IconCirrusMark, IconRefresh } from './Icons'

/**
 * Migrate likes + playlists from a remote Navidrome/Subsonic host
 * into the local Cirrus library (per-account).
 */
export function ImportNavidrome() {
  const server = useConfigStore((s) => s.server)
  const local = isLocalLibrary(server)

  const [url, setUrl] = useState(() =>
    server && !isLocalLibrary(server) ? server.url : '',
  )
  const [username, setUsername] = useState(() =>
    server && !isLocalLibrary(server) ? server.username : '',
  )
  const [password, setPassword] = useState('')
  const [legacyAuth, setLegacyAuth] = useState(false)
  const [importStars, setImportStars] = useState(true)
  const [importPlaylists, setImportPlaylists] = useState(true)
  const [replacePlaylists, setReplacePlaylists] = useState(false)
  const [useCf, setUseCf] = useState(
    () =>
      Boolean(
        server &&
          !isLocalLibrary(server) &&
          server.cloudflare.mode === 'service-token',
      ),
  )
  const [cfId, setCfId] = useState(
    () =>
      (server && !isLocalLibrary(server) && server.cloudflare.clientId) || '',
  )
  const [cfSecret, setCfSecret] = useState(
    () =>
      (server && !isLocalLibrary(server) && server.cloudflare.clientSecret) ||
      '',
  )

  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [report, setReport] = useState<ImportNavidromeReport | null>(null)

  const canSubmit = useMemo(
    () =>
      Boolean(url.trim() && username.trim() && password && (importStars || importPlaylists)),
    [url, username, password, importStars, importPlaylists],
  )

  if (!local) {
    return (
      <div className="prefs-card">
        <div className="prefs-card-head">
          <IconCirrusMark size={16} />
          <h3>Import from Navidrome</h3>
        </div>
        <p className="field-hint">
          Switch this account to the <strong>Cirrus library</strong> first
          (Settings → music server / reconnect setup), scan your files, then
          import likes and playlists from Navidrome here.
        </p>
      </div>
    )
  }

  const run = async () => {
    setBusy(true)
    setError(null)
    setReport(null)
    try {
      const { report: r } = await importFromNavidrome({
        url: url.trim(),
        username: username.trim(),
        password,
        legacyAuth,
        importStars,
        importPlaylists,
        replacePlaylists,
        cloudflare: useCf
          ? {
              mode: 'service-token',
              clientId: cfId.trim(),
              clientSecret: cfSecret.trim(),
            }
          : { mode: 'none' },
      })
      setReport(r)
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="prefs-card">
      <div className="prefs-card-head">
        <IconCirrusMark size={16} />
        <h3>Import from Navidrome</h3>
      </div>
      <p className="field-hint admin-lead">
        Copy <strong>liked songs</strong> and <strong>playlists</strong> from an
        existing Navidrome (or OpenSubsonic) server into your Cirrus library.
        Tracks are matched by artist / album / title — scan the same files into
        Cirrus first for best results.
      </p>

      <label className="field">
        <span>Navidrome URL</span>
        <input
          type="text"
          value={url}
          onChange={(e) => setUrl(e.target.value)}
          placeholder="https://navidrome.example.com"
          autoCapitalize="none"
          autoCorrect="off"
        />
      </label>
      <label className="field">
        <span>Username</span>
        <input
          type="text"
          value={username}
          onChange={(e) => setUsername(e.target.value)}
          autoCapitalize="none"
          autoCorrect="off"
        />
      </label>
      <label className="field">
        <span>Password</span>
        <input
          type="password"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          autoComplete="off"
        />
      </label>

      <label className="prefs-toggle">
        <div className="prefs-label">
          <strong>Import liked songs</strong>
          <span>Stars on tracks (and albums/artists when matchable)</span>
        </div>
        <input
          type="checkbox"
          checked={importStars}
          onChange={(e) => setImportStars(e.target.checked)}
        />
      </label>
      <label className="prefs-toggle">
        <div className="prefs-label">
          <strong>Import playlists</strong>
          <span>Creates or merges playlists by name on your account</span>
        </div>
        <input
          type="checkbox"
          checked={importPlaylists}
          onChange={(e) => setImportPlaylists(e.target.checked)}
        />
      </label>
      {importPlaylists && (
        <label className="prefs-toggle">
          <div className="prefs-label">
            <strong>Replace same-name playlists</strong>
            <span>Off = merge new tracks into existing playlists</span>
          </div>
          <input
            type="checkbox"
            checked={replacePlaylists}
            onChange={(e) => setReplacePlaylists(e.target.checked)}
          />
        </label>
      )}
      <label className="prefs-toggle">
        <div className="prefs-label">
          <strong>Legacy password auth</strong>
          <span>Only if Navidrome needs plaintext password auth</span>
        </div>
        <input
          type="checkbox"
          checked={legacyAuth}
          onChange={(e) => setLegacyAuth(e.target.checked)}
        />
      </label>
      <label className="prefs-toggle">
        <div className="prefs-label">
          <strong>Behind Cloudflare Access</strong>
          <span>Service token for the Navidrome host</span>
        </div>
        <input
          type="checkbox"
          checked={useCf}
          onChange={(e) => setUseCf(e.target.checked)}
        />
      </label>
      {useCf && (
        <>
          <label className="field">
            <span>CF Access Client ID</span>
            <input
              value={cfId}
              onChange={(e) => setCfId(e.target.value)}
              autoCapitalize="none"
            />
          </label>
          <label className="field">
            <span>CF Access Client Secret</span>
            <input
              type="password"
              value={cfSecret}
              onChange={(e) => setCfSecret(e.target.value)}
              autoComplete="off"
            />
          </label>
        </>
      )}

      <div className="prefs-actions">
        <button
          type="button"
          className="btn btn-primary btn-sm"
          disabled={busy || !canSubmit}
          onClick={() => void run()}
        >
          <IconRefresh size={14} />
          {busy ? 'Importing…' : 'Start import'}
        </button>
      </div>

      {error && <div className="alert alert-error">{error}</div>}

      {report && (
        <div className="import-report">
          <p className={report.ok ? 'import-ok' : 'import-warn'}>
            {report.ok ? 'Import finished' : 'Import finished with issues'}
          </p>
          <ul>
            <li>
              Liked songs: <strong>{report.stars.matched}</strong> matched of{' '}
              {report.stars.remoteSongs}
              {report.stars.unmatched
                ? ` (${report.stars.unmatched} not found in Cirrus)`
                : ''}
            </li>
            <li>
              Playlists: <strong>{report.playlists.created}</strong> created,{' '}
              <strong>{report.playlists.updated}</strong> updated of{' '}
              {report.playlists.remote}
              {report.playlists.skippedEmpty
                ? ` · ${report.playlists.skippedEmpty} empty after match`
                : ''}
            </li>
            <li>
              Playlist tracks: {report.playlists.songsMatched} matched
              {report.playlists.songsUnmatched
                ? `, ${report.playlists.songsUnmatched} unmatched`
                : ''}
            </li>
          </ul>
          {report.stars.samples.length > 0 && (
            <details>
              <summary>Sample unmatched likes</summary>
              <ul className="import-samples">
                {report.stars.samples.map((s) => (
                  <li key={s}>{s}</li>
                ))}
              </ul>
            </details>
          )}
          {report.playlists.samples.length > 0 && (
            <details>
              <summary>Sample unmatched playlist tracks</summary>
              <ul className="import-samples">
                {report.playlists.samples.map((s) => (
                  <li key={s}>{s}</li>
                ))}
              </ul>
            </details>
          )}
          {report.errors.length > 0 && (
            <div className="alert alert-error">
              {report.errors.map((e) => (
                <div key={e}>{e}</div>
              ))}
            </div>
          )}
          <p className="field-hint">
            Open <strong>Liked</strong> and <strong>Playlists</strong> to see
            results. Unmatched tracks usually mean different tags or files not
            scanned into Cirrus yet.
          </p>
        </div>
      )}
    </div>
  )
}
