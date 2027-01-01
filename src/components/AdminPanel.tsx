import { useCallback, useEffect, useState } from 'react'
import {
  adminCreateUser,
  adminDeleteUser,
  adminGetSettings,
  adminLibraryScan,
  adminLibraryStatus,
  adminListUsers,
  adminProbeLidarr,
  adminProbeMusicBrainz,
  adminProbeSlskd,
  adminPutSettings,
  adminUpdateUser,
  type AdminListUser,
  type UserRole,
} from '../api/account'
import { useAuthStore } from '../stores/auth'
import { IconShield, IconUsers, IconRefresh, IconCirrusMark, IconSearch, IconDownload } from './Icons'

export function AdminPanel() {
  const me = useAuthStore((s) => s.user)
  const [users, setUsers] = useState<AdminListUser[]>([])
  const [openRegistration, setOpenRegistration] = useState(false)
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [msg, setMsg] = useState<string | null>(null)

  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [role, setRole] = useState<UserRole>('user')
  const [lib, setLib] = useState<{
    enabled: boolean
    ready: boolean
    songs: number
    albums: number
    artists: number
    lastScanAt: string | null
    lastScanStatus: string
    lastScanError: string | null
    musicPaths: string[]
    scan?: { status: string; filesSeen: number; filesIndexed: number }
  } | null>(null)
  const [mbUrl, setMbUrl] = useState('')
  const [mbEnabled, setMbEnabled] = useState(false)
  const [mbProbe, setMbProbe] = useState<string | null>(null)
  const [lidarrUrl, setLidarrUrl] = useState('')
  const [lidarrApiKey, setLidarrApiKey] = useState('')
  const [lidarrKeySet, setLidarrKeySet] = useState(false)
  const [slskdUrl, setSlskdUrl] = useState('')
  const [slskdApiKey, setSlskdApiKey] = useState('')
  const [slskdKeySet, setSlskdKeySet] = useState(false)
  const [slskdDownloadDir, setSlskdDownloadDir] = useState('')
  const [lidarrDownloadDir, setLidarrDownloadDir] = useState('')
  const [lidarrRootFolder, setLidarrRootFolder] = useState('')
  const [acquireProbe, setAcquireProbe] = useState<string | null>(null)

  const refresh = useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      const data = await adminListUsers()
      setUsers(data.users)
      setOpenRegistration(data.openRegistration)
      try {
        const l = await adminLibraryStatus()
        setLib(l)
      } catch {
        setLib(null)
      }
      try {
        const s = await adminGetSettings()
        const url = s.musicbrainzUrl || s.envDefaultMusicbrainzUrl || ''
        setMbUrl(url)
        setMbEnabled(Boolean(s.musicbrainzUrl || s.envDefaultMusicbrainzUrl))
        setLidarrUrl(s.lidarrUrl || '')
        setLidarrKeySet(Boolean(s.lidarrApiKeySet))
        setSlskdUrl(s.slskdUrl || '')
        setSlskdKeySet(Boolean(s.slskdApiKeySet))
        setSlskdDownloadDir(s.slskdDownloadDir || '')
        setLidarrDownloadDir(s.lidarrDownloadDir || '')
        setLidarrRootFolder(s.lidarrRootFolder || '')
      } catch {
        /* settings endpoint optional on older servers */
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void refresh()
  }, [refresh])

  const create = async (e: React.FormEvent) => {
    e.preventDefault()
    setBusy(true)
    setError(null)
    setMsg(null)
    try {
      const u = username.trim()
      if (u.length < 2) throw new Error('Username must be at least 2 characters')
      if (password.length < 8) throw new Error('Password must be 8+ characters')
      await adminCreateUser({ username: u, password, role })
      setUsername('')
      setPassword('')
      setRole('user')
      setMsg(`Created account “${u}”`)
      await refresh()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  const remove = async (user: AdminListUser) => {
    if (user.id === me?.id) return
    if (
      !window.confirm(
        `Delete account “${user.username}”? Their saved music-server settings will be removed.`,
      )
    ) {
      return
    }
    setBusy(true)
    setError(null)
    setMsg(null)
    try {
      await adminDeleteUser(user.id)
      setMsg(`Deleted “${user.username}”`)
      await refresh()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  const toggleRole = async (user: AdminListUser) => {
    if (user.id === me?.id) return
    const next: UserRole = user.role === 'admin' ? 'user' : 'admin'
    setBusy(true)
    setError(null)
    setMsg(null)
    try {
      await adminUpdateUser(user.id, { role: next })
      setMsg(
        next === 'admin'
          ? `“${user.username}” is now an admin`
          : `“${user.username}” is now a regular user`,
      )
      await refresh()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <>
    <div className="prefs-card admin-panel">
      <div className="prefs-card-head">
        <IconCirrusMark size={16} />
        <h3>Admin · music library</h3>
      </div>
      <p className="field-hint admin-lead">
        Built-in media server — scan folders on this host instead of running
        Navidrome. Mount music at <code>CIRRUS_MUSIC_PATH</code> (default{' '}
        <code>/music</code>).
      </p>
      {lib ? (
        <>
          <ul className="admin-lib-stats">
            <li>
              <strong>{lib.songs}</strong> songs
            </li>
            <li>
              <strong>{lib.albums}</strong> albums
            </li>
            <li>
              <strong>{lib.artists}</strong> artists
            </li>
          </ul>
          <p className="field-hint">
            Status: {lib.scan?.status || lib.lastScanStatus}
            {lib.lastScanAt
              ? ` · last ${new Date(lib.lastScanAt).toLocaleString()}`
              : ''}
            {lib.scan?.status === 'scanning'
              ? ` · seen ${lib.scan.filesSeen}, indexed ${lib.scan.filesIndexed}`
              : ''}
          </p>
          {lib.musicPaths?.length > 0 && (
            <p className="field-hint">
              Paths: {lib.musicPaths.join(', ')}
            </p>
          )}
          {lib.lastScanError && (
            <div className="alert alert-error">{lib.lastScanError}</div>
          )}
          <div className="prefs-actions">
            <button
              type="button"
              className="btn btn-primary btn-sm"
              disabled={busy || lib.scan?.status === 'scanning'}
              onClick={async () => {
                setBusy(true)
                setError(null)
                try {
                  await adminLibraryScan(true)
                  setMsg('Library scan started')
                  window.setTimeout(() => void refresh(), 1500)
                } catch (e) {
                  setError(e instanceof Error ? e.message : String(e))
                } finally {
                  setBusy(false)
                }
              }}
            >
              <IconRefresh size={14} /> Rescan library
            </button>
          </div>
        </>
      ) : (
        <p className="field-hint">
          Library module unavailable or not enabled on this host.
        </p>
      )}
    </div>

    <div className="prefs-card admin-panel">
      <div className="prefs-card-head">
        <IconSearch size={16} />
        <h3>Admin · MusicBrainz</h3>
      </div>
      <p className="field-hint admin-lead">
        Song search in Get music hits MusicBrainz. Point this at a local mirror
        (for example <code>http://192.168.1.20:30600</code>) to skip the public
        API rate limit. Leave off to use musicbrainz.org.
      </p>
      <label className="prefs-toggle">
        <div className="prefs-label">
          <strong>Use local MusicBrainz</strong>
          <span>Optional LAN web-service base for song requests</span>
        </div>
        <input
          type="checkbox"
          checked={mbEnabled}
          onChange={(e) => {
            setMbEnabled(e.target.checked)
            if (!e.target.checked) setMbProbe(null)
          }}
        />
      </label>
      {mbEnabled && (
        <label className="field">
          <span>MusicBrainz URL</span>
          <input
            type="url"
            value={mbUrl}
            onChange={(e) => setMbUrl(e.target.value)}
            placeholder="http://192.168.1.20:30600"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
          />
        </label>
      )}
      <div className="prefs-actions">
        <button
          type="button"
          className="btn btn-primary btn-sm"
          disabled={busy}
          onClick={async () => {
            setBusy(true)
            setError(null)
            setMsg(null)
            setMbProbe(null)
            try {
              const url = mbEnabled ? mbUrl.trim().replace(/\/+$/, '') : ''
              if (mbEnabled && !/^https?:\/\//i.test(url)) {
                throw new Error('Enter a full http(s) URL for MusicBrainz')
              }
              const saved = await adminPutSettings({ musicbrainzUrl: url })
              setMbUrl(saved.musicbrainzUrl)
              setMbEnabled(Boolean(saved.musicbrainzUrl))
              setMsg(
                saved.musicbrainzUrl
                  ? `Song search will use ${saved.musicbrainzUrl}`
                  : 'Song search will use the public MusicBrainz API',
              )
            } catch (e) {
              setError(e instanceof Error ? e.message : String(e))
            } finally {
              setBusy(false)
            }
          }}
        >
          Save
        </button>
        {mbEnabled && mbUrl.trim() && (
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            disabled={busy}
            onClick={async () => {
              setMbProbe('Checking…')
              try {
                const r = await adminProbeMusicBrainz(mbUrl.trim().replace(/\/+$/, ''))
                setMbProbe(r.ok ? `Reachable in ${r.ms}ms` : r.error || 'Unreachable')
              } catch (e) {
                setMbProbe(e instanceof Error ? e.message : String(e))
              }
            }}
          >
            Test
          </button>
        )}
      </div>
      {mbProbe && <p className="field-hint">{mbProbe}</p>}
    </div>

    <div className="prefs-card admin-panel">
      <div className="prefs-card-head">
        <IconDownload size={16} />
        <h3>Admin · Get music</h3>
      </div>
      <p className="field-hint admin-lead">
        Cirrus talks to Lidarr and slskd directly. Song search uses MusicBrainz;
        album and artist search use Lidarr. Requests are added to Lidarr, grabbed
        from Soulseek, then imported into the library.
      </p>
      <label className="field">
        <span>Lidarr URL</span>
        <input
          type="url"
          value={lidarrUrl}
          onChange={(e) => setLidarrUrl(e.target.value)}
          placeholder="http://192.168.1.20:8686"
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
        />
      </label>
      <label className="field">
        <span>Lidarr API key {lidarrKeySet ? '(saved)' : ''}</span>
        <input
          type="password"
          value={lidarrApiKey}
          onChange={(e) => setLidarrApiKey(e.target.value)}
          placeholder={lidarrKeySet ? 'Leave blank to keep the saved key' : 'Lidarr Settings → General'}
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
        />
      </label>
      <label className="field">
        <span>slskd URL</span>
        <input
          type="url"
          value={slskdUrl}
          onChange={(e) => setSlskdUrl(e.target.value)}
          placeholder="http://192.168.1.20:5030"
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
        />
      </label>
      <label className="field">
        <span>slskd API key {slskdKeySet ? '(saved)' : ''}</span>
        <input
          type="password"
          value={slskdApiKey}
          onChange={(e) => setSlskdApiKey(e.target.value)}
          placeholder={slskdKeySet ? 'Leave blank to keep the saved key' : 'slskd API key'}
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
        />
      </label>
      <label className="field">
        <span>slskd download folder (path inside Cirrus)</span>
        <input
          type="text"
          value={slskdDownloadDir}
          onChange={(e) => setSlskdDownloadDir(e.target.value)}
          placeholder="/downloads"
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
        />
      </label>
      <label className="field">
        <span>Same folder as Lidarr sees it</span>
        <input
          type="text"
          value={lidarrDownloadDir}
          onChange={(e) => setLidarrDownloadDir(e.target.value)}
          placeholder="/downloads"
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
        />
      </label>
      <label className="field">
        <span>Lidarr root folder (optional)</span>
        <input
          type="text"
          value={lidarrRootFolder}
          onChange={(e) => setLidarrRootFolder(e.target.value)}
          placeholder="Leave blank to use Lidarr’s first root folder"
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
        />
      </label>
      <div className="prefs-actions">
        <button
          type="button"
          className="btn btn-primary btn-sm"
          disabled={busy}
          onClick={async () => {
            setBusy(true)
            setError(null)
            setMsg(null)
            setAcquireProbe(null)
            try {
              const saved = await adminPutSettings({
                lidarrUrl: lidarrUrl.trim().replace(/\/+$/, ''),
                slskdUrl: slskdUrl.trim().replace(/\/+$/, ''),
                slskdDownloadDir: slskdDownloadDir.trim(),
                lidarrDownloadDir: lidarrDownloadDir.trim(),
                lidarrRootFolder: lidarrRootFolder.trim(),
                ...(lidarrApiKey.trim() ? { lidarrApiKey: lidarrApiKey.trim() } : {}),
                ...(slskdApiKey.trim() ? { slskdApiKey: slskdApiKey.trim() } : {}),
              })
              setLidarrUrl(saved.lidarrUrl)
              setSlskdUrl(saved.slskdUrl)
              setLidarrKeySet(saved.lidarrApiKeySet)
              setSlskdKeySet(saved.slskdApiKeySet)
              setLidarrApiKey('')
              setSlskdApiKey('')
              setMsg(saved.acquireConfigured ? 'Get music is connected' : 'Saved. Add both API keys to enable Get music.')
            } catch (e) {
              setError(e instanceof Error ? e.message : String(e))
            } finally {
              setBusy(false)
            }
          }}
        >
          Save
        </button>
        <button
          type="button"
          className="btn btn-secondary btn-sm"
          disabled={busy || !lidarrUrl.trim()}
          onClick={async () => {
            setAcquireProbe('Checking Lidarr…')
            try {
              const r = await adminProbeLidarr(lidarrUrl.trim().replace(/\/+$/, ''), lidarrApiKey.trim() || undefined)
              setAcquireProbe(r.ok ? `Lidarr reachable in ${r.ms}ms` : r.error || 'Lidarr unreachable')
            } catch (e) {
              setAcquireProbe(e instanceof Error ? e.message : String(e))
            }
          }}
        >
          Test Lidarr
        </button>
        <button
          type="button"
          className="btn btn-secondary btn-sm"
          disabled={busy || !slskdUrl.trim()}
          onClick={async () => {
            setAcquireProbe('Checking slskd…')
            try {
              const r = await adminProbeSlskd(slskdUrl.trim().replace(/\/+$/, ''), slskdApiKey.trim() || undefined)
              setAcquireProbe(r.ok ? `slskd reachable in ${r.ms}ms` : r.error || 'slskd unreachable')
            } catch (e) {
              setAcquireProbe(e instanceof Error ? e.message : String(e))
            }
          }}
        >
          Test slskd
        </button>
      </div>
      {acquireProbe && <p className="field-hint">{acquireProbe}</p>}
    </div>

    <div className="prefs-card admin-panel">
      <div className="prefs-card-head">
        <IconUsers size={16} />
        <h3>Admin · accounts</h3>
      </div>
      <p className="field-hint admin-lead">
        Only admins can create accounts. Public signup is{' '}
        <strong>{openRegistration ? 'open' : 'closed'}</strong>
        {openRegistration
          ? ' (CIRRUS_ALLOW_REGISTER=true on the server).'
          : '. Invite people by creating accounts here.'}
      </p>

      <form className="admin-create" onSubmit={(e) => void create(e)}>
        <p className="prefs-mini-title">Create account</p>
        <label className="field">
          <span>Username</span>
          <input
            type="text"
            value={username}
            onChange={(e) => setUsername(e.target.value)}
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            autoComplete="off"
            placeholder="letters, numbers, . _ -"
          />
        </label>
        <label className="field">
          <span>Temporary password</span>
          <input
            type="password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            autoComplete="new-password"
            placeholder="min 8 characters"
          />
        </label>
        <label className="field">
          <span>Role</span>
          <select
            className="prefs-select"
            value={role}
            onChange={(e) => setRole(e.target.value as UserRole)}
          >
            <option value="user">User</option>
            <option value="admin">Admin</option>
          </select>
        </label>
        <div className="prefs-actions">
          <button type="submit" className="btn btn-primary btn-sm" disabled={busy}>
            Create account
          </button>
        </div>
      </form>

      <div className="prefs-divider" />
      <p className="prefs-mini-title">
        Members {loading ? '' : `(${users.length})`}
      </p>

      {loading && <p className="field-hint">Loading users…</p>}

      <ul className="admin-user-list">
        {users.map((u) => (
          <li key={u.id} className="admin-user-row">
            <div className="admin-user-meta">
              <strong>
                {u.displayName || u.username}
                {u.id === me?.id ? ' (you)' : ''}
              </strong>
              <span>
                @{u.username}
                <span className={`role-pill role-pill--${u.role}`}>
                  {u.role === 'admin' ? (
                    <>
                      <IconShield size={10} /> admin
                    </>
                  ) : (
                    'user'
                  )}
                </span>
                {u.hasServer ? ' · server linked' : ''}
              </span>
            </div>
            <div className="admin-user-actions">
              {u.id !== me?.id && (
                <>
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    disabled={busy}
                    onClick={() => void toggleRole(u)}
                  >
                    {u.role === 'admin' ? 'Demote' : 'Make admin'}
                  </button>
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm admin-delete"
                    disabled={busy}
                    onClick={() => void remove(u)}
                  >
                    Delete
                  </button>
                </>
              )}
            </div>
          </li>
        ))}
      </ul>

      {msg && <div className="alert alert-success">{msg}</div>}
      {error && <div className="alert alert-error">{error}</div>}
    </div>
    </>
  )
}
