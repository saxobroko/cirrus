import { useEffect, useRef, useState } from 'react'
import {
  getLocalSummary,
  importListenBrainzExport,
  syncLocalListens,
  type ImportProgress,
  type LocalListenSummary,
} from '../api/listens'
import { clearListenBrainzCache } from '../api/listenbrainz'
import { isNativeShell } from '../lib/api-base'
import { usePrefsStore } from '../stores/prefs'
import { useToastStore } from '../stores/toast'

function ago(ms: number): string {
  const s = Math.max(0, (Date.now() - ms) / 1000)
  if (s < 60) return 'just now'
  if (s < 3600) return `${Math.floor(s / 60)}m ago`
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`
  return `${Math.floor(s / 86400)}d ago`
}

/** Settings row: Cirrus listen history, ListenBrainz export import and sync */
export function ListenHistorySettings() {
  const lbUser = usePrefsStore((s) => s.listenbrainzUser)
  const toast = useToastStore((s) => s.show)
  /** `null` = server has no listen store (older Cirrus) */
  const [summary, setSummary] = useState<LocalListenSummary | null | undefined>(undefined)
  const [progress, setProgress] = useState<ImportProgress | null>(null)
  const [busy, setBusy] = useState<'import' | 'sync' | null>(null)
  const fileRef = useRef<HTMLInputElement>(null)
  const folderRef = useRef<HTMLInputElement>(null)

  const refresh = () =>
    getLocalSummary().then(
      (s) => setSummary(s),
      () => setSummary(null),
    )

  useEffect(() => {
    void refresh()
  }, [])

  useEffect(() => {
    folderRef.current?.setAttribute('webkitdirectory', '')
  }, [summary])

  const runImport = async (list: FileList | null) => {
    const files = Array.from(list ?? [])
    if (!files.length) return
    setBusy('import')
    setProgress(null)
    try {
      const r = await importListenBrainzExport(files, setProgress)
      clearListenBrainzCache()
      toast(
        `Imported ${r.inserted.toLocaleString()} listens` +
          (r.skipped ? ` (${r.skipped.toLocaleString()} already there)` : ''),
      )
    } catch (err) {
      toast(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(null)
      setProgress(null)
      if (fileRef.current) fileRef.current.value = ''
      if (folderRef.current) folderRef.current.value = ''
      void refresh()
    }
  }

  const runSync = async () => {
    setBusy('sync')
    try {
      const { added } = await syncLocalListens(lbUser)
      toast(added ? `Pulled ${added.toLocaleString()} new listens` : 'Already up to date')
    } catch (err) {
      toast(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(null)
      void refresh()
    }
  }

  if (summary === null) return null

  let detail = 'Import a ListenBrainz export or Spotify Extended Streaming History (.zip) to bring your history over'
  if (progress) {
    detail = `Importing… ${progress.filesDone}/${progress.files} files · ${progress.inserted.toLocaleString()} listens`
  } else if (busy === 'import') {
    detail = 'Reading export…'
  } else if (summary && summary.count > 0) {
    detail = `${summary.count.toLocaleString()} listens stored on Cirrus`
    if (lbUser && summary.lastSyncAt) detail += ` · synced ${ago(summary.lastSyncAt)}`
    if (summary.lastSyncError) detail += ` · last sync failed: ${summary.lastSyncError}`
  }

  return (
    <div className="prefs-row">
      <div className="prefs-label">
        <strong>Listen history</strong>
        <span>{detail}</span>
      </div>
      <div className="lb-prefs-field">
        <input
          ref={fileRef}
          type="file"
          accept=".zip,.jsonl,.json,application/zip,application/json"
          multiple
          hidden
          onChange={(e) => void runImport(e.target.files)}
        />
        <input
          ref={folderRef}
          type="file"
          multiple
          hidden
          onChange={(e) => void runImport(e.target.files)}
        />
        <button
          type="button"
          className="btn btn-secondary btn-sm"
          disabled={busy !== null || summary === undefined}
          onClick={() => fileRef.current?.click()}
        >
          Import
        </button>
        {!isNativeShell() && (
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            disabled={busy !== null || summary === undefined}
            onClick={() => folderRef.current?.click()}
          >
            Folder
          </button>
        )}
        {lbUser && (
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            disabled={busy !== null || summary === undefined}
            onClick={() => void runSync()}
          >
            {busy === 'sync' ? 'Syncing…' : 'Sync'}
          </button>
        )}
      </div>
    </div>
  )
}
