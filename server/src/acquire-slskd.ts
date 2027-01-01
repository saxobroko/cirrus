import { loadAppSettings } from './app-settings.js'
import { AcquireError, fetchJson } from './acquire-http.js'
import type { SlskdFile } from './acquire-match.js'

export type SlskdDownloadFile = {
  id: string
  filename: string
  size: number
  state: string
  bytesTransferred?: number
  averageSpeed?: number
  requestedAt?: string
  startedAt?: string
  endedAt?: string
}

export type SlskdDownloadUser = {
  username: string
  directories: { directory: string; files: SlskdDownloadFile[] }[]
}

function creds() {
  const s = loadAppSettings()
  if (!s.slskdUrl || !s.slskdApiKey) throw new AcquireError('slskd is not configured', 404)
  return s
}

async function slskd<T>(path: string, init: RequestInit & { timeoutMs?: number } = {}): Promise<T> {
  const s = creds()
  return fetchJson<T>(`${s.slskdUrl}/api/v0/${path.replace(/^\//, '')}`, {
    ...init,
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/json',
      'X-API-Key': s.slskdApiKey,
      ...(init.headers || {}),
    },
  })
}

export async function probeSlskd(url: string, apiKey: string): Promise<void> {
  const base = url.replace(/\/+$/, '')
  await fetchJson(`${base}/api/v0/application`, {
    headers: { Accept: 'application/json', 'X-API-Key': apiKey },
    timeoutMs: 10_000,
  })
}

export async function slskdDownloads(): Promise<SlskdDownloadUser[]> {
  return slskd<SlskdDownloadUser[]>('transfers/downloads', { timeoutMs: 15_000 })
}

export async function slskdSearch(query: string, timeoutMs = 8_000): Promise<
  { username: string; files: SlskdFile[] }[]
> {
  const search = await slskd<{ id: string }>('searches', {
    method: 'POST',
    body: JSON.stringify({
      searchText: query,
      searchTimeout: 5000,
      filterResponses: true,
      maximumPeerQueueLength: 50,
      minimumPeerUploadSpeed: 0,
    }),
    timeoutMs: 15_000,
  })
  await new Promise((r) => setTimeout(r, 5000))
  const start = Date.now()
  while (Date.now() - start < timeoutMs + 60_000) {
    const state = await slskd<{ state?: string }>(`searches/${search.id}`, { timeoutMs: 10_000 })
    if (state.state && state.state !== 'InProgress') break
    await new Promise((r) => setTimeout(r, 1000))
  }
  const responses = await slskd<{ username: string; files: SlskdFile[] }[]>(
    `searches/${search.id}/responses`,
    { timeoutMs: 20_000 },
  )
  try {
    await slskd(`searches/${search.id}`, { method: 'DELETE', timeoutMs: 10_000 })
  } catch {
    /* search cleanup is best-effort */
  }
  return Array.isArray(responses) ? responses : []
}

export async function slskdDirectory(username: string, directory: string): Promise<{ files: SlskdFile[] }> {
  const q = new URLSearchParams({ directory })
  const body = await slskd<{ files?: SlskdFile[] }[] | { files?: SlskdFile[] }>(
    `users/${encodeURIComponent(username)}/directory?${q}`,
    { timeoutMs: 20_000 },
  )
  if (Array.isArray(body)) return { files: body[0]?.files || [] }
  return { files: body.files || [] }
}

export async function slskdEnqueue(
  username: string,
  files: { filename: string; size?: number }[],
): Promise<void> {
  await slskd(`transfers/downloads/${encodeURIComponent(username)}`, {
    method: 'POST',
    body: JSON.stringify(files.map((f) => ({ filename: f.filename, size: f.size || 0 }))),
    timeoutMs: 20_000,
  })
}

export async function slskdUserDownloads(username: string): Promise<SlskdDownloadUser> {
  return slskd<SlskdDownloadUser>(`transfers/downloads/${encodeURIComponent(username)}`, {
    timeoutMs: 15_000,
  })
}

export async function slskdCancel(username: string, id: string): Promise<void> {
  try {
    await slskd(`transfers/downloads/${encodeURIComponent(username)}/${encodeURIComponent(id)}`, {
      method: 'DELETE',
      timeoutMs: 10_000,
    })
  } catch {
    /* ignore */
  }
}
