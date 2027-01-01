import { useEffect, useMemo, useRef, useState } from 'react'
import type { Album, Artist, Playlist, Song } from '../api/types'
import {
  requestAcquire,
  searchAcquire,
  type AcquireResult,
} from '../api/acquire'
import { useConfigStore } from '../stores/config'
import { useLibraryStore } from '../stores/library'
import { usePlayerStore } from '../stores/player'
import { useSearchHistoryStore } from '../stores/searchHistory'
import { useHistoryStore } from '../stores/history'
import { useToastStore } from '../stores/toast'
import { highlightMatch } from '../lib/highlight'
import {
  orderedSearchSections,
  SEARCH_ALL_PREVIEW,
  type SearchSection,
} from '../lib/search-expand'
import { useLongPress } from '../lib/use-long-press'
import { openActionSheet, type ActionSheetTarget } from '../stores/actionSheet'
import {
  playSongs,
  playNext,
  playAlbum,
  queueAlbum,
  goToAlbum,
  goToPlaylist,
} from '../lib/media-actions'
import { CoverArt } from './CoverArt'
import { ExplicitBadge } from './ExplicitBadge'
import { isExplicit } from '../lib/explicit'
import { SongTable } from './SongTable'
import { AlbumGrid } from './AlbumGrid'
import { SongRail } from './HorizontalRail'
import { EmptyState } from './EmptyState'
import { LoadingState } from './LoadingState'
import { MediaActionBar } from './MediaActionBar'
import { useConnectionStore } from '../lib/connection-mode'
import { offlineSupported } from '../lib/offline-media'
import {
  IconDisc,
  IconDownload,
  IconHeart,
  IconPlay,
  IconPlus,
  IconSearch,
  IconUsers,
  IconList,
  IconX,
  IconGrid,
} from './Icons'

const MISSING_CAP = 8
const MISSING_MIN_CHARS = 3
const MISSING_DEBOUNCE_MS = 600

type MissingLabels = { title: string; sub: string; artist: string; album: string }

/** catalogue sub: `has "Track" · Artist · Single · 2024` → song-like title/sub */
function missingHitLabels(item: AcquireResult): MissingLabels {
  const m = /^has "([^"]+)"\s*·\s*(.+)$/.exec(item.sub || '')
  if (m) {
    const track = m[1]!
    const rest = m[2]!
    const artist = rest.split(' · ')[0] || rest
    const album = item.title
    const sub =
      album && album.toLowerCase() !== track.toLowerCase()
        ? `${artist} · ${album}`
        : rest
    return { title: track, sub, artist, album }
  }
  return {
    title: item.title,
    sub: item.sub || '',
    artist: '',
    album: item.title,
  }
}

function itunesArtSize(url: string, px: number): string {
  return url
    .replace(/\/\d+x\d+bb(\.[a-z]+)$/i, `/${px}x${px}bb$1`)
    .replace(/\d+x\d+([a-z-]*)\.(jpg|png|webp)/i, `${px}x${px}$1.$2`)
}

type MissingCoverUrls = { tiny: string; full: string }

const missingCoverCache = new Map<string, MissingCoverUrls>()
const missingCoverInflight = new Map<string, Promise<MissingCoverUrls | null>>()

