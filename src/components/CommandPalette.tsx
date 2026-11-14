import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react'
import type { Album, Artist, Song } from '../api/types'
import { search3 } from '../api/subsonic'
import { useConfigStore } from '../stores/config'
import { useLibraryStore, type ViewId } from '../stores/library'
import { usePlayerStore } from '../stores/player'
import { CoverArt } from './CoverArt'
import { formatDuration } from '../lib/format'
import { highlightMatch } from '../lib/highlight'
import {
  matchRank,
  orderedSearchSections,
  sortSearchHitsByMatch,
} from '../lib/search-expand'
import { playNext, addToQueue } from '../lib/media-actions'
import { useSearchHistoryStore } from '../stores/searchHistory'
import {
  IconDisc,
  IconHeart,
  IconHome,
  IconList,
  IconPlay,
  IconRadio,
  IconSearch,
  IconSettings,
  IconShuffle,
  IconUser,
  IconUsers,
} from './Icons'

interface PaletteItem {
  id: string
  kind: 'command' | 'song' | 'album' | 'artist'
  label: string
  sub?: string
  icon?: typeof IconSearch
  song?: Song
  album?: Album
  artist?: Artist
  run: () => void
}

/**
 * ⌘K — instant library search + commands. Desktop-first, keyboard-first.
 */
