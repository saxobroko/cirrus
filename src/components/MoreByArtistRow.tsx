import { useEffect, useMemo, useState } from 'react'
import type { Album, Artist, ServerConfig } from '../api/types'
import { getArtist, peekArtist } from '../api/subsonic'
import { useConfigStore } from '../stores/config'
import { useLibraryStore } from '../stores/library'
import { isOffline } from '../lib/network'
import { AlbumRail } from './HorizontalRail'

type ArtistWithAlbums = Artist & { album?: Album[] }

type AlbumWithArtists = Album & {
  artists?: { id?: string; name?: string }[]
}

const VARIOUS = /^(various artists?|various|va|compilations?)$/i
const FRESH_MS = 10 * 60 * 1000

const memo = new Map<string, { at: number; albums: Album[] }>()
const inflight = new Map<string, Promise<Album[] | null>>()

function fetchArtistAlbums(server: ServerConfig, id: string): Promise<Album[] | null> {
  const pending = inflight.get(id)
  if (pending) return pending
  const p = (async () => {
    const hit = await peekArtist(server, id).catch(() => undefined)
    if (hit) memo.set(id, { at: 0, albums: hit.value.album ?? [] })
    if (isOffline()) return hit?.value.album ?? null
    try {
      const artist = await getArtist(server, id)
      const albums = artist?.album ?? []
      memo.set(id, { at: Date.now(), albums })
      return albums
    } catch {
      return hit?.value.album ?? null
    }
  })().finally(() => inflight.delete(id))
  inflight.set(id, p)
  return p
}

export function MoreByArtistRow({ album }: { album: Album }) {
  const server = useConfigStore((s) => s.server)
  const loadArtist = useLibraryStore((s) => s.loadArtist)
  const detailArtist = useLibraryStore((s) => s.detailArtist) as ArtistWithAlbums | null

  const primary = useMemo(() => {
    const a = album as AlbumWithArtists
    const first = a.artists?.find((x) => x.id)
    if (a.artistId) return { id: a.artistId, name: a.artist || first?.name || '' }
    if (first?.id) return { id: first.id, name: first.name || a.artist || '' }
    return null
  }, [album])

  const artistId = primary?.id ?? null
  const fromStore =
    artistId && detailArtist?.id === artistId ? detailArtist.album ?? null : null

  const hasStore = Boolean(fromStore)
  const [loaded, setLoaded] = useState<{ id: string; albums: Album[] } | null>(null)

  useEffect(() => {
    if (!server || !artistId || hasStore) return
    const cached = memo.get(artistId)
    if (cached && (Date.now() - cached.at < FRESH_MS || isOffline())) return
    let alive = true
    const t = window.setTimeout(() => {
      void fetchArtistAlbums(server, artistId).then((albums) => {
        if (alive && albums) setLoaded({ id: artistId, albums })
      })
    }, 0)
    return () => {
      alive = false
      window.clearTimeout(t)
    }
  }, [server, artistId, hasStore])

  const source =
    fromStore ??
    (loaded?.id === artistId ? loaded.albums : null) ??
    (artistId ? memo.get(artistId)?.albums ?? null : null)

  const others = useMemo(() => {
    if (!source) return []
    return source
      .filter((a) => a.id !== album.id)
      .sort((a, b) => (b.year ?? 0) - (a.year ?? 0))
  }, [source, album.id])

  if (!primary?.name || !server) return null
  if (VARIOUS.test(primary.name.trim())) return null
  if (others.length === 0) return null

  const name = primary.name

  return (
    <div className="more-by-artist">
      <AlbumRail
        title={`More by ${name}`}
        albums={others}
        onOpen={() =>
          document.querySelector('.main-view')?.scrollTo({ top: 0, behavior: 'smooth' })
        }
        action={
          <button
            type="button"
            className="btn btn-ghost btn-sm more-by-artist-all"
            onClick={() => void loadArtist(server, primary.id)}
          >
            See all
          </button>
        }
      />
    </div>
  )
}
