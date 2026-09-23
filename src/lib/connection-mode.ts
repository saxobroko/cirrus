/**
 * How the app reaches music:
 * - cirrus: Cirrus account API (prefs sync, optional library, Zero Trust proxy)
 * - direct: Navidrome/Subsonic only — credentials stored on-device, no Cirrus host
 */

import { create } from 'zustand'

export type ConnectionMode = 'cirrus' | 'direct'

const KEY = 'cirrus-connection-mode'

function readStored(): ConnectionMode {
  try {
    const v = localStorage.getItem(KEY)
    if (v === 'direct' || v === 'cirrus') return v
  } catch {
    /* ignore */
  }
  return 'cirrus'
}

interface ConnectionState {
  mode: ConnectionMode
  setMode: (mode: ConnectionMode) => void
  isDirect: () => boolean
}

export const useConnectionStore = create<ConnectionState>((set, get) => ({
  mode: readStored(),
  setMode: (mode) => {
    try {
      localStorage.setItem(KEY, mode)
    } catch {
      /* ignore */
    }
    set({ mode })
  },
  isDirect: () => get().mode === 'direct',
}))

export function getConnectionMode(): ConnectionMode {
  return useConnectionStore.getState().mode
}

export function setConnectionMode(mode: ConnectionMode) {
  useConnectionStore.getState().setMode(mode)
}

export function isDirectMode(): boolean {
  return useConnectionStore.getState().mode === 'direct'
}