/** Fast Apple CDN thumbs — 40px starter (~1KB) then 200px upgrade. */
async function resolveMissingCover(
  key: string,
  album: string,
  artist: string,
  track: string,
): Promise<MissingCoverUrls | null> {
  const cached = missingCoverCache.get(key)
  if (cached) return cached
  const pending = missingCoverInflight.get(key)
  if (pending) return pending

  const job = (async (): Promise<MissingCoverUrls | null> => {
    const terms = [
      [artist, album].filter(Boolean).join(' '),
      [artist, track].filter(Boolean).join(' '),
      album,
      track,
    ].filter((t) => t.trim().length > 1)

    const albumL = album.toLowerCase()
    const artistL = artist.toLowerCase()

    for (const term of terms) {
      try {
        const res = await fetch(
          `https://itunes.apple.com/search?${new URLSearchParams({
            term,
            media: 'music',
            entity: 'album',
            limit: '8',
          })}`,
        )
        if (!res.ok) continue
        const data = (await res.json()) as {
          results?: {
            collectionName?: string
            artistName?: string
            artworkUrl100?: string
            artworkUrl60?: string
          }[]
        }
        let bestBase = ''
        let bestScore = -1
        for (const r of data.results ?? []) {
          const base = r.artworkUrl100 || r.artworkUrl60
          if (!base) continue
          let score = 0
          const cn = (r.collectionName || '').toLowerCase()
          const an = (r.artistName || '').toLowerCase()
          if (albumL && (cn === albumL || cn.includes(albumL))) score += cn === albumL ? 4 : 2
          if (artistL && (an === artistL || an.includes(artistL))) score += an === artistL ? 4 : 2
          if (!albumL && !artistL) score = 1
          if (score > bestScore) {
            bestScore = score
            bestBase = base
          }
        }
        if (!bestBase || bestScore < 1) continue
        const urls: MissingCoverUrls = {
          tiny: itunesArtSize(bestBase, 40),
          full: itunesArtSize(bestBase, 200),
        }
        missingCoverCache.set(key, urls)
        return urls
      } catch {
        /* try next term */
      }
    }

    // Slow fallback — still better than a blank tile
    const caa = `https://coverartarchive.org/release-group/${key}/front-250`
    const urls = { tiny: caa, full: caa }
    missingCoverCache.set(key, urls)
    return urls
  })()

  missingCoverInflight.set(key, job)
  try {
    return await job
  } finally {
    missingCoverInflight.delete(key)
  }
}

function MissingHitCover({
  mbid,
  album,
  artist,
  track,
  coverTiny,
  coverFull,
  eager = false,
}: {
  mbid: string
  album: string
  artist: string
  track: string
  coverTiny?: string
  coverFull?: string
  eager?: boolean
}) {
  const seeded =
    coverTiny || coverFull
      ? { tiny: coverTiny || coverFull!, full: coverFull || coverTiny! }
      : missingCoverCache.get(mbid)
  const [tiny, setTiny] = useState<string | null>(seeded?.tiny ?? null)
  const [full, setFull] = useState<string | null>(seeded?.full ?? null)
  const [tinyReady, setTinyReady] = useState(false)
  const [fullReady, setFullReady] = useState(false)

  useEffect(() => {
    if (coverTiny || coverFull) {
      const urls = {
        tiny: coverTiny || coverFull!,
        full: coverFull || coverTiny!,
      }
      missingCoverCache.set(mbid, urls)
      setTiny(urls.tiny)
      setFull(urls.full)
      return
    }
    let cancelled = false
    void resolveMissingCover(mbid, album, artist, track).then((urls) => {
      if (cancelled || !urls) return
      setTiny(urls.tiny)
      setFull(urls.full)
    })
    return () => {
      cancelled = true
    }
  }, [mbid, album, artist, track, coverTiny, coverFull])

  return (
    <div
      className={`search-hit-cover search-missing-cover ${
        tinyReady || fullReady ? 'is-loaded' : ''
      }`}
    >
      {tiny && (
        <img
          ref={(el) => {
            if (el?.complete && el.naturalWidth > 0) setTinyReady(true)
          }}
          className={`search-missing-cover-layer is-thumb ${tinyReady ? 'is-on' : ''}`}
          src={tiny}
          alt=""
          loading={eager ? 'eager' : 'lazy'}
          decoding="async"
          {...{ fetchPriority: eager ? 'high' : 'low' }}
          referrerPolicy="no-referrer"
          onLoad={() => setTinyReady(true)}
        />
      )}
      {full && full !== tiny && (
        <img
          ref={(el) => {
            if (el?.complete && el.naturalWidth > 0) setFullReady(true)
          }}
          className={`search-missing-cover-layer is-full ${fullReady ? 'is-on' : ''}`}
          src={full}
          alt=""
          loading={eager ? 'eager' : 'lazy'}
          decoding="async"
          {...{ fetchPriority: eager ? 'high' : 'low' }}
          referrerPolicy="no-referrer"
          onLoad={() => setFullReady(true)}
        />
      )}
    </div>
  )
}

type FilterId = 'all' | 'songs' | 'albums' | 'artists' | 'playlists'

const FILTERS: { id: FilterId; label: string; key: string }[] = [
  { id: 'all', label: 'All', key: '1' },
  { id: 'songs', label: 'Songs', key: '2' },
  { id: 'albums', label: 'Albums', key: '3' },
  { id: 'artists', label: 'Artists', key: '4' },
  { id: 'playlists', label: 'Playlists', key: '5' },
]

