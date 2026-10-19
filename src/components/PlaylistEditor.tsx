import { useEffect, useMemo, useState } from 'react'
import type { Playlist, Song } from '../api/types'
import { useConfigStore } from '../stores/config'
import { useLibraryStore } from '../stores/library'
import {
  createPlaylist,
  getPlaylists,
  search3,
  updatePlaylist,
} from '../api/subsonic'
import { CoverArt } from './CoverArt'
import { formatDuration } from '../lib/format'
import { IconPlus, IconSearch, IconX, IconCheck, IconMusic } from './Icons'

interface PlaylistEditorProps {
  mode: 'create' | 'add-to'
  /** Pre-selected songs when opening "add to playlist" */
  initialSongs?: Song[]
  /** When editing / adding into an existing playlist */
  targetPlaylist?: Playlist | null
  onClose: () => void
  onSaved: (playlist: Playlist) => void
}

export function PlaylistEditor({
  mode,
  initialSongs = [],
  targetPlaylist = null,
  onClose,
  onSaved,
}: PlaylistEditorProps) {
  const server = useConfigStore((s) => s.server)
  const playlistMeta = useLibraryStore((s) => s.playlistMeta)
  const [name, setName] = useState(targetPlaylist?.name ?? '')
  const [selected, setSelected] = useState<Song[]>(initialSongs)
  const [query, setQuery] = useState('')
  const [results, setResults] = useState<Song[]>([])
  const [searching, setSearching] = useState(false)
  const [existing, setExisting] = useState<Playlist[]>([])
  const [pickedPlaylistId, setPickedPlaylistId] = useState(targetPlaylist?.id ?? '')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    if (!server || mode !== 'add-to') return
    void getPlaylists(server)
      .then(setExisting)
      .catch((e) => setError(String(e)))
  }, [server, mode])

  useEffect(() => {
    if (!server) return
    if (!query.trim()) {
      setResults([])
      return
    }
    const t = window.setTimeout(() => {
      setSearching(true)
      void search3(server, query.trim(), 40)
        .then((r) => setResults(r.song ?? []))
        .catch(() => setResults([]))
        .finally(() => setSearching(false))
    }, 280)
    return () => window.clearTimeout(t)
  }, [query, server])

  const selectedIds = useMemo(() => new Set(selected.map((s) => s.id)), [selected])

  const toggleSong = (song: Song) => {
    setSelected((prev) => {
      if (prev.some((s) => s.id === song.id)) {
        return prev.filter((s) => s.id !== song.id)
      }
      return [...prev, song]
    })
  }

  const removeSelected = (id: string) => {
    setSelected((prev) => prev.filter((s) => s.id !== id))
  }

  const handleSave = async () => {
    if (!server) return
    setSaving(true)
    setError(null)
    try {
      if (mode === 'create') {
        if (!name.trim()) {
          setError('Give the playlist a name')
          setSaving(false)
          return
        }
        const pl = await createPlaylist(
          server,
          name.trim(),
          selected.map((s) => s.id),
        )
        if (!pl) throw new Error('Server did not return the new playlist')
        onSaved(pl)
      } else {
        const id = pickedPlaylistId || targetPlaylist?.id
        if (!id) {
          setError('Choose a playlist')
          setSaving(false)
          return
        }
        if (!selected.length) {
          setError('Pick at least one song')
          setSaving(false)
          return
        }
        await updatePlaylist(server, id, {
          songIdsToAdd: selected.map((s) => s.id),
        })
        const list = await getPlaylists(server)
        const pl = list.find((p) => p.id === id)
        if (pl) onSaved(pl)
        else onClose()
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="modal-root" role="dialog" aria-label="Playlist editor">
      <div className="modal-backdrop" onClick={onClose} />
      <div className="modal-panel playlist-editor">
        <header className="modal-header">
          <h2>{mode === 'create' ? 'New playlist' : 'Add songs to playlist'}</h2>
          <button type="button" className="icon-btn" onClick={onClose}>
            <IconX size={18} />
          </button>
        </header>

        <div className="modal-body">
          {mode === 'create' ? (
            <label className="field">
              <span>Playlist name</span>
              <input
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="Late night drive"
                autoFocus
              />
            </label>
          ) : (
            <label className="field">
              <span>Playlist</span>
              <select
                value={pickedPlaylistId}
                onChange={(e) => setPickedPlaylistId(e.target.value)}
              >
                <option value="">Select…</option>
                {existing
                  .filter((p) => {
                    const meta = playlistMeta[p.id]
                    return !p.readonly && !meta?.smart && !meta?.sync
                  })
                  .map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name} ({p.songCount ?? 0})
                  </option>
                ))}
              </select>
            </label>
          )}

          <div className="pe-columns">
            <div className="pe-search">
              <div className="search-bar pe-search-bar">
                <IconSearch size={16} />
                <input
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder="Search songs to add…"
                />
              </div>
              <p className="hint">
                Search and click individual songs — not whole albums.
              </p>
              {searching && <div className="loading">Searching…</div>}
              <div className="pe-song-list">
                {results.map((song) => {
                  const on = selectedIds.has(song.id)
                  return (
                    <button
                      key={song.id}
                      type="button"
                      className={`pe-song ${on ? 'selected' : ''}`}
                      onClick={() => toggleSong(song)}
                    >
                      <CoverArt
                        id={song.coverArt || song.albumId}
                        size={80}
                        className="pe-cover"
                      />
                      <div className="pe-song-meta">
                        <div className="pe-song-title">{song.title}</div>
                        <div className="pe-song-sub">
                          {song.artist}
                          {song.album ? ` · ${song.album}` : ''}
                        </div>
                      </div>
                      <span className="pe-song-dur">
                        {formatDuration(song.duration)}
                      </span>
                      <span className={`pe-check ${on ? 'on' : ''}`}>
                        {on ? <IconCheck size={14} /> : <IconPlus size={14} />}
                      </span>
                    </button>
                  )
                })}
                {!searching && query && results.length === 0 && (
                  <div className="empty">No songs match “{query}”</div>
                )}
                {!query && (
                  <div className="empty pe-empty-hint">
                    <IconMusic size={28} />
                    <p>Type a song, artist, or album name to find tracks</p>
                  </div>
                )}
              </div>
            </div>

            <div className="pe-selected">
              <h3>
                Selected <span className="muted">({selected.length})</span>
              </h3>
              <div className="pe-song-list">
                {selected.length === 0 && (
                  <div className="empty">No songs selected yet</div>
                )}
                {selected.map((song) => (
                  <div key={song.id} className="pe-song static">
                    <CoverArt
                      id={song.coverArt || song.albumId}
                      size={80}
                      className="pe-cover"
                    />
                    <div className="pe-song-meta">
                      <div className="pe-song-title">{song.title}</div>
                      <div className="pe-song-sub">{song.artist}</div>
                    </div>
                    <button
                      type="button"
                      className="icon-btn"
                      onClick={() => removeSelected(song.id)}
                      title="Remove"
                    >
                      <IconX size={14} />
                    </button>
                  </div>
                ))}
              </div>
            </div>
          </div>

          {error && <div className="alert alert-error">{error}</div>}
        </div>

        <footer className="modal-footer">
          <button type="button" className="btn btn-ghost" onClick={onClose}>
            Cancel
          </button>
          <button
            type="button"
            className="btn btn-primary"
            onClick={handleSave}
            disabled={saving}
          >
            {saving
              ? 'Saving…'
              : mode === 'create'
                ? 'Create playlist'
                : 'Add to playlist'}
          </button>
        </footer>
      </div>
    </div>
  )
}
