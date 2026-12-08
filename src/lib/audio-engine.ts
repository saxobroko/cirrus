/**
 * Web Audio API Engine for Cirrus
 * Provides 10-band parametric equalizer, gain control, and AnalyserNode for visualizers.
 *
 * iOS / WKWebView note: createMediaElementSource() permanently reroutes the
 * <audio> element through AudioContext. If the context is suspended (common
 * until a user-gesture resume finishes), the user hears silence even though
 * play() succeeded. We never attach the graph until the context is running,
 * and we warm/resume on pointer gestures.
 *
 * Cross-origin note: tapping a media element that was loaded without CORS
 * yields a silent MediaElementAudioSourceNode (and mutes the element). Skip
 * the tap unless mediaElementSafeForWebAudio — see media-cors.ts.
 *
 * Native iOS: never create an AudioContext at all. A residual context fights
 * Wireless CarPlay's audio graph (distortion / stutter). EQ stays web-only.
 */

import { Capacitor } from '@capacitor/core'
import { mediaElementSafeForWebAudio } from './media-cors'

export interface EqPreset {
  name: string
  gains: number[] // 10 gain values in dB (-12 to +12)
}

export const EQ_FREQUENCIES = [32, 64, 125, 250, 500, 1000, 2000, 4000, 8000, 16000]

export const EQ_PRESETS: Record<string, number[]> = {
  Flat: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  'Bass Boost': [6, 5, 4, 2, 0, 0, 0, 0, 0, 0],
  'Treble Boost': [0, 0, 0, 0, 0, 1, 3, 5, 6, 7],
  Acoustic: [4, 3, 2, 1, 2, 2, 3, 4, 3, 2],
  Electronic: [5, 4, 2, 0, -2, 2, 1, 3, 5, 5],
  Rock: [5, 3, 2, 0, -1, 1, 3, 4, 4, 5],
  Pop: [-1, 1, 3, 4, 4, 2, 0, -1, 2, 3],
  Jazz: [3, 2, 1, 2, -1, -1, 0, 1, 3, 4],
  Vocal: [-2, -1, 1, 3, 5, 5, 4, 2, 0, -1],
}

function isNativeIos(): boolean {
  try {
    return Capacitor.getPlatform() === 'ios'
  } catch {
    return false
  }
}

class WebAudioEngine {
  private ctx: AudioContext | null = null
  private source: MediaElementAudioSourceNode | null = null
  private filters: BiquadFilterNode[] = []
  private analyser: AnalyserNode | null = null
  private gainNode: GainNode | null = null
  private replayGainNode: GainNode | null = null
  private replayGain = 1
  private graphListeners = new Set<() => void>()
  private enabled = true
  private boundElement: HTMLAudioElement | null = null
  /** One MediaElementAudioSourceNode per element — createMediaElementSource is once-only */
  private sources = new WeakMap<HTMLAudioElement, MediaElementAudioSourceNode>()
  /** Pending element waiting for a running AudioContext before graph attach */
  private pendingElement: HTMLAudioElement | null = null
  private gestureArmed = false
  private skippedCorsWarn = false

  /** Call from a real user gesture so iOS allows AudioContext to run */
  public unlockFromGesture() {
    // Native iOS: HTML5 <audio> does not need Web Audio unlock; creating a
    // context here poisons Wireless CarPlay routing.
    if (isNativeIos()) return
    this.ensureContext()
    void this.resumeAndFlush()
  }

  public armGestureUnlock() {
    if (isNativeIos()) return
    if (this.gestureArmed || typeof window === 'undefined') return
    this.gestureArmed = true
    const unlock = () => {
      this.unlockFromGesture()
    }
    window.addEventListener('pointerdown', unlock, { capture: true })
    window.addEventListener('touchstart', unlock, { capture: true })
    window.addEventListener('keydown', unlock, { capture: true })
  }

  /** Tear down any AudioContext — required before CarPlay audio. */
  public shutdown() {
    this.pendingElement = null
    this.boundElement = null
    this.source = null
    this.filters = []
    this.analyser = null
    this.gainNode = null
    this.replayGainNode = null
    // WeakMap entries die with their elements; closing the context invalidates nodes
    this.sources = new WeakMap()
    if (this.ctx) {
      try {
        void this.ctx.close()
      } catch {
        /* ignore */
      }
      this.ctx = null
    }
    this.graphListeners.forEach((cb) => cb())
  }

  private ensureContext(): AudioContext | null {
    if (isNativeIos()) return null
    try {
      if (!this.ctx || this.ctx.state === 'closed') {
        const AudioCtx =
          window.AudioContext ||
          (window as unknown as { webkitAudioContext: typeof AudioContext })
            .webkitAudioContext
        this.ctx = new AudioCtx()
        // Old MediaElementAudioSourceNodes die with a closed context
        this.sources = new WeakMap()
        this.source = null
        this.boundElement = null
      }
      return this.ctx
    } catch (err) {
      console.warn('[audio-engine] AudioContext unavailable:', err)
      return null
    }
  }

  private async resumeAndFlush() {
    if (isNativeIos()) return
    const ctx = this.ensureContext()
    if (!ctx) return
    // iOS may report 'interrupted' (not in every TS lib's AudioContextState)
    const state = ctx.state as AudioContextState | 'interrupted'
    if (state === 'suspended' || state === 'interrupted') {
      try {
        await ctx.resume()
      } catch (err) {
        console.warn('[audio-engine] resume failed:', err)
      }
    }
    if (ctx.state === 'running' && this.pendingElement) {
      const el = this.pendingElement
      this.pendingElement = null
      this.attachGraph(el)
    }
  }

