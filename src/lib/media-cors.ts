/**
 * CORS helpers for HTMLMediaElement + Web Audio.
 *
 * createMediaElementSource() permanently reroutes an <audio> element through
 * AudioContext. For a cross-origin src loaded WITHOUT crossOrigin set, the
 * MediaElementAudioSourceNode outputs silence (playhead still advances).
 * Setting crossOrigin before src makes the browser CORS-fetch the media so the
 * graph is audible when the server allows the origin (Cirrus /rest + /api/proxy).
 *
 * Direct Navidrome hosts often lack ACAO — leave crossOrigin unset there and
 * skip Web Audio tapping so HTML5 element output still works.
 */

import { getApiBase } from './api-base'

/** Whether this URL should be fetched with CORS for Web Audio tapping */
export function mediaUrlSupportsCors(src: string): boolean {
  if (!src) return false
  try {
    const u = new URL(src, typeof window !== 'undefined' ? window.location.href : undefined)
    if (u.protocol === 'blob:' || u.protocol === 'data:') return true
    if (typeof window !== 'undefined' && u.origin === window.location.origin) return true
    const api = getApiBase()
    if (api) {
      try {
        if (u.origin === new URL(api).origin) return true
      } catch {
        /* ignore */
      }
    }
    // Same-origin proxy path on whatever host served the app
    if (u.pathname.includes('/api/proxy/')) return true
    return false
  } catch {
    return false
  }
}

/**
 * Set or clear crossOrigin before assigning src. Must run before `el.src = …`
 * / `el.load()` — changing it after load does not re-fetch.
 */
export function prepareMediaElementCors(el: HTMLAudioElement, src: string): void {
  if (mediaUrlSupportsCors(src)) {
    el.crossOrigin = 'anonymous'
  } else if (el.crossOrigin) {
    el.removeAttribute('crossorigin')
  }
}

/** True when createMediaElementSource can legally emit audible samples */
export function mediaElementSafeForWebAudio(el: HTMLAudioElement): boolean {
  const src = el.currentSrc || el.src
  if (!src) return true
  try {
    const u = new URL(src, window.location.href)
    if (u.protocol === 'blob:' || u.protocol === 'data:') return true
    if (u.origin === window.location.origin) return true
    // Cross-origin: only safe if the element CORS-fetched the resource
    return el.crossOrigin === 'anonymous' || el.crossOrigin === 'use-credentials'
  } catch {
    return false
  }
}
