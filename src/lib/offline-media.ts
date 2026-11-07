/**
 * Bridge to the native OfflineMedia plugin (ios/App/App/OfflineMediaPlugin.swift):
 * background track downloads and the on-disk cover cache. iOS only — every
 * caller must check `offlineSupported()` first.
 */

import { Capacitor, registerPlugin, type PluginListenerHandle } from '@capacitor/core'

export interface OfflineDirs {
  tracksDir: string
  pinnedCoversDir: string
  coversDir: string
}

export interface DownloadItem {
  id: string
  file: string
  url: string
  headers: Record<string, string>
  /** Hold the transfer until the phone is on a non-expensive network (Wi-Fi) */
  wifiOnly?: boolean
}

export interface NetworkPath {
  online: boolean
  /** Cellular or Personal Hotspot */
  expensive: boolean
  /** Low Data Mode */
  constrained: boolean
}

export interface OfflineUsage {
  tracksBytes: number
  pinnedCoversBytes: number
  coversBytes: number
  freeBytes: number
}

interface OfflineMediaPlugin {
  getInfo(): Promise<OfflineDirs>
  listTracks(): Promise<{ files: { file: string; size: number }[] }>
  download(opts: { items: DownloadItem[] }): Promise<{ queued: number }>
  cancel(opts: { ids: string[] }): Promise<void>
  activeDownloads(): Promise<{ ids: string[] }>
  removeTracks(opts: { files: string[] }): Promise<void>
  removeAllTracks(): Promise<void>
  /** Persist song catalogue next to audio so IDB wipes don't become "Recovered track" */
  saveTracksMeta(opts: { json: string }): Promise<void>
  loadTracksMeta(): Promise<{ json: string | null }>
  /** On-device AAC (M4A) re-encode — iOS has no MP3 encoder */
  transcodeTrack(opts: {
    file: string
    outFile: string
    bitrateKbps: number
  }): Promise<{ file: string; size: number }>
  cacheCover(opts: {
    file: string
    url: string
    headers: Record<string, string>
    pinned?: boolean
  }): Promise<{ path: string }>
  listCovers(): Promise<{ cached: string[]; pinned: string[] }>
  removePinnedCovers(opts: { files: string[] }): Promise<void>
  clearCoverCache(): Promise<void>
  trimCoverCache(opts: { max: number }): Promise<{ removed: string[] }>
  usage(): Promise<OfflineUsage>
  networkStatus(): Promise<NetworkPath>
  addListener(event: 'networkChange', fn: (e: NetworkPath) => void): Promise<PluginListenerHandle>
  addListener(
    event: 'downloadProgress',
    fn: (e: { id: string; written: number; total: number }) => void,
  ): Promise<PluginListenerHandle>
  addListener(
    event: 'downloadComplete',
    fn: (e: { id: string; file: string; size: number }) => void,
  ): Promise<PluginListenerHandle>
  addListener(
    event: 'downloadFailed',
    fn: (e: { id: string; error: string; cancelled: boolean }) => void,
  ): Promise<PluginListenerHandle>
}

export const OfflineMedia = registerPlugin<OfflineMediaPlugin>('OfflineMedia')

export function offlineSupported(): boolean {
  try {
    return Capacitor.getPlatform() === 'ios' && Capacitor.isPluginAvailable('OfflineMedia')
  } catch {
    return false
  }
}

let dirs: OfflineDirs | null = null
let dirsPromise: Promise<OfflineDirs | null> | null = null

/** Native storage folders (their absolute path changes across app updates — never persist it) */
export function loadOfflineDirs(): Promise<OfflineDirs | null> {
  if (!offlineSupported()) return Promise.resolve(null)
  if (!dirsPromise) {
    dirsPromise = OfflineMedia.getInfo()
      .then((d) => {
        dirs = d
        return d
      })
      .catch((err) => {
        console.warn('[cirrus] OfflineMedia unavailable', err)
        dirsPromise = null
        return null
      })
  }
  return dirsPromise
}

export function offlineDirs(): OfflineDirs | null {
  return dirs
}

/** URL the web view can load a file in one of the offline folders from */
export function offlineFileSrc(dir: string, file: string): string {
  return Capacitor.convertFileSrc(`${dir}/${file}`)
}

/** Filesystem-safe, reversible-enough stem for a server id */
export function safeFileStem(id: string): string {
  return id.replace(/[^A-Za-z0-9_-]/g, (c) => `~${c.charCodeAt(0).toString(16)}`)
}

/** Reverse of safeFileStem — also strips `.up` upgrade suffixes from the filename */
export function songIdFromFile(file: string): string | null {
  let stem = file.replace(/\.[^.]+$/, '')
  if (stem.endsWith('.up')) stem = stem.slice(0, -3)
  if (!stem) return null
  try {
    return stem.replace(/~([0-9a-f]+)/gi, (_, hex: string) =>
      String.fromCharCode(parseInt(hex, 16)),
    )
  } catch {
    return null
  }
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 MB'
  const gb = bytes / 1024 ** 3
  if (gb >= 1) return `${gb.toFixed(gb >= 10 ? 0 : 1)} GB`
  const mb = bytes / 1024 ** 2
  return `${mb.toFixed(mb >= 10 ? 0 : 1)} MB`
}
