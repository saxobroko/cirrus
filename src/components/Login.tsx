import { useMemo, useState } from 'react'
import { useAuthStore } from '../stores/auth'
import { testCirrusConnection } from '../api/account'
import { IconCirrusMark, IconDisc, IconShield } from './Icons'
import {
  getApiBase,
  getHostCloudflare,
  getStoredApiBase,
  humanizeAuthError,
  isNativeShell,
  setHostCloudflare,
  setStoredApiBase,
  validateApiBaseUrl,
  type CirrusHostCf,
} from '../lib/api-base'
import { setConnectionMode } from '../lib/connection-mode'
import { getHostLanBase, probeHostLan, setHostLanBase } from '../lib/lan-route'

/** Strip iOS autofill / paste junk */
function cleanUsername(raw: string): string {
  return raw
    .trim()
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .replace(/\s+/g, '')
}

export function Login() {
  const allowRegister = useAuthStore((s) => s.allowRegister)
  const bootstrapMode = useAuthStore((s) => s.bootstrapMode)
  const login = useAuthStore((s) => s.login)
  const register = useAuthStore((s) => s.register)
  const bootstrapAuth = useAuthStore((s) => s.bootstrap)
  const logout = useAuthStore((s) => s.logout)

  const native = useMemo(() => isNativeShell(), [])
  const savedCf = useMemo(() => getHostCloudflare(), [])

  const [path, setPath] = useState<'choose' | 'cirrus'>('choose')
  const [mode, setMode] = useState<'login' | 'register'>('login')
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [password2, setPassword2] = useState('')
  const [cirrusUrl, setCirrusUrl] = useState(
    () => getStoredApiBase() || getApiBase() || '',
  )
  const [cirrusLanUrl, setCirrusLanUrl] = useState(() => getHostLanBase())
  const [behindCf, setBehindCf] = useState(
    () => savedCf.mode === 'service-token' || savedCf.mode === 'jwt',
  )
  const [cfClientId, setCfClientId] = useState(() => savedCf.clientId || '')
  const [cfClientSecret, setCfClientSecret] = useState(
    () => savedCf.clientSecret || '',
  )
  const [error, setError] = useState<string | null>(null)
  const [info, setInfo] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  const showServerField = native || Boolean(getStoredApiBase()) || true

  const chooseDirect = () => {
    logout()
    setConnectionMode('direct')
    void bootstrapAuth()
  }

  const chooseCirrus = () => {
    setConnectionMode('cirrus')
    setPath('cirrus')
    void bootstrapAuth()
  }

  const persistHostConfig = () => {
    if (native || cirrusUrl.trim() || showServerField) {
      if (!cirrusUrl.trim() && native) {
        throw new Error(
          'Enter your Cirrus server URL (public hostname), e.g. https://cirrus.example.com',
        )
      }
      if (cirrusUrl.trim()) {
        const base = validateApiBaseUrl(cirrusUrl)
        setStoredApiBase(base)
      }
    }
    const lan = cirrusLanUrl.trim()
    setHostLanBase(
      lan ? validateApiBaseUrl(/^https?:\/\//i.test(lan) ? lan : `http://${lan}`) : '',
    )

    const cf: CirrusHostCf = behindCf
      ? {
          mode: 'service-token',
          clientId: cfClientId.trim(),
          clientSecret: cfClientSecret.trim(),
          jwt: '',
          customHeaders: {},
        }
      : {
          mode: 'none',
          clientId: '',
          clientSecret: '',
          jwt: '',
          customHeaders: {},
        }

    if (behindCf && (!cf.clientId || !cf.clientSecret)) {
      throw new Error(
        'Cloudflare Service Token requires both Client ID and Client Secret ' +
          '(Zero Trust → Access → Service Auth).',
      )
    }
    setHostCloudflare(cf)
  }

  const testConnection = async () => {
    setError(null)
    setInfo(null)
    setBusy(true)
    try {
      persistHostConfig()
      const result = await testCirrusConnection(cirrusUrl)
      const lan = cirrusLanUrl.trim()
        ? (await probeHostLan()) === 'lan'
          ? ' LAN reachable.'
          : ' LAN not reachable from here.'
        : ''
      setInfo(
        `Connected to ${result.name || 'Cirrus'} — Zero Trust ${behindCf ? 'OK' : 'not used'}.${lan}`,
      )
      void bootstrapAuth()
    } catch (err) {
      setError(humanizeAuthError(err))
    } finally {
      setBusy(false)
    }
  }

  const submit = async (e: React.FormEvent) => {
    e.preventDefault()
    e.stopPropagation()
    setError(null)
    setInfo(null)
    setBusy(true)
    try {
      setConnectionMode('cirrus')
      persistHostConfig()
      void probeHostLan()

      const u = cleanUsername(username)
      if (u.length < 2) {
        throw new Error('Username must be at least 2 characters')
      }
      for (let i = 0; i < u.length; i++) {
        const c = u[i]
        const ok =
          (c >= 'a' && c <= 'z') ||
          (c >= 'A' && c <= 'Z') ||
          (c >= '0' && c <= '9') ||
          c === '.' ||
          c === '_' ||
          c === '-'
        if (!ok) {
          throw new Error(
            `Username has an invalid character “${c}”. Use only letters, numbers, . _ - (no spaces or @).`,
          )
        }
      }

      if (mode === 'register') {
        if (password.length < 8) {
          throw new Error('Password must be at least 8 characters')
        }
        if (password !== password2) {
          throw new Error('Passwords do not match')
        }
        await register(u, password)
      } else {
        if (!password) {
          throw new Error('Enter your password')
        }
        await login(u, password)
      }
      void bootstrapAuth()
    } catch (err) {
      setError(humanizeAuthError(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="setup-page auth-page">
      <div className="setup-hero">
        <div className="setup-logo">
          <IconCirrusMark size={40} />
        </div>
        <h1>Cirrus</h1>
        <p className="setup-tagline">
          {path === 'choose'
            ? 'Play your Navidrome library directly, or use a Cirrus host for accounts and Zero Trust.'
            : 'Cirrus holds your Navidrome credentials and Cloudflare tokens so the app can play music that lives behind Zero Trust.'}
        </p>
      </div>

      <div className="setup-card">
        {path === 'choose' ? (
          <section className="form-section">
            <h3>How do you want to connect?</h3>
            <div className="setup-mode-grid">
              <button
                type="button"
                className="setup-mode-card"
                onClick={chooseDirect}
              >
                <IconDisc size={28} />
                <strong>Navidrome directly</strong>
                <span>
                  Enter your music server URL — no Cirrus host required. Settings
                  stay on this device.
                </span>
              </button>
              <button
                type="button"
                className="setup-mode-card"
                onClick={chooseCirrus}
              >
                <IconCirrusMark size={28} />
                <strong>Cirrus account</strong>
                <span>
                  Multi-device sync, optional Cirrus library, Cloudflare Zero Trust
                  proxy
                </span>
              </button>
            </div>
          </section>
        ) : (
          <>
        <button
          type="button"
          className="btn btn-ghost btn-sm"
          style={{ marginBottom: '0.75rem' }}
          onClick={() => setPath('choose')}
        >
          ← Back
        </button>
        <div className="auth-tabs">
          <button
            type="button"
            className={mode === 'login' ? 'auth-tab on' : 'auth-tab'}
            onClick={() => {
              setMode('login')
              setError(null)
            }}
          >
            Sign in
          </button>
          {allowRegister && (
            <button
              type="button"
              className={mode === 'register' ? 'auth-tab on' : 'auth-tab'}
              onClick={() => {
                setMode('register')
                setError(null)
              }}
            >
              {bootstrapMode ? 'Create admin' : 'Create account'}
            </button>
          )}
        </div>

        {bootstrapMode && allowRegister && (
          <div className="alert alert-success" style={{ marginBottom: '0.85rem' }}>
            First setup: create the <strong>admin</strong> account. After that,
            only admins can invite new users (You → Admin).
          </div>
        )}

        {!allowRegister && !bootstrapMode && (
          <p className="field-hint" style={{ marginBottom: '0.85rem' }}>
            Registration is closed. Ask an admin to create an account for you.
          </p>
        )}

        <form onSubmit={submit} noValidate action="#">
          <label className="field">
            <span>Cirrus server URL</span>
            <input
              type="text"
              value={cirrusUrl}
              onChange={(e) => setCirrusUrl(e.target.value)}
              placeholder="https://cirrus.example.com"
              inputMode="url"
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              autoComplete="off"
            />
            <span className="field-hint">
              Public URL of <strong>this</strong> Cirrus instance (not Navidrome).
              On iOS, localhost will not work.
            </span>
          </label>

          <label className="field">
            <span>Local network URL (optional)</span>
            <input
              type="text"
              value={cirrusLanUrl}
              onChange={(e) => setCirrusLanUrl(e.target.value)}
              placeholder="http://192.168.1.10:9180"
              inputMode="url"
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              autoComplete="off"
            />
            <span className="field-hint">
              Used when your phone is on the home network; falls back to the URL
              above everywhere else.
            </span>
          </label>

          <div className="cf-host-box">
            <label className="prefs-toggle cf-host-toggle">
              <div className="prefs-label">
                <strong>
                  <IconShield size={14} style={{ verticalAlign: '-2px' }} /> Cirrus
                  is behind Cloudflare Access
                </strong>
                <span>
                  Turn this on if opening your Cirrus URL in a browser shows a
                  Cloudflare login. Paste a <em>Service Token</em> (same idea as
                  for Navidrome).
                </span>
              </div>
              <input
                type="checkbox"
                checked={behindCf}
                onChange={(e) => setBehindCf(e.target.checked)}
              />
            </label>

            {behindCf && (
              <>
                <label className="field">
                  <span>CF Access Client ID</span>
                  <input
                    type="text"
                    value={cfClientId}
                    onChange={(e) => setCfClientId(e.target.value)}
                    autoCapitalize="none"
                    autoCorrect="off"
                    spellCheck={false}
                    autoComplete="off"
                    placeholder="xxxxxxxx.access"
                  />
                </label>
                <label className="field">
                  <span>CF Access Client Secret</span>
                  <input
                    type="password"
                    value={cfClientSecret}
                    onChange={(e) => setCfClientSecret(e.target.value)}
                    autoComplete="off"
                  />
                </label>
                <p className="field-hint">
                  Zero Trust → Access → Service Auth → Create Service Token. Add
                  a policy on the <strong>Cirrus</strong> Access application:
                  Action = Service Auth, include this token. Recommended long-term:
                  only put <em>Navidrome</em> behind Access; leave Cirrus public
                  and protected by Cirrus accounts.
                </p>
              </>
            )}
          </div>

          <div className="setup-actions" style={{ marginBottom: '0.75rem' }}>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              disabled={busy || !cirrusUrl.trim()}
              onClick={() => void testConnection()}
            >
              Test connection
            </button>
          </div>

          <label className="field">
            <span>Username</span>
            <input
              type="text"
              value={username}
              onChange={(e) => setUsername(e.target.value)}
              autoComplete="username"
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
            />
            <span className="field-hint">
              Letters, numbers, . _ - only — not an email address
            </span>
          </label>
          <label className="field">
            <span>Password</span>
            <input
              type="password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              autoComplete={mode === 'login' ? 'current-password' : 'new-password'}
            />
          </label>
          {mode === 'register' && (
            <label className="field">
              <span>Confirm password</span>
              <input
                type="password"
                value={password2}
                onChange={(e) => setPassword2(e.target.value)}
                autoComplete="new-password"
              />
            </label>
          )}

          {error && <div className="alert alert-error">{error}</div>}
          {info && <div className="alert alert-success">{info}</div>}

          <div className="setup-actions">
            <button type="submit" className="btn btn-primary" disabled={busy}>
              {busy
                ? 'Please wait…'
                : mode === 'login'
                  ? 'Sign in'
                  : bootstrapMode
                    ? 'Create admin account'
                    : 'Create account'}
            </button>
          </div>
        </form>

        <p className="hint auth-hint">
          <strong>How Cirrus + Zero Trust works:</strong> Protect{' '}
          <em>Navidrome</em> with Cloudflare Access — not Cirrus if you can avoid
          it. After sign-in, add Navidrome + its Service Token in Settings; Cirrus
          talks to Navidrome for you. If Cirrus itself is behind Access (checkbox
          above), the iOS app uses native HTTP + a Service Token so login works.
          Audio still works best when Cirrus is reachable without a browser login.
        </p>
          </>
        )}
      </div>
    </div>
  )
}
