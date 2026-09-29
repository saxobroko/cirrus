import { useCallback, useEffect, useState } from 'react'
import { listRenderers, type Renderer } from '../api/renderers'
import { isDirectMode, useConnectionStore } from '../lib/connection-mode'
import { listPresenceDevices, type PresenceDevice } from '../api/presence'
import { getDeviceId, getDeviceName } from '../lib/presence-sync'
import {
  castTo,
  controlDevice,
  returnToPhone,
  useOutputStore,
  type ActiveRenderer,
} from '../lib/renderer-output'
import { usePlayerStore } from '../stores/player'
import { IconCheck, IconMonitor, IconPhone, IconRefresh, IconSpeaker } from './Icons'

/** Pick where audio comes out: this device, or a receiver the server drives. */
export function OutputPicker({ onDone }: { onDone: () => void }) {
  const active = useOutputStore((s) => s.renderer)
  const connecting = useOutputStore((s) => s.connecting)
  const [renderers, setRenderers] = useState<Renderer[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [searching, setSearching] = useState(false)
  const direct = useConnectionStore((s) => s.mode === 'direct')

  const [others, setOthers] = useState<PresenceDevice[]>([])

  const load = useCallback(async (refresh: boolean) => {
    if (isDirectMode()) {
      setRenderers([])
      return
    }
    setSearching(true)
    setError(null)
    void listPresenceDevices()
      .then((list) => {
        const self = getDeviceId()
        setOthers(
          list.filter(
            (d) => d.deviceId !== self && d.platform !== 'renderer' && d.state?.song,
          ),
        )
      })
      .catch(() => setOthers([]))
    try {
      setRenderers(await listRenderers(refresh))
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not look for receivers')
      setRenderers((cur) => cur ?? [])
    } finally {
      setSearching(false)
    }
  }, [])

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
      {!direct && renderers?.length === 0 && !searching && !error && (
        <p className="output-note">
          No receivers found. The Cirrus server looks for DLNA renderers on its
          network — in Docker, list their IPs in <code>CIRRUS_RENDERERS</code>.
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
