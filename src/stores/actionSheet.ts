import { create } from 'zustand'
import type { Album, Artist, Playlist, Song } from '../api/types'

export type ActionSheetTarget =
  | { kind: 'song'; song: Song }
  | { kind: 'album'; album: Album }
  | { kind: 'artist'; artist: Artist }
  | { kind: 'playlist'; playlist: Playlist }

interface ActionSheetState {
  target: ActionSheetTarget | null
  open: (target: ActionSheetTarget) => void
  close: () => void
}

/** Navic-style long-press sheet — one host, opened from any song/album/artist/playlist. */
export const useActionSheetStore = create<ActionSheetState>((set) => ({
  target: null,
  open: (target) => set({ target }),
  close: () => set({ target: null }),
}))

export const openActionSheet = (target: ActionSheetTarget) =>
  useActionSheetStore.getState().open(target)

/** Phones / touch-first: sheets instead of floating menus. */
export function prefersSheet(): boolean {
  return typeof window !== 'undefined' && window.matchMedia('(hover: none)').matches
}
