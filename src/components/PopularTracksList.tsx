import { useState } from 'react'
import type { PopularTrack } from '../api/artist-popular'
import { requestAcquire, searchAcquire } from '../api/acquire'
import type { Song } from '../api/types'
import { usePlayerStore } from '../stores/player'
import { useConnectionStore } from '../lib/connection-mode'
import { useToastStore } from '../stores/toast'
import { formatDuration } from '../lib/format'
import { IconPlay, IconDownload, IconMusic } from './Icons'
import { CoverArt } from './CoverArt'
import { ExplicitBadge } from './ExplicitBadge'
import { isExplicit } from '../lib/explicit'
import { stringSimilarity } from '../lib/metadata'

function toast(msg: string) {
  useToastStore.getState().show(msg)
}

function pickAcquireHit(
  results: Awaited<ReturnType<typeof searchAcquire>>['results'],
  title: string,
  artist: string,
) {
  if (!results.length) return null
  let best = results[0]!
  let bestScore = 0
  for (const r of results) {
    const titleScore = stringSimilarity(r.title || '', title)
    const artistScore = stringSimilarity(r.sub || '', artist)
    const score = titleScore * 0.55 + artistScore * 0.45
    if (score > bestScore) {
      bestScore = score
      best = r
    }
  }
  return best
}

export function PopularTracksList({ tracks }: { tracks: PopularTrack[] }) {
  const playQueue = usePlayerStore((s) => s.playQueue)
  const queue = usePlayerStore((s) => s.queue)
  const queueIndex = usePlayerStore((s) => s.queueIndex)
  const isPlaying = usePlayerStore((s) => s.isPlaying)
  const currentId = queue[queueIndex]?.id
  const canRequest = useConnectionStore((s) => s.mode !== 'direct')
  const [pending, setPending] = useState<Record<string, 'sending' | 'sent' | 'failed'>>(
    {},
  )

  const ownedSongs = tracks
    .map((t) => t.song)
    .filter((s): s is Song => Boolean(s?.id))

  const playOwned = (song: Song) => {
    const idx = ownedSongs.findIndex((s) => s.id === song.id)
    if (idx < 0) return
    playQueue(ownedSongs, idx)
  }

  const requestMissing = async (track: PopularTrack) => {
    const key = String(track.deezerTrackId ?? `${track.rank}:${track.title}`)
    if (pending[key] === 'sending' || pending[key] === 'sent') return
    if (!canRequest) {
      toast('Sign in to Cirrus to request missing music')
      return
    }
    setPending((p) => ({ ...p, [key]: 'sending' }))
    try {
      const { results } = await searchAcquire('song', track.title, track.artist)
      const hit = pickAcquireHit(results, track.title, track.artist)
      if (!hit) {
        setPending((p) => ({ ...p, [key]: 'failed' }))
        toast(`Couldn't find “${track.title}” to request`)
        return
      }
      await requestAcquire(hit)
      setPending((p) => ({ ...p, [key]: 'sent' }))
      toast(`Requested ${hit.title}`)
    } catch (e) {
      setPending((p) => ({ ...p, [key]: 'failed' }))
      toast(e instanceof Error ? e.message : 'Request failed')
    }
  }

  if (!tracks.length) return null

  return (
    <div className="song-table song-table--covers popular-tracks">
      <div className="song-row song-row--head with-cover with-actions">
        <span className="col-num">#</span>
        <span className="col-cover" />
        <span className="col-title">Title</span>
        <span className="col-album">Album</span>
        <span className="col-dur">Time</span>
        <span className="col-actions" />
      </div>
      {tracks.map((track) => {
        const song = track.song
        const owned = Boolean(song?.id)
        const key = String(track.deezerTrackId ?? `${track.rank}:${track.title}`)
        const status = pending[key]
        const playing = owned && currentId === song!.id

        if (owned && song) {
          return (
            <div
              key={key}
              className={`song-row-wrap ${playing ? 'playing' : ''}`}
            >
              <button
                type="button"
                className={`song-row with-cover with-actions ${playing ? 'playing' : ''}`}
                onClick={() => playOwned(song)}
              >
                <span className="col-num">
                  {playing && isPlaying ? (
                    <span className="eq" aria-label="Playing">
                      <i />
                      <i />
                      <i />
                    </span>
                  ) : (
                    <>
                      <span className="num">{track.rank}</span>
                      <span className="play-icon">
                        <IconPlay size={12} />
                      </span>
                    </>
                  )}
                </span>
                <span className="col-cover">
                  <CoverArt
                    id={song.coverArt || song.albumId || song.id}
                    size={80}
                    className="song-row-cover"
                    song={song}
                    alt=""
                  />
                </span>
                <span className="col-title">
                  <span className="song-title">
                    <span className="title-text">{song.title || track.title}</span>
                    {isExplicit(song) && (
                      <ExplicitBadge className="explicit-badge--sm" />
                    )}
                  </span>
                  <span className="song-artist">
                    {song.artist || track.artist}
                  </span>
                </span>
                <span className="col-album">{song.album || track.album || '—'}</span>
                <span className="col-dur">
                  {formatDuration(song.duration ?? track.duration ?? 0)}
                </span>
                <span className="col-actions" />
              </button>
            </div>
          )
        }

        return (
          <div key={key} className="song-row-wrap popular-tracks-missing">
            <div className="song-row with-cover with-actions popular-tracks-missing-row">
              <span className="col-num">
                <span className="num">{track.rank}</span>
              </span>
              <span className="col-cover">
                {track.coverUrl ? (
                  <img
                    src={track.coverUrl}
                    alt=""
                    className="song-row-cover popular-tracks-ext-cover"
                    loading="lazy"
                    decoding="async"
                  />
                ) : (
                  <span className="song-row-cover popular-tracks-ext-cover popular-tracks-ext-cover--empty">
                    <IconMusic size={18} />
                  </span>
                )}
              </span>
              <span className="col-title">
                <span className="song-title">
                  <span className="title-text">{track.title}</span>
                </span>
                <span className="song-artist">
                  {track.artist}
                  <span className="popular-tracks-missing-label"> · Not in library</span>
                </span>
              </span>
              <span className="col-album">{track.album || '—'}</span>
              <span className="col-dur">
                {track.duration ? formatDuration(track.duration) : '—'}
              </span>
              <span className="col-actions song-row-actions popular-tracks-get-wrap">
                <button
                  type="button"
                  className={`icon-btn touch-44 popular-tracks-get ${
                    status === 'sent' ? 'is-sent' : ''
                  } ${status === 'failed' ? 'is-failed' : ''}`}
                  disabled={status === 'sending' || status === 'sent'}
                  aria-label={
                    status === 'sent'
                      ? `Requested ${track.title}`
                      : `Get ${track.title}`
                  }
                  title={status === 'sent' ? 'Requested' : 'Get'}
                  onClick={() => void requestMissing(track)}
                >
                  {status === 'sending' ? (
                    <span className="popular-tracks-get-spin" aria-hidden />
                  ) : status === 'sent' ? (
                    <span className="popular-tracks-get-label">Queued</span>
                  ) : (
                    <>
                      <IconDownload size={16} />
                      <span className="popular-tracks-get-label">Get</span>
                    </>
                  )}
                </button>
              </span>
            </div>
          </div>
        )
      })}
    </div>
  )
}
