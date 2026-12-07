/**
 * UPnP / DLNA media renderer discovery + control (AV receivers, streamers).
 *
 * Discovery races SSDP M-SEARCH (multicast + unicast to `CIRRUS_RENDERERS`)
 * against direct description fetches for those hosts — so a known receiver
 * (e.g. Yamaha behind Docker NAT) shows up in tens of ms instead of waiting
 * out the full SSDP window. Entries may also be full description URLs.
 */

import dgram from 'node:dgram'

export type RendererInfo = {
  /** UDN without the `uuid:` prefix, lowercased */
  id: string
  name: string
  model: string
  manufacturer: string
  host: string
  location: string
  avTransportUrl: string
  renderingControlUrl: string | null
  lastSeen: number
}

const SSDP_ADDR = '239.255.255.250'
const SSDP_PORT = 1900
const SEARCH_TARGET = 'urn:schemas-upnp-org:device:MediaRenderer:1'
const SEARCH_WINDOW_MS = 2500
const STALE_MS = 60_000
const FORGET_MS = 15 * 60_000

const renderers = new Map<string, RendererInfo>()
let lastDiscovery = 0
let inflight: Promise<void> | null = null

function configuredTargets(): { hosts: string[]; locations: string[] } {
  const entries = (process.env.CIRRUS_RENDERERS || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
  return {
    hosts: entries.filter((e) => !/^https?:\/\//i.test(e)),
    locations: entries.filter((e) => /^https?:\/\//i.test(e)),
  }
}

export function escapeXml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
}

export function decodeXml(s: string): string {
  return s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/&amp;/g, '&')
}

function tag(xml: string, name: string): string | null {
  const m = new RegExp(
    `<(?:\\w+:)?${name}(?:\\s[^>]*)?>([\\s\\S]*?)</(?:\\w+:)?${name}>`,
    'i',
  ).exec(xml)
  return m ? decodeXml(m[1].trim()) : null
}

function ssdpSearch(): Promise<Set<string>> {
  const { hosts, locations: fixed } = configuredTargets()
  const locations = new Set<string>(fixed)
  return new Promise((resolve) => {
    let finished = false
    let sock: dgram.Socket
    const finish = () => {
      if (finished) return
      finished = true
      try {
        sock.close()
      } catch {
        /* already closed */
      }
      resolve(locations)
    }
    try {
      sock = dgram.createSocket({ type: 'udp4', reuseAddr: true })
    } catch {
      resolve(locations)
      return
    }
    sock.on('error', finish)
    sock.on('message', (msg) => {
      const m = /^location:\s*(\S+)/im.exec(msg.toString())
      if (m) locations.add(m[1])
    })
    const send = (host: string) => {
      const packet = Buffer.from(
        [
          'M-SEARCH * HTTP/1.1',
          `HOST: ${host}:${SSDP_PORT}`,
          'MAN: "ssdp:discover"',
          'MX: 2',
          `ST: ${SEARCH_TARGET}`,
          '',
          '',
        ].join('\r\n'),
      )
      sock.send(packet, SSDP_PORT, host, () => {
        /* send errors (no multicast route) are expected in bridged Docker */
      })
    }
    sock.bind(0, () => {
      const burst = () => {
        if (finished) return
        send(SSDP_ADDR)
        for (const h of hosts) send(h)
      }
      burst()
      // UDP is lossy — one retry inside the window
      setTimeout(burst, 500)
    })
    setTimeout(finish, SEARCH_WINDOW_MS)
  })
}

async function describe(location: string): Promise<RendererInfo | null> {
  const res = await fetch(location, { signal: AbortSignal.timeout(3000) })
  if (!res.ok) return null
  const xml = await res.text()
  if (!/:device:MediaRenderer:/i.test(xml)) return null

  const base = tag(xml, 'URLBase') || location
  let avTransportUrl: string | null = null
  let renderingControlUrl: string | null = null
  for (const service of xml.match(/<service>[\s\S]*?<\/service>/gi) ?? []) {
    const type = tag(service, 'serviceType') || ''
    const control = tag(service, 'controlURL')
    if (!control) continue
    const url = new URL(control, base).toString()
    if (type.includes(':AVTransport:')) avTransportUrl = url
    else if (type.includes(':RenderingControl:')) renderingControlUrl = url
  }
  if (!avTransportUrl) return null

  const udn = (tag(xml, 'UDN') || location).replace(/^uuid:/i, '').toLowerCase()
  return {
    id: udn.replace(/[^a-z0-9-]/g, ''),
    name: tag(xml, 'friendlyName') || 'Media renderer',
    model: tag(xml, 'modelName') || '',
    manufacturer: tag(xml, 'manufacturer') || '',
    host: new URL(location).hostname,
    location,
    avTransportUrl,
    renderingControlUrl,
    lastSeen: Date.now(),
  }
}

/**
 * Well-known description URLs, tried for configured hosts that stay silent —
 * SSDP replies often come from another port and get dropped by Docker NAT.
 */
const FALLBACK_DESCRIPTIONS = [':49154/MediaRenderer/desc.xml']

function configuredLocations(): string[] {
  const { hosts, locations } = configuredTargets()
  const out = [...locations]
  for (const host of hosts) {
    for (const path of FALLBACK_DESCRIPTIONS) out.push(`http://${host}${path}`)
  }
  return out
}

function hasConfiguredTargets(): boolean {
  const { hosts, locations } = configuredTargets()
  return hosts.length > 0 || locations.length > 0
}

/** Hit CIRRUS_RENDERERS description URLs now — no SSDP wait (often ~tens of ms). */
async function describeConfigured(): Promise<number> {
  const locs = configuredLocations()
  if (!locs.length) return 0
  const found = await Promise.all(locs.map((loc) => describe(loc).catch(() => null)))
  let n = 0
  for (const r of found) {
    if (!r) continue
    renderers.set(r.id, r)
    n++
  }
  return n
}

function rememberFound(found: (RendererInfo | null)[]) {
  for (const r of found) {
    if (r) renderers.set(r.id, r)
  }
}

function sweepForgotten() {
  const cutoff = Date.now() - FORGET_MS
  for (const [id, r] of renderers) {
    if (r.lastSeen < cutoff) renderers.delete(id)
  }
}

async function discover(): Promise<void> {
  // Race SSDP against known hosts — don't make Yamaha wait on multicast.
  const ssdpPromise = ssdpSearch()
  await describeConfigured()

  const locations = await ssdpPromise
  for (const host of configuredTargets().hosts) {
    const answered = [...locations].some((loc) => {
      try {
        return new URL(loc).hostname === host
      } catch {
        return false
      }
    })
    if (!answered) {
      for (const path of FALLBACK_DESCRIPTIONS) locations.add(`http://${host}${path}`)
    }
  }
  // Skip URLs we already resolved in the quick pass
  const known = new Set(
    [...renderers.values()].map((r) => r.location.toLowerCase()),
  )
  const pending = [...locations].filter((loc) => !known.has(loc.toLowerCase()))
  rememberFound(
    await Promise.all(pending.map((loc) => describe(loc).catch(() => null))),
  )
  sweepForgotten()
  lastDiscovery = Date.now()
}

export async function listRenderers(force = false): Promise<RendererInfo[]> {
  const stale = Date.now() - lastDiscovery > STALE_MS
  if (force || stale || !renderers.size) {
    inflight ??= discover().finally(() => {
      inflight = null
    })
    if (force) {
      // Configured hosts (CIRRUS_RENDERERS) resolve without the SSDP window.
      // Only block on the full 2.5s+ scan when that quick path finds nothing.
      if (hasConfiguredTargets()) {
        await describeConfigured()
        if (!renderers.size) await inflight
      } else {
        await inflight
      }
    }
  }
  return [...renderers.values()].sort((a, b) => a.name.localeCompare(b.name))
}

export async function getRenderer(id: string): Promise<RendererInfo | null> {
  if (!renderers.has(id)) await listRenderers(true)
  return renderers.get(id) ?? null
}

export type UpnpService = 'AVTransport' | 'RenderingControl'

/** Call a UPnP action; returns the response's out-arguments. */
export async function soap(
  controlUrl: string,
  service: UpnpService,
  action: string,
  args: Record<string, string | number> = {},
  timeoutMs = 4000,
): Promise<Record<string, string>> {
  const urn = `urn:schemas-upnp-org:service:${service}:1`
  const argXml = Object.entries({ InstanceID: 0, ...args })
    .map(([k, v]) => `<${k}>${escapeXml(String(v))}</${k}>`)
    .join('')
  const body =
    '<?xml version="1.0" encoding="utf-8"?>' +
    '<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/">' +
    `<s:Body><u:${action} xmlns:u="${urn}">${argXml}</u:${action}></s:Body></s:Envelope>`
  const res = await fetch(controlUrl, {
    method: 'POST',
    headers: {
      'Content-Type': 'text/xml; charset="utf-8"',
      SOAPACTION: `"${urn}#${action}"`,
    },
    body,
    signal: AbortSignal.timeout(timeoutMs),
  })
  const text = await res.text()
  if (!res.ok) {
    const code = tag(text, 'errorCode')
    const desc = tag(text, 'errorDescription')
    throw new Error(
      `${action} failed (HTTP ${res.status}${code ? `, UPnP ${code}` : ''}${desc ? `: ${desc}` : ''})`,
    )
  }
  const inner =
    new RegExp(
      `<(?:\\w+:)?${action}Response[^>]*>([\\s\\S]*?)</(?:\\w+:)?${action}Response>`,
    ).exec(text)?.[1] ?? ''
  const out: Record<string, string> = {}
  for (const m of inner.matchAll(/<(\w+)(?:\s[^>]*)?>([\s\S]*?)<\/\1>/g)) {
    out[m[1]] = decodeXml(m[2])
  }
  return out
}

/** `H:MM:SS(.fff)` → seconds */
export function parseUpnpTime(v: string | undefined): number {
  if (!v || v === 'NOT_IMPLEMENTED') return 0
  const parts = v.split(':').map(Number)
  if (parts.some((n) => !Number.isFinite(n))) return 0
  return parts.reduce((acc, n) => acc * 60 + n, 0)
}

export function formatUpnpTime(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds))
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  const sec = s % 60
  return `${h}:${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}`
}

export function startRendererDiscovery() {
  void listRenderers(true).then((list) => {
    if (list.length) {
      console.log(
        `[cirrus] Renderers: ${list.map((r) => `${r.name} (${r.model || r.host})`).join(', ')}`,
      )
    }
  })
}
