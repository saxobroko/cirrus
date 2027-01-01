import { useCallback, useEffect, useState } from 'react'
import {
  adminGetSettings,
  adminProbeLidarr,
  adminProbeMusicBrainz,
  adminProbeSlskd,
  adminPutSettings,
} from '../api/account'
import { IconDownload, IconSearch } from './Icons'

export function GetMusicSettings() {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [msg, setMsg] = useState<string | null>(null)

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
    setError(null)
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
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    }
  }, [])

  useEffect(() => {
    void refresh()
  }, [refresh])

  return (
    <section className="content-section you-page acq-page">
      <div className="prefs-card admin-panel">
        <div className="prefs-card-head">
          <IconSearch size={16} />
          <h3>MusicBrainz</h3>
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
          <h3>Lidarr</h3>
        </div>
        <p className="field-hint admin-lead">
          Lidarr URL and API key are enough. Cirrus adds the request to Lidarr and
          asks Lidarr to search with its own download clients (qBittorrent, SABnzbd,
          and similar). Add slskd if you want Cirrus to grab from Soulseek instead.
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
          <span>slskd URL (optional)</span>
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
          <span>slskd API key (optional) {slskdKeySet ? '(saved)' : ''}</span>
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
          <span>slskd download folder (Soulseek path, optional)</span>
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
          <span>Same Soulseek folder as Lidarr sees it</span>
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
                setMsg(
                  saved.acquireConfigured
                    ? saved.acquireGrabber === 'lidarr'
                      ? 'Get music is connected through Lidarr'
                      : 'Get music is connected through Lidarr and Soulseek'
                    : 'Saved. Add the Lidarr API key to enable Get music.',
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

      {msg && <div className="alert alert-success">{msg}</div>}
      {error && <div className="alert alert-error">{error}</div>}
    </section>
  )
}
