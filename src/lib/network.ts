/**
 * Whether the music server can be reached right now.
 *
 * Two signals: the device's own connectivity (`navigator.onLine`) and whether
 * the last server request failed at the network level. While either says
 * "offline", API reads come straight from the on-device cache instead of
 * waiting on a connect timeout, and playback sticks to downloaded tracks.
 */

import { create } from 'zustand'

export class NetworkError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'NetworkError'
  }
}

/** Thrown when a request is skipped because we already know we're offline */
export class OfflineError extends NetworkError {
  constructor(message = 'Offline — not available on this device') {
    super(message)
    this.name = 'OfflineError'
  }
}

const NETWORK_MESSAGE =
  /load failed|failed to fetch|network ?(request|error|connection)|internet connection|offline|could not connect|timed out|hostname could not be found|connection was lost|not connected|ENOTFOUND|ECONNREFUSED|ETIMEDOUT|NSURLErrorDomain/i

/** A transport failure (no route / DNS / timeout) rather than an HTTP or API error */
export function isNetworkError(err: unknown): boolean {
  if (err instanceof NetworkError) return true
  // WebKit fetch rejects with a bare TypeError on transport failure
  if (err instanceof TypeError) return true
  const msg = err instanceof Error ? err.message : typeof err === 'string' ? err : ''
  return NETWORK_MESSAGE.test(msg)
}

interface NetworkState {
  deviceOnline: boolean
  serverReachable: boolean
  offline: boolean
  /** On cellular / Personal Hotspot (iOS only; false when unknown) */
  metered: boolean
}

function deviceOnlineNow(): boolean {
  try {
    return typeof navigator === 'undefined' || navigator.onLine !== false
  } catch {
    return true
  }
}

export const useNetworkStore = create<NetworkState>(() => {
  const deviceOnline = deviceOnlineNow()
  return { deviceOnline, serverReachable: true, offline: !deviceOnline, metered: false }
})

export function setMeteredNetwork(metered: boolean) {
  if (useNetworkStore.getState().metered !== metered) useNetworkStore.setState({ metered })
}

function update(patch: Partial<Pick<NetworkState, 'deviceOnline' | 'serverReachable'>>) {
  const cur = useNetworkStore.getState()
  const deviceOnline = patch.deviceOnline ?? cur.deviceOnline
  const serverReachable = patch.serverReachable ?? cur.serverReachable
  const offline = !deviceOnline || !serverReachable
  if (
    deviceOnline === cur.deviceOnline &&
    serverReachable === cur.serverReachable
  ) {
    return
  }
  const wasOffline = cur.offline
  useNetworkStore.setState({ deviceOnline, serverReachable, offline })
  if (wasOffline && !offline) {
    for (const fn of reconnectListeners) {
      try {
        fn()
      } catch {
        /* ignore */
      }
    }
  }
  if (offline) scheduleProbe(PROBE_INTERVAL_MS)
}

export function isOffline(): boolean {
  return useNetworkStore.getState().offline
}

export function markServerUnreachable() {
  update({ serverReachable: false })
}

export function markServerReachable() {
  update({ serverReachable: true })
}

/**
 * A request failed at the network level. One failure can be a blip, so confirm
 * with a probe before flipping the whole app (and playback) to offline.
 */
export function reportNetworkFailure() {
  const st = useNetworkStore.getState()
  if (st.offline || probing) return
  if (!probe) {
    markServerUnreachable()
    return
  }
  probing = true
  void probe()
    .catch(() => false)
    .then((ok) => {
      probing = false
      if (!ok) markServerUnreachable()
    })
}

/* ── Reconnect loop ───────────────────────────────────────────── */

const PROBE_INTERVAL_MS = 20_000
let probe: (() => Promise<boolean>) | null = null
let probeTimer: ReturnType<typeof setTimeout> | null = null
let probing = false
const reconnectListeners = new Set<() => void>()

/** Called once the server answers again after an offline stretch */
export function onReconnect(fn: () => void): () => void {
  reconnectListeners.add(fn)
  return () => reconnectListeners.delete(fn)
}

function scheduleProbe(delay: number) {
  if (!probe) return
  if (probeTimer) clearTimeout(probeTimer)
  probeTimer = setTimeout(() => void runProbe(), delay)
}

async function runProbe() {
  probeTimer = null
  const st = useNetworkStore.getState()
  if (!st.offline || !probe || probing) return
  if (!st.deviceOnline) return // wait for the 'online' event
  if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
    scheduleProbe(PROBE_INTERVAL_MS)
    return
  }
  probing = true
  let ok = false
  try {
    ok = await probe()
  } catch {
    ok = false
  } finally {
    probing = false
  }
  if (ok) markServerReachable()
  else scheduleProbe(PROBE_INTERVAL_MS)
}

let watching = false

/**
 * Track device connectivity and re-probe the server while offline.
 * `check` should resolve true when the music server answers.
 */
export function startNetworkWatch(check: () => Promise<boolean>) {
  probe = check
  if (watching) return
  watching = true
  window.addEventListener('online', () => {
    update({ deviceOnline: true })
    scheduleProbe(500)
  })
  window.addEventListener('offline', () => update({ deviceOnline: false }))
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && isOffline()) scheduleProbe(300)
  })
  if (isOffline()) scheduleProbe(1000)
}
