import { useEffect, useState } from 'react'
import type { CloudflareAuthMode, ServerConfig } from '../api/types'
import {
  defaultServerConfig,
  isLocalLibrary,
  localLibraryConfig,
} from '../api/types'
import { health, testServerConfig } from '../api/account'
import { ping } from '../api/subsonic'
import { useConfigStore } from '../stores/config'
import { useAuthStore } from '../stores/auth'
import { useEnrichmentStore } from '../stores/enrichment'
import { usePrefsStore } from '../stores/prefs'
import { useConnectionStore } from '../lib/connection-mode'
import {
  getHostLanBase,
  probeHostLan,
  probeMusicLan,
  setHostLanBase,
  useLanRouteStore,
} from '../lib/lan-route'
import { getStoredApiBase, validateApiBaseUrl } from '../lib/api-base'
import { syncServiceWorkerAuth } from '../lib/sw-bridge'
import { IconCloud, IconShield, IconCirrusMark, IconMusic, IconDisc } from './Icons'

interface SetupProps {
  initial?: ServerConfig | null
  onDone?: () => void
  asPage?: boolean
}

export function Setup({ initial, onDone, asPage = true }: SetupProps) {
  const setServer = useConfigStore((s) => s.setServer)
  const setConnected = useConfigStore((s) => s.setConnected)
  const enrichmentEnabled = useEnrichmentStore((s) => s.enabled)
  const setEnrichmentEnabled = useEnrichmentStore((s) => s.setEnabled)
  const clearEnrichmentCache = useEnrichmentStore((s) => s.clearCache)
  const lrclibBaseUrl = usePrefsStore((s) => s.lrclibBaseUrl)
  const setLrclibBaseUrl = usePrefsStore((s) => s.setLrclibBaseUrl)
  const user = useAuthStore((s) => s.user)
  const direct = useConnectionStore((s) => s.mode === 'direct')
  const musicOnLan = useLanRouteStore((s) => Boolean(s.musicLanUrl))
  const hostOnLan = useLanRouteStore((s) => s.host === 'lan')
  const [hostLan, setHostLan] = useState(() => getHostLanBase())

  const saveHostLan = () => {
    const raw = hostLan.trim()
    if (raw === getHostLanBase()) return
    try {
      const cleaned = raw
        ? validateApiBaseUrl(/^https?:\/\//i.test(raw) ? raw : `http://${raw}`)
        : ''
      setHostLanBase(cleaned)
      setHostLan(cleaned)
      void probeHostLan()
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    }
  }

  const [libraryInfo, setLibraryInfo] = useState<{
    libraryEnabled?: boolean
    libraryReady?: boolean
    library?: { songs?: number; albums?: number; lastScanStatus?: string }
  } | null>(null)

  const initialLocal = isLocalLibrary(initial)
  const [mode, setMode] = useState<'choose' | 'local' | 'external'>(() => {
    if (direct) return 'external'
    if (initialLocal) return 'local'
    if (initial?.url) return 'external'
    return 'choose'
  })

  const [form, setForm] = useState<ServerConfig>(() => initial ?? defaultServerConfig())
  const [testing, setTesting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [success, setSuccess] = useState<string | null>(null)
  const [customHeaderRows, setCustomHeaderRows] = useState<
    { key: string; value: string }[]
  >(() => {
    const h = initial?.cloudflare.customHeaders ?? {}
    const rows = Object.entries(h).map(([key, value]) => ({ key, value }))
    return rows.length ? rows : [{ key: '', value: '' }]
  })

  useEffect(() => {
    if (direct) {
      setLibraryInfo(null)
      return
    }
    void health()
      .then((h) => {
        setLibraryInfo(h)
      })
      .catch(() => setLibraryInfo(null))
  }, [initial?.url, mode, direct])

  /** Ping music server — client-side in direct mode, via Cirrus when available */
  const verifyServer = async (config: ServerConfig) => {
    if (direct) {
      const info = await ping(config)
      return {
        type: info.type,
        version: info.version,
        serverVersion: info.serverVersion,
        openSubsonic: info.openSubsonic,
      }
    }
    return testServerConfig(config)
  }

  const update = <K extends keyof ServerConfig>(key: K, value: ServerConfig[K]) => {
    setForm((f) => ({ ...f, [key]: value }))
    setError(null)
    setSuccess(null)
  }

  const updateCf = <K extends keyof ServerConfig['cloudflare']>(
    key: K,
    value: ServerConfig['cloudflare'][K],
  ) => {
    setForm((f) => ({
      ...f,
      cloudflare: { ...f.cloudflare, [key]: value },
    }))
    setError(null)
    setSuccess(null)
  }

  const buildConfig = (): ServerConfig => {
    const customHeaders: Record<string, string> = {}
    for (const row of customHeaderRows) {
      if (row.key.trim()) customHeaders[row.key.trim()] = row.value
    }
    return {
      ...form,
      url: form.url.trim().replace(/\/+$/, ''),
      lanUrl: (form.lanUrl ?? '').trim().replace(/\/+$/, ''),
      kind: 'external',
      cloudflare: {
        ...form.cloudflare,
        customHeaders,
      },
    }
  }

  const handleUseLocal = async () => {
    setTesting(true)
    setError(null)
    setSuccess(null)
    try {
      const config = localLibraryConfig(user?.username || 'user')
      await setServer(config)
      await syncServiceWorkerAuth(config)
      const info = await verifyServer(config)
      setConnected(true, {
        type: info.type || 'cirrus',
        version: info.version,
        serverVersion: info.serverVersion,
      })
      setSuccess(
        `Using Cirrus library${
          libraryInfo?.library?.songs != null
            ? ` · ${libraryInfo.library.songs} tracks indexed`
            : ''
        }`,
      )
      onDone?.()
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setTesting(false)
    }
  }

  const handleTest = async () => {
    setTesting(true)
    setError(null)
    setSuccess(null)
    const config = buildConfig()
    try {
      const info = await verifyServer(config)
      const lan = config.lanUrl
        ? (await probeMusicLan(config)) === 'lan'
          ? ' · LAN reachable'
          : ' · LAN not reachable from here'
        : ''
      setSuccess(
        `Connected to ${info.type || 'Subsonic'} ${info.serverVersion || info.version}${
          info.openSubsonic ? ' (OpenSubsonic)' : ''
        }${lan}`,
      )
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setTesting(false)
    }
  }

  const handleSave = async () => {
    setTesting(true)
    setError(null)
    const config = buildConfig()
    try {
      await setServer(config)
      await syncServiceWorkerAuth(config)
      try {
        const info = await verifyServer(config)
        setConnected(true, {
          type: info.type,
          version: info.version,
          serverVersion: info.serverVersion,
        })
      } catch {
        setConnected(true)
      }
      onDone?.()
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setTesting(false)
    }
  }

  return (
    <div className={asPage ? 'setup-page' : 'setup-inline'}>
      {asPage && (
        <div className="setup-hero">
          <div className="setup-logo">
            <IconCirrusMark size={40} />
          </div>
          <h1>Cirrus</h1>
          <p className="setup-tagline">
            {direct
              ? 'Connect to your Navidrome or OpenSubsonic server. Credentials stay on this device.'
              : 'Use Cirrus as your music server (scan folders on disk) or connect an existing Navidrome / Subsonic host — including Cloudflare Zero Trust.'}
          </p>
        </div>
      )}

      <div className="setup-card">
        {!asPage && <h2>Server settings</h2>}

        {!direct && (
          <section className="form-section">
            <h3>
              <IconCirrusMark size={16} /> Cirrus host
            </h3>
            <label className="field">
              <span>Local network URL (optional)</span>
              <input
                value={hostLan}
                onChange={(e) => setHostLan(e.target.value)}
                onBlur={saveHostLan}
                placeholder="http://192.168.1.10:9180"
                inputMode="url"
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
              />
              <span className="field-hint">
                Reach Cirrus directly on your home network; falls back to{' '}
                {getStoredApiBase() || 'the public URL'} elsewhere.
                {getHostLanBase()
                  ? hostOnLan
                    ? ' Currently connected over LAN.'
                    : ' Currently connected over the internet.'
                  : ''}
              </span>
            </label>
          </section>
        )}

        {(mode === 'choose' || (asPage && !initial?.url && !direct)) && (
          <section className="form-section">
            <h3>
              <IconMusic size={16} /> Where is your music?
            </h3>
            <div className="setup-mode-grid">
              <button
                type="button"
                className={`setup-mode-card ${libraryInfo?.libraryEnabled ? '' : 'disabled'}`}
                disabled={!libraryInfo?.libraryEnabled || testing}
                onClick={() => {
                  setMode('local')
                  void handleUseLocal()
                }}
              >
                <IconCirrusMark size={28} />
                <strong>Cirrus library</strong>
                <span>
                  {libraryInfo?.libraryEnabled
                    ? libraryInfo.libraryReady
                      ? `${libraryInfo.library?.songs ?? 0} tracks ready — no Navidrome needed`
                      : 'Music folder mounted — will scan on connect'
                    : 'Mount music at CIRRUS_MUSIC_PATH to enable'}
                </span>
              </button>
              <button
                type="button"
                className="setup-mode-card"
                onClick={() => setMode('external')}
              >
                <IconDisc size={28} />
                <strong>External server</strong>
                <span>Navidrome, Gonic, Ampache, or any OpenSubsonic host</span>
              </button>
            </div>
            {mode === 'choose' && error && (
              <div className="alert alert-error">{error}</div>
            )}
            {mode === 'choose' && success && (
              <div className="alert alert-success">{success}</div>
            )}
          </section>
        )}

        {mode === 'local' && (
          <section className="form-section">
            <h3>
              <IconCirrusMark size={16} /> Cirrus library
            </h3>
            <p className="hint">
              Music is streamed from folders on this Cirrus host. Admins can rescan
              under You → Admin.
            </p>
            {libraryInfo?.library && (
              <p className="hint">
                Indexed: {libraryInfo.library.songs ?? 0} songs ·{' '}
                {libraryInfo.library.albums ?? 0} albums · status{' '}
                {libraryInfo.library.lastScanStatus || '—'}
              </p>
            )}
            <div className="setup-actions">
              <button
                type="button"
                className="btn btn-primary"
                disabled={testing || !libraryInfo?.libraryEnabled}
                onClick={() => void handleUseLocal()}
              >
                {testing ? 'Connecting…' : 'Use Cirrus library'}
              </button>
              <button
                type="button"
                className="btn btn-secondary"
                onClick={() => setMode('external')}
              >
                Use external instead
              </button>
            </div>
            {error && <div className="alert alert-error">{error}</div>}
            {success && <div className="alert alert-success">{success}</div>}
          </section>
        )}

        {mode === 'external' && (
          <>
            <section className="form-section">
              <h3>
                <IconMusic size={16} /> Music server
              </h3>
              {libraryInfo?.libraryEnabled && (
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  style={{ marginBottom: '0.75rem' }}
                  onClick={() => setMode('local')}
                >
                  ← Back to Cirrus library
                </button>
              )}
              <label className="field">
                <span>Display name</span>
                <input
                  value={form.name}
                  onChange={(e) => update('name', e.target.value)}
                  placeholder="Home Navidrome"
                />
              </label>
              <label className="field">
                <span>Server URL</span>
                <input
                  value={form.url}
                  onChange={(e) => update('url', e.target.value)}
                  placeholder="https://navidrome.example.com"
                  autoCapitalize="none"
                  autoCorrect="off"
                />
              </label>
              <label className="field">
                <span>Local network URL (optional)</span>
                <input
                  value={form.lanUrl ?? ''}
                  onChange={(e) => update('lanUrl', e.target.value)}
                  placeholder="http://192.168.1.10:4533"
                  inputMode="url"
                  autoCapitalize="none"
                  autoCorrect="off"
                  spellCheck={false}
                />
                <span className="field-hint">
                  Used when reachable (faster, skips Zero Trust); falls back to the
                  Server URL away from home.
                  {form.lanUrl?.trim() && initial?.lanUrl === form.lanUrl
                    ? musicOnLan
                      ? ' Currently connected over LAN.'
                      : ' Currently connected over the internet.'
                    : ''}
                </span>
              </label>
              <label className="field">
                <span>Username</span>
                <input
                  value={form.username}
                  onChange={(e) => update('username', e.target.value)}
                  autoCapitalize="none"
                  autoCorrect="off"
                />
              </label>
              <label className="field">
                <span>Password</span>
                <input
                  type="password"
                  value={form.password}
                  onChange={(e) => update('password', e.target.value)}
                  autoComplete="off"
                />
              </label>
              <label className="prefs-toggle">
                <div className="prefs-label">
                  <strong>Legacy password auth</strong>
                  <span>Send plaintext password (old Subsonic servers)</span>
                </div>
                <input
                  type="checkbox"
                  checked={form.legacyAuth}
                  onChange={(e) => update('legacyAuth', e.target.checked)}
                />
              </label>
            </section>

            <section className="form-section">
              <h3>
                <IconShield size={16} /> Cloudflare Zero Trust
              </h3>
              <label className="field">
                <span>Mode</span>
                <select
                  value={form.cloudflare.mode}
                  onChange={(e) =>
                    updateCf('mode', e.target.value as CloudflareAuthMode)
                  }
                >
                  <option value="none">None</option>
                  <option value="service-token">Service Token (recommended)</option>
                  <option value="jwt">Access JWT</option>
                  <option value="custom">Custom headers</option>
                </select>
              </label>
              {form.cloudflare.mode === 'service-token' && (
                <>
                  <label className="field">
                    <span>Client ID</span>
                    <input
                      value={form.cloudflare.clientId}
                      onChange={(e) => updateCf('clientId', e.target.value)}
                      autoCapitalize="none"
                    />
                  </label>
                  <label className="field">
                    <span>Client Secret</span>
                    <input
                      type="password"
                      value={form.cloudflare.clientSecret}
                      onChange={(e) => updateCf('clientSecret', e.target.value)}
                      autoComplete="off"
                    />
                  </label>
                </>
              )}
              {form.cloudflare.mode === 'jwt' && (
                <label className="field">
                  <span>JWT</span>
                  <textarea
                    value={form.cloudflare.jwt}
                    onChange={(e) => updateCf('jwt', e.target.value)}
                    rows={3}
                  />
                </label>
              )}
              {(form.cloudflare.mode === 'custom' ||
                form.cloudflare.mode === 'service-token' ||
                form.cloudflare.mode === 'jwt') && (
                <div className="custom-headers">
                  <span className="field-label">Extra headers</span>
                  {customHeaderRows.map((row, i) => (
                    <div key={i} className="header-row">
                      <input
                        placeholder="Header"
                        value={row.key}
                        onChange={(e) => {
                          const next = [...customHeaderRows]
                          next[i] = { ...next[i], key: e.target.value }
                          setCustomHeaderRows(next)
                        }}
                      />
                      <input
                        placeholder="Value"
                        value={row.value}
                        onChange={(e) => {
                          const next = [...customHeaderRows]
                          next[i] = { ...next[i], value: e.target.value }
                          setCustomHeaderRows(next)
                        }}
                      />
                    </div>
                  ))}
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    onClick={() =>
                      setCustomHeaderRows([...customHeaderRows, { key: '', value: '' }])
                    }
                  >
                    Add header
                  </button>
                </div>
              )}
            </section>

            <section className="form-section">
              <h3>
                <IconCloud size={16} /> Extras
              </h3>
              <label className="prefs-toggle">
                <div className="prefs-label">
                  <strong>Online enrichment</strong>
                  <span>Fetch covers / lyrics only when missing on the server</span>
                </div>
                <input
                  type="checkbox"
                  checked={enrichmentEnabled}
                  onChange={(e) => setEnrichmentEnabled(e.target.checked)}
                />
              </label>
              <label className="field">
                <span>LRCLIB server (optional)</span>
                <input
                  type="url"
                  inputMode="url"
                  autoComplete="off"
                  spellCheck={false}
                  placeholder="https://lyrics.example.com"
                  value={lrclibBaseUrl}
                  disabled={!enrichmentEnabled}
                  onChange={(e) => setLrclibBaseUrl(e.target.value)}
                />
                <span className="field-hint">
                  Self-hosted first, then public lrclib.net
                </span>
              </label>
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                onClick={() => clearEnrichmentCache()}
              >
                Clear enrichment cache
              </button>
            </section>

            {error && <div className="alert alert-error">{error}</div>}
            {success && <div className="alert alert-success">{success}</div>}

            <div className="setup-actions">
              <button
                type="button"
                className="btn btn-secondary"
                disabled={testing}
                onClick={() => void handleTest()}
              >
                Test connection
              </button>
              <button
                type="button"
                className="btn btn-primary"
                disabled={testing}
                onClick={() => void handleSave()}
              >
                {testing ? 'Saving…' : 'Connect'}
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  )
}