export function CommandPalette({
  open,
  onClose,
}: {
  open: boolean
  onClose: () => void
}) {
  const server = useConfigStore((s) => s.server)
  const [q, setQ] = useState('')
  const [active, setActive] = useState(0)
  const [results, setResults] = useState<{
    song: Song[]
    album: Album[]
    artist: Artist[]
  }>({ song: [], album: [], artist: [] })
  const [searching, setSearching] = useState(false)
  const inputRef = useRef<HTMLInputElement>(null)
  const listRef = useRef<HTMLDivElement>(null)
  const debounceRef = useRef(0)
  const seqRef = useRef(0)

  useEffect(() => {
    if (open) {
      setQ('')
      setResults({ song: [], album: [], artist: [] })
      setActive(0)
      requestAnimationFrame(() => inputRef.current?.focus())
    }
  }, [open])

  // Debounced live search
  useEffect(() => {
    if (!open || !server) return
    const query = q.trim()
    window.clearTimeout(debounceRef.current)
    if (query.length < 2) {
      setResults({ song: [], album: [], artist: [] })
      setSearching(false)
      return
    }
    setSearching(true)
    const seq = ++seqRef.current
    debounceRef.current = window.setTimeout(() => {
      search3(server, query, 8)
        .then((r) => {
          if (seq !== seqRef.current) return
          setResults({
            song: sortSearchHitsByMatch(
              r.song ?? [],
              (s) => matchRank(s.title, query, s.artist),
              (s) => s.playCount ?? 0,
            ).slice(0, 3),
            album: sortSearchHitsByMatch(
              r.album ?? [],
              (a) => matchRank(a.name, query, a.artist),
              (a) => a.playCount ?? a.songCount ?? 0,
            ).slice(0, 3),
            artist: sortSearchHitsByMatch(
              r.artist ?? [],
              (a) => matchRank(a.name, query),
              (a) => a.albumCount ?? 0,
            ).slice(0, 3),
          })
          setSearching(false)
        })
        .catch(() => {
          if (seq === seqRef.current) setSearching(false)
        })
    }, 180)
    return () => window.clearTimeout(debounceRef.current)
  }, [q, open, server])

  const items = useMemo<PaletteItem[]>(() => {
    const lib = useLibraryStore.getState()
    const player = usePlayerStore.getState()
    const query = q.trim().toLowerCase()

    const nav = (view: ViewId) => () => lib.navigate(view)
    const allCommands: PaletteItem[] = [
      { id: 'c-home', kind: 'command', label: 'Go to Home', icon: IconHome, run: nav('home') },
      { id: 'c-albums', kind: 'command', label: 'Go to Albums', icon: IconDisc, run: nav('albums') },
      { id: 'c-artists', kind: 'command', label: 'Go to Artists', icon: IconUsers, run: nav('artists') },
      { id: 'c-playlists', kind: 'command', label: 'Go to Playlists', icon: IconList, run: nav('playlists') },
      { id: 'c-liked', kind: 'command', label: 'Go to Liked Songs', icon: IconHeart, run: nav('stars') },
      { id: 'c-you', kind: 'command', label: 'Go to You / Settings', icon: IconSettings, run: nav('settings') },
      {
        id: 'c-radio',
        kind: 'command',
        label: 'Start radio (unlimited random)',
        icon: IconRadio,
        run: () => {
          if (server) void player.startAutoplay(server)
        },
      },
      {
        id: 'c-shuffle',
        kind: 'command',
        label: 'Shuffle the whole library',
        icon: IconShuffle,
        run: () => {
          if (!server) return
          void lib.shuffleAll(server).then((songs) => {
            if (songs.length) player.playQueue(songs, 0, { shuffle: true })
          })
        },
      },
    ]
    const commands = allCommands.filter(
      (c) => !query || c.label.toLowerCase().includes(query),
    )

    const songs: PaletteItem[] = results.song.map((s, i) => ({
      id: `s-${s.id}`,
      kind: 'song',
      label: s.title,
      sub: `${s.artist || 'Unknown'}${s.album ? ` · ${s.album}` : ''}`,
      song: s,
      run: () =>
        usePlayerStore.getState().playQueue(results.song, i, {
          source: 'search',
          sourceLabel: q.trim(),
        }),
    }))
    const albums: PaletteItem[] = results.album.map((a) => ({
      id: `a-${a.id}`,
      kind: 'album',
      label: a.name,
      sub: a.artist || 'Album',
      album: a,
      run: () => {
        if (server) void useLibraryStore.getState().loadAlbum(server, a.id)
      },
    }))
    const artists: PaletteItem[] = results.artist.map((a) => ({
      id: `ar-${a.id}`,
      kind: 'artist',
      label: a.name,
      sub: a.albumCount != null ? `${a.albumCount} albums` : 'Artist',
      artist: a,
      run: () => {
        if (server) void useLibraryStore.getState().loadArtist(server, a.id)
      },
    }))

    const openFullSearch: PaletteItem[] =
      query.length >= 2
        ? [
            {
              id: 'c-full-search',
              kind: 'command',
              label: `Search page for “${q.trim()}”`,
              icon: IconSearch,
              run: () => {
                useSearchHistoryStore.getState().push(q.trim())
                void useLibraryStore.getState().search(server!, q.trim())
              },
            },
          ]
        : []

    // Media first once the user is typing a real query — section order
    // follows intent (artist vs album vs song) from the best hit.
    if (query.length < 2) return commands
    const mediaBySection = { song: songs, album: albums, artist: artists } as const
    const media = orderedSearchSections(q, results).flatMap(
      (section) => mediaBySection[section as keyof typeof mediaBySection] ?? [],
    )
    return [...media, ...openFullSearch, ...commands]
  }, [q, results, server])

  useEffect(() => setActive(0), [q, results])

  // Keep the active row in view
  useEffect(() => {
    const el = listRef.current?.querySelector('[data-active="true"]')
    el?.scrollIntoView({ block: 'nearest' })
  }, [active])

  const pick = useCallback(
    (item: PaletteItem) => {
      item.run()
      onClose()
    },
    [onClose],
  )

  const onKeyDown = (e: ReactKeyboardEvent) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      setActive((a) => Math.min(items.length - 1, a + 1))
    } else if (e.key === 'ArrowUp') {
      e.preventDefault()
      setActive((a) => Math.max(0, a - 1))
    } else if (e.key === 'Enter') {
      e.preventDefault()
      const item = items[active]
      if (!item) return
      if (e.altKey && item.song) {
        playNext(item.song)
        onClose()
        return
      }
      if ((e.metaKey || e.ctrlKey) && item.song) {
        addToQueue(item.song)
        onClose()
        return
      }
      if (q.trim().length >= 2) useSearchHistoryStore.getState().push(q.trim())
      pick(item)
    } else if (e.key === 'Escape') {
      e.preventDefault()
      onClose()
    }
  }

  if (!open) return null

  let lastKind: string | null = null
  const sectionName = (k: PaletteItem['kind']) =>
    k === 'song' ? 'Songs' : k === 'album' ? 'Albums' : k === 'artist' ? 'Artists' : 'Commands'

  return (
    <div className="palette-backdrop" role="presentation" onClick={onClose}>
      <div
        className="palette"
        role="dialog"
        aria-modal="true"
        aria-label="Search everything"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="palette-input">
          <IconSearch size={17} />
          <input
            ref={inputRef}
            value={q}
            onChange={(e) => setQ(e.target.value)}
            onKeyDown={onKeyDown}
            placeholder="Search songs, albums, artists — or type a command…"
            aria-label="Search everything"
            spellCheck={false}
          />
          {searching && <span className="palette-spin" aria-hidden />}
          <kbd>esc</kbd>
        </div>
        <div className="palette-list" ref={listRef}>
          {items.length === 0 && (
            <div className="palette-empty">
              {q.trim().length >= 2 && !searching
                ? `Nothing in your library for “${q.trim()}”`
                : 'Type to search your whole library'}
            </div>
          )}
          {items.map((item, i) => {
            const header = item.kind !== lastKind ? sectionName(item.kind) : null
            lastKind = item.kind
            const Icon = item.icon
            return (
              <div key={item.id}>
                {header && <div className="palette-section">{header}</div>}
                <button
                  type="button"
                  data-active={i === active}
                  className={`palette-item ${i === active ? 'active' : ''}`}
                  onMouseEnter={() => setActive(i)}
                  onClick={() => pick(item)}
                >
                  {item.kind === 'command' && Icon ? (
                    <span className="palette-ic">
                      <Icon size={16} />
                    </span>
                  ) : item.kind === 'artist' ? (
                    <CoverArt
                      id={item.artist?.coverArt || item.artist?.id}
                      size={64}
                      className="palette-cover palette-cover--round"
                      alt=""
                    />
                  ) : (
                    <CoverArt
                      id={
                        item.song
                          ? item.song.coverArt || item.song.albumId
                          : item.album?.coverArt || item.album?.id
                      }
                      size={64}
                      className="palette-cover"
                      alt=""
                    />
                  )}
                  <span className="palette-text">
                    <span className="palette-label">
                      {highlightMatch(item.label, q)}
                    </span>
                    {item.sub && (
                      <span className="palette-sub">
                        {highlightMatch(item.sub, q)}
                      </span>
                    )}
                  </span>
                  {item.kind === 'song' && (
                    <span className="palette-meta">
                      <IconPlay size={13} />
                      {item.song?.duration ? formatDuration(item.song.duration) : ''}
                    </span>
                  )}
                  {item.kind === 'artist' && (
                    <span className="palette-meta">
                      <IconUser size={13} />
                    </span>
                  )}
                </button>
              </div>
            )
          })}
        </div>
        <div className="palette-foot">
          <span>
            <kbd>↑</kbd>
            <kbd>↓</kbd> navigate
          </span>
          <span>
            <kbd>↵</kbd> play / open
          </span>
          <span>
            <kbd>⌥↵</kbd> play next
          </span>
          <span>
            <kbd>⌘↵</kbd> queue
          </span>
          <span>
            <kbd>⌘K</kbd> toggle
          </span>
        </div>
      </div>
    </div>
  )
}