  /** Connect an HTMLAudioElement to the Web Audio pipeline when safe */
  public attach(audioElement: HTMLAudioElement) {
    // Native iOS WKWebView: keep the element on its default output path.
    // Never create an AudioContext here (CarPlay conflict).
    if (isNativeIos()) return

    this.armGestureUnlock()

    const ctx = this.ensureContext()
    if (!ctx) return

    if (ctx.state !== 'running') {
      this.pendingElement = audioElement
      void this.resumeAndFlush()
      return
    }

    this.attachGraph(audioElement)
  }

  private attachGraph(audioElement: HTMLAudioElement) {
    if (this.boundElement === audioElement && this.source && this.ctx) return

    const ctx = this.ensureContext()
    if (!ctx || ctx.state !== 'running') {
      this.pendingElement = audioElement
      return
    }

    // Cross-origin without CORS → createMediaElementSource outputs silence and
    // permanently mutes the element. Keep HTML5 output instead.
    if (!mediaElementSafeForWebAudio(audioElement)) {
      if (!this.skippedCorsWarn) {
        this.skippedCorsWarn = true
        console.info(
          '[audio-engine] skipping Web Audio tap — cross-origin media without CORS (HTML5 output kept)',
        )
      }
      return
    }

    try {
      // Reuse the once-per-element source. Recreate throws InvalidStateError and
      // used to leave the graph disconnected after the second slot handoff.
      let source = this.sources.get(audioElement)
      if (!source) {
        try {
          source = ctx.createMediaElementSource(audioElement)
          this.sources.set(audioElement, source)
        } catch (err) {
          console.warn('[audio-engine] createMediaElementSource:', err)
          return
        }
      }

      if (this.source && this.source !== source) {
        try {
          this.source.disconnect()
        } catch {
          /* ignore */
        }
      }

      this.boundElement = audioElement
      this.source = source

      // Rebuild the processing chain for the active source
      this.filters.forEach((f) => {
        try {
          f.disconnect()
        } catch {
          /* ignore */
        }
      })
      try {
        this.replayGainNode?.disconnect()
      } catch {
        /* ignore */
      }
      try {
        this.gainNode?.disconnect()
      } catch {
        /* ignore */
      }
      try {
        this.analyser?.disconnect()
      } catch {
        /* ignore */
      }
      try {
        source.disconnect()
      } catch {
        /* ignore */
      }

      this.analyser = ctx.createAnalyser()
      this.analyser.fftSize = 128
      this.analyser.smoothingTimeConstant = 0.8

      this.gainNode = ctx.createGain()
      this.replayGainNode = ctx.createGain()
      this.replayGainNode.gain.value = this.replayGain

      this.filters = EQ_FREQUENCIES.map((freq, idx) => {
        const filter = ctx.createBiquadFilter()
        if (idx === 0) {
          filter.type = 'lowshelf'
        } else if (idx === EQ_FREQUENCIES.length - 1) {
          filter.type = 'highshelf'
        } else {
          filter.type = 'peaking'
          filter.Q.value = 1.4
        }
        filter.frequency.value = freq
        filter.gain.value = 0
        return filter
      })

      let node: AudioNode = source
      for (const filter of this.filters) {
        node.connect(filter)
        node = filter
      }
      node.connect(this.replayGainNode)
      this.replayGainNode.connect(this.gainNode)
      this.gainNode.connect(this.analyser)
      this.analyser.connect(ctx.destination)
      this.applyBypassState()
      this.graphListeners.forEach((cb) => cb())
    } catch (err) {
      console.warn('[audio-engine] Web Audio API init warning:', err)
    }
  }

  public resume() {
    if (isNativeIos()) return
    void this.resumeAndFlush()
  }

  public setEnabled(enabled: boolean) {
    this.enabled = enabled
    this.applyBypassState()
  }

  public isEnabled(): boolean {
    return this.enabled
  }

  public setBandGain(index: number, gainDb: number) {
    if (index >= 0 && index < this.filters.length) {
      const clamped = Math.max(-12, Math.min(12, gainDb))
      if (this.filters[index]) {
        this.filters[index].gain.value = this.enabled ? clamped : 0
      }
    }
  }

  public setAllGains(gains: number[]) {
    gains.forEach((g, idx) => this.setBandGain(idx, g))
  }

  private applyBypassState() {
    this.filters.forEach((filter) => {
      if (!this.enabled) {
        filter.gain.value = 0
      }
    })
  }

  public getFrequencyData(array: Uint8Array): void {
    if (this.analyser) {
      this.analyser.getByteFrequencyData(
        array as unknown as Uint8Array<ArrayBuffer>,
      )
    } else {
      array.fill(0)
    }
  }

  public getFrequencyBinCount(): number {
    return this.analyser ? this.analyser.frequencyBinCount : 32
  }

  public isGraphActive(): boolean {
    return Boolean(this.source && this.replayGainNode)
  }

  public onGraphChange(cb: () => void): () => void {
    this.graphListeners.add(cb)
    return () => {
      this.graphListeners.delete(cb)
    }
  }

  public setReplayGain(linear: number) {
    const v = Number.isFinite(linear) ? Math.max(0, Math.min(16, linear)) : 1
    this.replayGain = v
    if (this.replayGainNode && this.ctx) {
      this.replayGainNode.gain.setTargetAtTime(v, this.ctx.currentTime, 0.05)
    }
  }

  public setOutputGain(val: number) {
    if (this.gainNode && this.ctx) {
      const clamped = Math.max(0, Math.min(1, val))
      this.gainNode.gain.setValueAtTime(clamped, this.ctx.currentTime)
    }
  }
}

export const audioEngine = new WebAudioEngine()