type FlatItem =
  | { kind: 'song'; song: Song; i: number }
  | { kind: 'album'; album: Album }
  | { kind: 'artist'; artist: Artist }
  | { kind: 'playlist'; playlist: Playlist }

export function SearchView({
  query,
  onQueryChange,
}: {
  query: string
  onQueryChange: (q: string) => void
}) {
  const server = useConfigStore((s) => s.server)
  const searchQuery = useLibraryStore((s) => s.searchQuery)
  const searchResults = useLibraryStore((s) => s.searchResults)
  const searchSuggestions = useLibraryStore((s) => s.searchSuggestions)
  const searchCorrectedQuery = useLibraryStore((s) => s.searchCorrectedQuery)
  const searchLoading = useLibraryStore((s) => s.searchLoading)
  const search = useLibraryStore((s) => s.search)
  const navigate = useLibraryStore((s) => s.navigate)
  const loadArtist = useLibraryStore((s) => s.loadArtist)
  const playQueue = usePlayerStore((s) => s.playQueue)
  const recentSearches = useSearchHistoryStore((s) => s.recent)
  const pushSearch = useSearchHistoryStore((s) => s.push)
  const removeSearch = useSearchHistoryStore((s) => s.remove)
  const clearSearches = useSearchHistoryStore((s) => s.clear)
  const historySongs = useHistoryStore((s) => s.recentSongs)
  const press = useLongPress<ActionSheetTarget>(openActionSheet)
  const canRequest = useConnectionStore((s) => s.mode !== 'direct')
  const toast = useToastStore((s) => s.show)

  const [filter, setFilter] = useState<FilterId>('all')
  const [active, setActive] = useState(0)
  const [missingResults, setMissingResults] = useState<AcquireResult[] | null>(
    null,
  )
  const [missingLoading, setMissingLoading] = useState(false)
  const [missingError, setMissingError] = useState<string | null>(null)
  const [missingSent, setMissingSent] = useState<
    Record<string, 'sending' | 'sent' | 'failed'>
  >({})
  const listRef = useRef<HTMLDivElement>(null)
  const debounceRef = useRef(0)
  const missingGenRef = useRef(0)

  // Live typeahead from header-linked query
  useEffect(() => {
    if (!server) return
    const q = query.trim()
    window.clearTimeout(debounceRef.current)
    if (!q) {
      if (searchQuery) void search(server, '')
      return
    }
    if (q === searchQuery) return
    // Typeahead only — do NOT push every keystroke into Recent (that filled
    // the chip row with "Thru ur p" / "Thru ur py" / … prefixes).
    debounceRef.current = window.setTimeout(() => {
      void search(server, q)
    }, 200)
    return () => window.clearTimeout(debounceRef.current)
  }, [query, server, search, searchQuery])

  const sectionOrder = useMemo(
    () => orderedSearchSections(searchQuery, searchResults),
    [searchQuery, searchResults],
  )

  const flat = useMemo(() => {
    const items: FlatItem[] = []
    const show = (f: FilterId) => filter === 'all' || filter === f
    const limit = filter === 'all' ? SEARCH_ALL_PREVIEW : undefined
    const pushSection = (section: SearchSection) => {
      if (section === 'song' && show('songs')) {
        searchResults.song
          .slice(0, limit)
          .forEach((song, i) => items.push({ kind: 'song', song, i }))
      } else if (section === 'album' && show('albums')) {
        searchResults.album
          .slice(0, limit)
          .forEach((album) => items.push({ kind: 'album', album }))
      } else if (section === 'artist' && show('artists')) {
        searchResults.artist
          .slice(0, limit)
          .forEach((artist) => items.push({ kind: 'artist', artist }))
      } else if (section === 'playlist' && show('playlists')) {
        ;(searchResults.playlist ?? [])
          .slice(0, limit)
          .forEach((playlist) => items.push({ kind: 'playlist', playlist }))
      }
    }
    for (const section of sectionOrder) pushSection(section)
    return items
  }, [searchResults, filter, sectionOrder])

  useEffect(() => {
    setActive(0)
  }, [searchQuery, filter])

  const runPrimary = (item: FlatItem) => {
    if (!server) return
    if (item.kind === 'song') {
      playSongs(searchResults.song, item.i, {
        source: 'search',
        label: searchQuery,
      })
    } else if (item.kind === 'album') {
      void loadAlbumOrOpen(server, item.album)
    } else if (item.kind === 'artist') {
      void loadArtist(server, item.artist.id)
    } else {
      goToPlaylist(server, item.playlist.id)
    }
  }

  const loadAlbumOrOpen = async (
    cfg: NonNullable<typeof server>,
    album: Album,
  ) => {
    try {
      await playAlbum(cfg, album)
    } catch {
      goToAlbum(cfg, album.id)
    }
  }

  // Keyboard: filters 1-5, arrows on results
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null
      const inInput =
        t &&
        (t.tagName === 'INPUT' ||
          t.tagName === 'TEXTAREA' ||
          t.isContentEditable)
      // Number filters work outside inputs
      if (!inInput && e.key >= '1' && e.key <= '5' && !e.metaKey && !e.ctrlKey) {
        const f = FILTERS[Number(e.key) - 1]
        if (f) {
          e.preventDefault()
          setFilter(f.id)
        }
        return
      }
      if (!flat.length) return
      if (e.key === 'ArrowDown') {
        if (inInput && e.metaKey) return
        if (!inInput || document.activeElement === listRef.current) {
          e.preventDefault()
          setActive((a) => Math.min(a + 1, flat.length - 1))
        }
      } else if (e.key === 'ArrowUp' && !inInput) {
        e.preventDefault()
        setActive((a) => Math.max(a - 1, 0))
      } else if (e.key === 'Enter' && !inInput) {
        e.preventDefault()
        const item = flat[active]
        if (!item) return
        if (e.altKey && item.kind === 'song') {
          playNext(item.song)
        } else if ((e.metaKey || e.ctrlKey) && item.kind === 'song') {
          goToAlbum(server, item.song.albumId)
        } else {
          runPrimary(item)
        }
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [flat, active, server, searchResults.song, searchQuery])

  const q = searchQuery
  const hasResults =
    searchResults.song.length +
      searchResults.album.length +
      searchResults.artist.length +
      (searchResults.playlist?.length ?? 0) >
    0

  // Catalogue check runs alongside library search, but waits for typing to
  // settle so half-typed prefixes don't queue up ahead of the real query.
  useEffect(() => {
    const term = q.trim()
    const gen = ++missingGenRef.current
    setMissingResults(null)
    setMissingError(null)
    setMissingSent({})
    if (term.length < MISSING_MIN_CHARS || !canRequest) {
      setMissingLoading(false)
      return
    }
    setMissingLoading(true)
    const timer = window.setTimeout(() => {
      void searchAcquire('song', term)
        .then((r) => {
          if (gen !== missingGenRef.current) return
          setMissingResults((r.results ?? []).slice(0, MISSING_CAP))
        })
        .catch((e) => {
          if (gen !== missingGenRef.current) return
          setMissingResults([])
          setMissingError(
            e instanceof Error ? e.message : 'Couldn’t reach MusicBrainz',
          )
        })
        .finally(() => {
          if (gen !== missingGenRef.current) return
          setMissingLoading(false)
        })
    }, MISSING_DEBOUNCE_MS)
    return () => window.clearTimeout(timer)
  }, [q, canRequest])

  // Warm Apple CDN image cache the moment results land (URLs usually already enriched)
  useEffect(() => {
    if (!missingResults?.length) return
    for (const item of missingResults) {
      const tiny = item.coverTiny || item.coverFull
      const full = item.coverFull || item.coverTiny
      if (tiny) {
        missingCoverCache.set(item.id, {
          tiny,
          full: full || tiny,
        })
        const img = new Image()
        img.decoding = 'async'
        img.referrerPolicy = 'no-referrer'
        img.src = tiny
      } else {
        const labels = missingHitLabels(item)
        void resolveMissingCover(item.id, labels.album, labels.artist, labels.title)
      }
    }
  }, [missingResults])

  const requestMissing = async (item: AcquireResult) => {
    setMissingSent((s) => ({ ...s, [item.id]: 'sending' }))
    try {
      await requestAcquire(item)
      setMissingSent((s) => ({ ...s, [item.id]: 'sent' }))
      toast(
        item.kind === 'artist'
          ? `Getting ${item.title}'s discography`
          : `Requested ${item.title}`,
      )
    } catch (e) {
      setMissingSent((s) => ({ ...s, [item.id]: 'failed' }))
      toast(e instanceof Error ? e.message : 'Request failed')
    }
  }

  if (!q) {
    return (
      <section className="content-section search-power">
        {/* Desktop keeps the in-body title; mobile uses main-header "Search". */}
        <h2 className="section-title search-power-title">Search</h2>
        <div className="search-hub">
          <p className="hint section-hint">
            Search songs, albums, artists, and playlists
            <span className="kb-only">
              {' '}
              — type above or press <kbd>⌘K</kbd>. Filters: <kbd>1</kbd>–<kbd>5</kbd>
            </span>
          </p>
          {recentSearches.length > 0 && (
            <div className="recent-searches">
              <div className="section-title-row">
                <h3 className="subhead">Recent</h3>
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  onClick={() => clearSearches()}
                >
                  Clear
                </button>
              </div>
              <div className="chip-row">
                {recentSearches.map((term) => (
                  <span key={term} className="search-chip">
                    <button
                      type="button"
                      className="library-chip on-soft"
                      onClick={() => {
                        onQueryChange(term)
                        pushSearch(term)
                        if (server) void search(server, term)
                      }}
                    >
                      {term}
                    </button>
                    <button
                      type="button"
                      className="search-chip-x"
                      title="Remove"
                      aria-label={`Remove ${term}`}
                      onClick={() => removeSearch(term)}
                    >
                      <IconX size={12} />
                    </button>
                  </span>
                ))}
              </div>
            </div>
          )}
          <div className="search-shortcuts">
            <h3 className="subhead">Browse</h3>
            <div className={`home-tiles ${offlineSupported() ? 'home-tiles--5' : ''}`}>
              <button type="button" className="home-tile" onClick={() => navigate('albums')}>
                <IconDisc size={22} />
                <span>Albums</span>
              </button>
              <button type="button" className="home-tile" onClick={() => navigate('artists')}>
                <IconUsers size={22} />
                <span>Artists</span>
              </button>
              <button type="button" className="home-tile" onClick={() => navigate('playlists')}>
                <IconList size={22} />
                <span>Playlists</span>
              </button>
              <button type="button" className="home-tile" onClick={() => navigate('moods')}>
                <IconGrid size={22} />
                <span>Moods</span>
              </button>
              <button type="button" className="home-tile" onClick={() => navigate('stars')}>
                <IconHeart size={22} filled />
                <span>Liked</span>
              </button>
              {offlineSupported() && (
                <button type="button" className="home-tile" onClick={() => navigate('downloads')}>
                  <IconDownload size={22} />
                  <span>Downloads</span>
                </button>
              )}
            </div>
          </div>
          {historySongs.length > 0 && (
            <SongRail title="Jump back in" songs={historySongs.slice(0, 12)} />
          )}
        </div>
      </section>
    )
  }

  const applySuggestion = (term: string) => {
    onQueryChange(term)
    pushSearch(term)
    if (server) void search(server, term)
  }

  return (
    <section className="content-section search-power">
      <div className="section-title-row">
        <h2 className="section-title">
          Results for “{q}”
        </h2>
      </div>

      {!searchLoading && searchCorrectedQuery && (
        <p className="hint search-did-you-mean" role="status">
          Did you mean{' '}
          <button
            type="button"
            className="search-did-you-mean-link"
            onClick={() => applySuggestion(searchCorrectedQuery)}
          >
            {searchCorrectedQuery}
          </button>
          ? Showing those results.
        </p>
      )}

      {!searchLoading &&
        !searchCorrectedQuery &&
        searchSuggestions.length > 0 &&
        searchSuggestions.some(
          (s) => s.toLowerCase() !== q.trim().toLowerCase(),
        ) && (
          <div className="search-did-you-mean" role="status">
            <span className="search-did-you-mean-label">Did you mean</span>
            <div className="chip-row">
              {searchSuggestions
                .filter((s) => s.toLowerCase() !== q.trim().toLowerCase())
                .map((term) => (
                  <button
                    key={term}
                    type="button"
                    className="library-chip on-soft"
                    onClick={() => applySuggestion(term)}
                  >
                    {term}
                  </button>
                ))}
            </div>
          </div>
        )}

      <div className="search-filters" role="tablist" aria-label="Result type">
        {FILTERS.map((f) => {
          const count =
            f.id === 'all'
              ? searchResults.song.length +
                searchResults.album.length +
                searchResults.artist.length +
                (searchResults.playlist?.length ?? 0)
              : f.id === 'songs'
                ? searchResults.song.length
                : f.id === 'albums'
                  ? searchResults.album.length
                  : f.id === 'artists'
                    ? searchResults.artist.length
                    : searchResults.playlist?.length ?? 0
          return (
            <button
              key={f.id}
              type="button"
              role="tab"
              aria-selected={filter === f.id}
              className={`library-chip ${filter === f.id ? 'on' : ''}`}
              onClick={() => setFilter(f.id)}
            >
              {f.label}
              {!searchLoading && <span className="chip-count">{count}</span>}
            </button>
          )
        })}
      </div>

      {searchLoading && !hasResults && (
        <LoadingState variant="list" label="Searching…" rows={6} />
      )}

      <div
        ref={listRef}
        className={`search-results-kb${searchLoading ? ' is-refreshing' : ''}`}
        tabIndex={-1}
        aria-busy={searchLoading}
      >
        {sectionOrder.map((section) => {
          if (
            section === 'song' &&
            (filter === 'all' || filter === 'songs') &&
            searchResults.song.length > 0
          ) {
            return (
              <div key="song">
                <div className="section-title-row">
                  <h3 className="subhead">
                    Songs · {searchResults.song.length}
                  </h3>
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    onClick={() =>
                      playQueue(searchResults.song, 0, {
                        source: 'search',
                        sourceLabel: q,
                      })
                    }
                  >
                    <IconPlay size={14} /> Play all
                  </button>
                </div>
                {filter === 'songs' ? (
                  <SongTable songs={searchResults.song} showCover />
                ) : (
                  <div className="search-hit-list">
                    {searchResults.song.slice(0, SEARCH_ALL_PREVIEW).map((song, i) => (
                      <div
                        key={song.id}
                        className={`search-hit ${flat[active]?.kind === 'song' && flat[active].kind === 'song' && (flat[active] as { i: number }).i === i && filter === 'all' ? 'is-active' : ''}`}
                      >
                        <button
                          type="button"
                          className="search-hit-main"
                          onClick={() =>
                            playSongs(searchResults.song, i, {
                              source: 'search',
                              label: q,
                            })
                          }
                          {...press({ kind: 'song', song })}
                        >
                          <CoverArt
                            id={song.coverArt || song.albumId}
                            size={80}
                            className="search-hit-cover"
                            alt=""
                          />
                          <div>
                            <div className="search-hit-title">
                              {highlightMatch(song.title, q)}
                              {isExplicit(song) && (
                                <ExplicitBadge className="explicit-badge--sm" />
                              )}
                            </div>
                            <div className="search-hit-sub">
                              {highlightMatch(
                                `${song.artist || ''}${song.album ? ` · ${song.album}` : ''}`,
                                q,
                              )}
                            </div>
                          </div>
                        </button>
                        <MediaActionBar song={song} compact />
                      </div>
                    ))}
                    {searchResults.song.length > SEARCH_ALL_PREVIEW && filter === 'all' && (
                      <button
                        type="button"
                        className="btn btn-ghost btn-sm"
                        onClick={() => setFilter('songs')}
                      >
                        Show all {searchResults.song.length} songs
                      </button>
                    )}
                  </div>
                )}
              </div>
            )
          }

          if (
            section === 'album' &&
            (filter === 'all' || filter === 'albums') &&
            searchResults.album.length > 0
          ) {
            return (
              <div key="album">
                {filter === 'all' ? (
                  <>
                    <h3 className="subhead">Albums · {searchResults.album.length}</h3>
                    <div className="search-hit-list">
                      {searchResults.album.slice(0, SEARCH_ALL_PREVIEW).map((album) => (
                        <div key={album.id} className="search-hit">
                          <button
                            type="button"
                            className="search-hit-main"
                            onClick={() => server && goToAlbum(server, album.id)}
                            {...press({ kind: 'album', album })}
                          >
                            <CoverArt
                              album={album}
                              id={album.coverArt || album.id}
                              size={80}
                              className="search-hit-cover"
                              alt=""
                            />
                            <div>
                              <div className="search-hit-title">
                                {highlightMatch(album.name, q)}
                              </div>
                              <div className="search-hit-sub">
                                {highlightMatch(album.artist || '', q)}
                              </div>
                            </div>
                          </button>
                          <div className="media-action-bar media-action-bar--compact">
                            <button
                              type="button"
                              className="icon-btn"
                              title="Play"
                              aria-label={`Play ${album.name}`}
                              onClick={() =>
                                server && void playAlbum(server, album).catch(() => {})
                              }
                            >
                              <IconPlay size={14} />
                            </button>
                            <button
                              type="button"
                              className="icon-btn"
                              title="Queue album"
                              aria-label={`Queue ${album.name}`}
                              onClick={() =>
                                server &&
                                void queueAlbum(server, album.id).catch(() => {})
                              }
                            >
                              <IconPlus size={14} />
                            </button>
                          </div>
                        </div>
                      ))}
                      {searchResults.album.length > SEARCH_ALL_PREVIEW && (
                        <button
                          type="button"
                          className="btn btn-ghost btn-sm"
                          onClick={() => setFilter('albums')}
                        >
                          Show all {searchResults.album.length} albums
                        </button>
                      )}
                    </div>
                  </>
                ) : (
                  <AlbumGrid
                    albums={searchResults.album}
                    title={`Albums · ${searchResults.album.length}`}
                  />
                )}
              </div>
            )
          }

          if (
            section === 'artist' &&
            (filter === 'all' || filter === 'artists') &&
            searchResults.artist.length > 0
          ) {
            return (
              <div key="artist">
                <h3 className="subhead">
                  Artists · {searchResults.artist.length}
                </h3>
                <div className="search-hit-list">
                  {(filter === 'all'
                    ? searchResults.artist.slice(0, SEARCH_ALL_PREVIEW)
                    : searchResults.artist
                  ).map((a) => (
                    <div key={a.id} className="search-hit">
                      <button
                        type="button"
                        className="search-hit-main"
                        onClick={() => server && void loadArtist(server, a.id)}
                        {...press({ kind: 'artist', artist: a })}
                      >
                        <CoverArt
                          id={a.coverArt || a.id}
                          size={80}
                          className="search-hit-cover artist-avatar"
                          alt=""
                        />
                        <div>
                          <div className="search-hit-title">
                            {highlightMatch(a.name, q)}
                          </div>
                          <div className="search-hit-sub">
                            {a.albumCount != null
                              ? `${a.albumCount} albums`
                              : 'Artist'}
                          </div>
                        </div>
                      </button>
                    </div>
                  ))}
                  {filter === 'all' &&
                    searchResults.artist.length > SEARCH_ALL_PREVIEW && (
                      <button
                        type="button"
                        className="btn btn-ghost btn-sm"
                        onClick={() => setFilter('artists')}
                      >
                        Show all {searchResults.artist.length} artists
                      </button>
                    )}
                </div>
              </div>
            )
          }

          if (
            section === 'playlist' &&
            (filter === 'all' || filter === 'playlists') &&
            (searchResults.playlist?.length ?? 0) > 0
          ) {
            return (
              <div key="playlist">
                <h3 className="subhead">
                  Playlists · {searchResults.playlist!.length}
                </h3>
                <div className="search-hit-list">
                  {(filter === 'all'
                    ? searchResults.playlist!.slice(0, SEARCH_ALL_PREVIEW)
                    : searchResults.playlist!
                  ).map((p) => (
                    <div key={p.id} className="search-hit">
                      <button
                        type="button"
                        className="search-hit-main"
                        onClick={() => goToPlaylist(server, p.id)}
                        {...press({ kind: 'playlist', playlist: p })}
                      >
                        <CoverArt
                          id={p.coverArt || p.id}
                          size={80}
                          className="search-hit-cover"
                          alt=""
                        />
                        <div>
                          <div className="search-hit-title">
                            {highlightMatch(p.name, q)}
                          </div>
                          <div className="search-hit-sub">
                            {p.songCount != null
                              ? `${p.songCount} songs`
                              : 'Playlist'}
                          </div>
                        </div>
                      </button>
                      <button
                        type="button"
                        className="icon-btn"
                        title="Open"
                        aria-label={`Open ${p.name}`}
                        onClick={() => goToPlaylist(server, p.id)}
                      >
                        <IconList size={14} />
                      </button>
                    </div>
                  ))}
                  {filter === 'all' &&
                    (searchResults.playlist?.length ?? 0) > SEARCH_ALL_PREVIEW && (
                      <button
                        type="button"
                        className="btn btn-ghost btn-sm"
                        onClick={() => setFilter('playlists')}
                      >
                        Show all {searchResults.playlist!.length} playlists
                      </button>
                    )}
                </div>
              </div>
            )
          }

          return null
        })}
      </div>

      {!searchLoading && !hasResults && !(missingResults && missingResults.length > 0) && (
        <div className="search-empty-block">
          {searchSuggestions.length > 0 && (
            <div className="search-did-you-mean search-did-you-mean--empty" role="status">
              <span className="search-did-you-mean-label">Did you mean</span>
              <div className="chip-row">
                {searchSuggestions.map((term) => (
                  <button
                    key={term}
                    type="button"
                    className="library-chip on"
                    onClick={() => applySuggestion(term)}
                  >
                    {term}
                  </button>
                ))}
              </div>
            </div>
          )}
          <EmptyState
            title="No results"
            body={
              searchSuggestions.length
                ? `Nothing matched “${q}” exactly. Try a suggestion above, or browse the library.`
                : `Nothing matched “${q}”. Try a different spelling or browse the library.`
            }
            icon={<IconSearch size={28} />}
            primary={
              canRequest && !missingLoading ? (
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  onClick={() => navigate('getMusic', q)}
                >
                  <IconDownload size={14} /> Request “{q}”
                </button>
              ) : undefined
            }
            secondary={
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={() => navigate('albums')}
              >
                Browse albums
              </button>
            }
          />
          {missingLoading && canRequest && (
            <p className="hint search-missing-checking">
              <span className="download-spinner" aria-hidden />
              Checking MusicBrainz…
            </p>
          )}
          {!missingLoading && missingError && canRequest && (
            <p className="hint search-missing-checking" role="status">
              Catalogue search failed: {missingError}
            </p>
          )}
        </div>
      )}

      {!searchLoading && canRequest && missingResults && missingResults.length > 0 && (
        <div className={`search-missing ${hasResults ? 'search-missing--below' : ''}`}>
          <h3 className="subhead">Not in your library</h3>
          <p className="hint search-missing-hint">
            Albums &amp; singles that match this song.
          </p>
          <div className="search-hit-list search-missing-hits">
            {missingResults.map((item, i) => {
              const status = missingSent[item.id]
              const done = status === 'sent'
              const busy = status === 'sending'
              const labels = missingHitLabels(item)
              return (
                <div
                  key={`${item.kind}-${item.id}`}
                  className="search-hit search-hit--missing"
                >
                  <div className="search-hit-main search-hit-main--static">
                    <MissingHitCover
                      mbid={item.id}
                      album={labels.album}
                      artist={labels.artist}
                      track={labels.title}
                      coverTiny={item.coverTiny}
                      coverFull={item.coverFull}
                      eager={i < 4}
                    />
                    <div className="search-missing-copy">
                      <div className="search-hit-title">
                        {highlightMatch(labels.title, q)}
                        {item.inLibrary && (
                          <span className="acq-tag">In Lidarr</span>
                        )}
                      </div>
                      <div className="search-hit-sub">
                        {highlightMatch(labels.sub, q)}
                      </div>
                    </div>
                  </div>
                  <button
                    type="button"
                    className={`btn btn-sm touch-44 acq-get ${
                      done ? 'btn-secondary' : 'btn-primary'
                    }`}
                    disabled={busy || done}
                    onClick={() => void requestMissing(item)}
                  >
                    {busy ? (
                      <span className="download-spinner" aria-hidden />
                    ) : done ? (
                      'Requested'
                    ) : (
                      <>
                        <IconDownload size={14} /> Request
                      </>
                    )}
                  </button>
                </div>
              )
            })}
          </div>
          <div className="search-missing-actions">
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={() => navigate('getMusic', q)}
            >
              <IconDownload size={14} /> Open in Get music
            </button>
            {!hasResults && (
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={() => navigate('albums')}
              >
                Browse albums
              </button>
            )}
          </div>
        </div>
      )}

      {!searchLoading && hasResults && canRequest && !(missingResults && missingResults.length) && (
        <button
          type="button"
          className="btn btn-ghost btn-sm search-request-more"
          onClick={() => navigate('getMusic', q)}
        >
          <IconDownload size={14} /> Not here? Request “{q}”
        </button>
      )}

      {!searchLoading && hasResults && canRequest && missingLoading && (
        <p className="hint search-missing-checking">
          <span className="download-spinner" aria-hidden />
          Checking MusicBrainz…
        </p>
      )}

      <p className="search-kb-hint muted kb-only">
        <kbd>↑</kbd>
        <kbd>↓</kbd> move · <kbd>Enter</kbd> play/open · <kbd>⌥Enter</kbd> play
        next · <kbd>1</kbd>–<kbd>5</kbd> filters
      </p>
    </section>
  )
}
