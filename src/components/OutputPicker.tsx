import { useCallback, useEffect, useState } from 'react'
import { listRenderers, type Renderer } from '../api/renderers'
import { isDirectMode, useConnectionStore } from '../lib/connection-mode'
import { listPresenceDevices, type PresenceDevice } from '../api/presence'
import { getDeviceId, getDeviceName } from '../lib/presence-sync'
import {
  castTo,
  castToDevice,
  controlDevice,
  returnToPhone,
  useOutputStore,
  type ActiveRenderer,
} from '../lib/renderer-output'
import { usePlayerStore } from '../stores/player'
import { IconCheck, IconMonitor, IconPhone, IconRefresh, IconSpeaker } from './Icons'

function IconTv({ size = 22, className }: { size?: number; className?: string }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      aria-hidden
    >
      <rect x="2" y="4" width="20" height="14" rx="2" />
      <path d="M8 21h8" />
      <path d="M12 18v3" />
    </svg>
  )
}

/** Pick where audio comes out: this device, Apple TV, or a DLNA receiver. */
export function OutputPicker({ onDone }: { onDone: () => void }) {
  const active = useOutputStore((s) => s.renderer)
  const connecting = useOutputStore((s) => s.connecting)
  const [renderers, setRenderers] = useState<Renderer[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [searching, setSearching] = useState(false)
  const direct = useConnectionStore((s) => s.mode === 'direct')

  const [castables, setCastables] = useState<PresenceDevice[]>([])
  const [others, setOthers] = useState<PresenceDevice[]>([])

  const applyPresence = useCallback((list: PresenceDevice[]) => {
    const self = getDeviceId()
    const online = list.filter((d) => d.deviceId !== self && d.platform !== 'renderer')
    const isAppleTv = (d: PresenceDevice) =>
      d.platform === 'tvos' || /apple\s*tv/i.test(d.name)
    setCastables(online.filter(isAppleTv))
    setOthers(online.filter((d) => !isAppleTv(d) && Boolean(d.state?.song)))
  }, [])

  const load = useCallback(async (refresh: boolean) => {
    if (isDirectMode()) {
      setRenderers([])
      setCastables([])
      setOthers([])
      return
    }
    setSearching(true)
    setError(null)
    // Phones / Apple TV are a cheap presence read — never wait on DLNA for them
    void listPresenceDevices()
      .then(applyPresence)
      .catch((err) => {
        setCastables([])
        setOthers([])
        setError(err instanceof Error ? err.message : 'Could not list devices')
      })
    try {
      // Cached list is instant; server refreshes stale entries in the background.
      // Only force a scan when the cache is empty (cold start) or the user asks.
      const first = await listRenderers(refresh)
      setRenderers(first)
      if (!refresh && first.length === 0) {
        void listRenderers(true)
          .then((next) => setRenderers(next))
          .catch(() => {
            /* keep first */
          })
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not look for receivers')
      setRenderers((cur) => cur ?? [])
    } finally {
      setSearching(false)
    }
  }, [applyPresence])

  useEffect(() => {
    void load(false)
  }, [load])

  const pickPhone = async () => {
    if (active) {
      await returnToPhone({ keepPlaying: usePlayerStore.getState().isPlaying })
    }
    onDone()
  }

  const pickRenderer = async (r: Renderer) => {
    await castTo(r)
    if (useOutputStore.getState().renderer?.id === r.id) onDone()
  }

  const pickTv = async (d: PresenceDevice) => {
    await castToDevice(d)
    if (useOutputStore.getState().renderer?.deviceId === d.deviceId) onDone()
  }

  const pickRemote = async (target: ActiveRenderer) => {
    await controlDevice(target)
    if (useOutputStore.getState().renderer?.deviceId === target.deviceId) onDone()
  }

  const controlling = active?.kind === 'device'

  return (
    <div className="output-picker">
      <button
        type="button"
        className={`output-row ${active ? '' : 'is-active'}`}
        onClick={() => void pickPhone()}
        disabled={connecting != null}
      >
        <span className="output-row-icon" aria-hidden>
          <IconPhone size={22} />
        </span>
        <span className="output-row-text">
          <strong>This {getDeviceName()}</strong>
          <small>
            {controlling
              ? `Stop controlling ${active.name}`
              : active
                ? 'Move playback back here'
                : 'Playing here · AirPlay goes through iOS'}
          </small>
        </span>
        {!active && <IconCheck size={20} className="output-row-check" />}
      </button>

      {castables.map((d) => {
        const isActive = active?.deviceId === d.deviceId
        return (
          <button
            key={d.deviceId}
            type="button"
            className={`output-row ${isActive ? 'is-active' : ''}`}
            onClick={() => void pickTv(d)}
            disabled={connecting != null || isActive}
          >
            <span className="output-row-icon" aria-hidden>
              <IconTv size={22} />
            </span>
            <span className="output-row-text">
              <strong>{d.name}</strong>
              <small>
                {connecting === d.deviceId
                  ? 'Connecting…'
                  : d.state?.song
                    ? `${d.state.isPlaying ? 'Playing' : 'Paused'} · ${d.state.song.title}`
                    : 'Apple TV · ready to cast'}
              </small>
            </span>
            {isActive && <IconCheck size={20} className="output-row-check" />}
          </button>
        )
      })}

      {renderers?.map((r) => {
        const isActive = active?.id === r.id
        const busy = r.session && !r.session.mine
        // Started from another of your devices — control it instead of replacing its queue
        const elsewhere = Boolean(r.session?.mine && r.session.songId && !isActive)
        return (
          <button
            key={r.id}
            type="button"
            className={`output-row ${isActive ? 'is-active' : ''}`}
            onClick={() => {
              if (elsewhere) {
                void pickRemote({
                  id: r.id,
                  name: r.name,
                  model: r.model,
                  deviceId: r.deviceId,
                  kind: 'renderer',
                })
              } else void pickRenderer(r)
            }}
            disabled={connecting != null || isActive}
          >
            <span className="output-row-icon" aria-hidden>
              <IconSpeaker size={22} />
            </span>
            <span className="output-row-text">
              <strong>{r.name}</strong>
              <small>
                {connecting === r.id
                  ? 'Connecting…'
                  : elsewhere
                    ? `${r.session?.isPlaying ? 'Playing' : 'Paused'} · tap to control`
                    : busy
                      ? `${r.model || 'Receiver'} · in use by another account`
                      : `${r.model || r.manufacturer || 'Receiver'} · lossless over your network`}
              </small>
            </span>
            {isActive && <IconCheck size={20} className="output-row-check" />}
          </button>
        )
      })}

      {others.length > 0 && (
        <>
          <p className="output-section-label">Control another device</p>
          {others.map((d) => {
            const isActive = active?.deviceId === d.deviceId
            return (
              <button
                key={d.deviceId}
                type="button"
                className={`output-row ${isActive ? 'is-active' : ''}`}
                disabled={connecting != null || isActive}
                onClick={() =>
                  void pickRemote({
                    id: d.deviceId,
                    name: d.name,
                    model: '',
                    deviceId: d.deviceId,
                    kind: 'device',
                    ownsQueue: false,
                  })
                }
              >
                <span className="output-row-icon" aria-hidden>
                  {d.platform === 'web' ? <IconMonitor size={22} /> : <IconPhone size={22} />}
                </span>
                <span className="output-row-text">
                  <strong>{d.name}</strong>
                  <small>
                    {connecting === d.deviceId
                      ? 'Connecting…'
                      : `${d.state?.isPlaying ? 'Playing' : 'Paused'} · ${d.state?.song?.title ?? ''}${
                          d.state?.song?.artist ? ` — ${d.state.song.artist}` : ''
                        }`}
                  </small>
                </span>
                {isActive && <IconCheck size={20} className="output-row-check" />}
              </button>
            )
          })}
        </>
      )}

      {direct && (
        <p className="output-note">
          Playing on a receiver needs the Cirrus server — it streams to the
          receiver and keeps the queue going while your phone is locked. Switch
          to a Cirrus server connection in Settings to use it.
        </p>
      )}
      {!direct && castables.length === 0 && !searching && !error && (
        <p className="output-note">
          No Apple TV online. Open Cirrus on the TV, sign in with the same
          account, and wait until it says “Online — visible in Play on”.
        </p>
      )}
      {!direct &&
        renderers?.length === 0 &&
        castables.length === 0 &&
        !searching &&
        !error && (
          <p className="output-note">
            No DLNA receivers either — list IPs in <code>CIRRUS_RENDERERS</code>{' '}
            if you use network speakers.
          </p>
        )}
      {error && <p className="output-note output-note--error">{error}</p>}

      {!direct && (
        <button
          type="button"
          className="output-search"
          onClick={() => void load(true)}
          disabled={searching}
        >
          <IconRefresh size={16} className={searching ? 'is-spinning' : ''} />
          {searching ? 'Searching…' : 'Search again'}
        </button>
      )}
    </div>
  )
}
