/**
 * Web Audio API Engine for Cirrus
 * Provides 10-band parametric equalizer, gain control, and AnalyserNode for visualizers.
 *
 * iOS / WKWebView note: createMediaElementSource() permanently reroutes the
 * <audio> element through AudioContext. If the context is suspended (common
 * until a user-gesture resume finishes), the user hears silence even though
 * play() succeeded. We never attach the graph until the context is running,
 * and we warm/resume on pointer gestures.
 */

import { Capacitor } from '@capacitor/core'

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
  /** Pending element waiting for a running AudioContext before graph attach */
  private pendingElement: HTMLAudioElement | null = null
  private gestureArmed = false

  /** Call from a real user gesture so iOS allows AudioContext to run */
  public unlockFromGesture() {
    this.ensureContext()
    void this.resumeAndFlush()
  }

  public armGestureUnlock() {
    if (this.gestureArmed || typeof window === 'undefined') return
    this.gestureArmed = true
    const unlock = () => {
      this.unlockFromGesture()
    }
    window.addEventListener('pointerdown', unlock, { capture: true })
    window.addEventListener('touchstart', unlock, { capture: true })
    window.addEventListener('keydown', unlock, { capture: true })
  }

  private ensureContext(): AudioContext | null {
    try {
      if (!this.ctx) {
        const AudioCtx =
          window.AudioContext ||
          (window as unknown as { webkitAudioContext: typeof AudioContext })
            .webkitAudioContext
        this.ctx = new AudioCtx()
      }
      return this.ctx
    } catch (err) {
      console.warn('[audio-engine] AudioContext unavailable:', err)
      return null
    }
  }

  private async resumeAndFlush() {
    const ctx = this.ensureContext()
    if (!ctx) return
    if (ctx.state === 'suspended') {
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
    this.armGestureUnlock()

    // Native iOS WKWebView: MediaElementSource + suspended AudioContext =
    // permanent silence even when play() succeeds. Keep the element on its
    // default output path (EQ/visualizer wait for a later web-safe attach).
    if (isNativeIos()) {
      void this.resumeAndFlush()
      return
    }

    // On web, never createMediaElementSource while suspended — that silences
    // the element until the context runs.
    const ctx = this.ensureContext()
    if (!ctx) return

    if (ctx.state !== 'running') {
      this.pendingElement = audioElement
      void this.resumeAndFlush()
      // Leave element on its default output path until context is running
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

    try {
      if (this.boundElement !== audioElement || !this.source) {
        this.boundElement = audioElement

        if (this.source) {
          try {
            this.source.disconnect()
          } catch {
            /* ignore */
          }
        }

        // createMediaElementSource can only be called once per element
        try {
          this.source = ctx.createMediaElementSource(audioElement)
        } catch (err) {
          // Already connected in a previous page life — keep going if we can
          console.warn('[audio-engine] createMediaElementSource:', err)
          return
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

        // source -> filters -> replayGain -> gain -> analyser -> destination
        let node: AudioNode = this.source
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
      }
    } catch (err) {
      console.warn('[audio-engine] Web Audio API init warning:', err)
      // Native iOS: prefer audible HTML audio over a broken EQ graph
      if (isNativeIos()) {
        this.source = null
      }
    }
  }

  public resume() {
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

  /** Retrieve frequency data for visualizer */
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

  /** True when the bound element plays through the Web Audio graph */
  public isGraphActive(): boolean {
    return Boolean(this.source && this.replayGainNode)
  }

  public onGraphChange(cb: () => void): () => void {
    this.graphListeners.add(cb)
    return () => {
      this.graphListeners.delete(cb)
    }
  }

  /** Linear ReplayGain multiplier (may exceed 1; caller limits by peak) */
  public setReplayGain(linear: number) {
    const v = Number.isFinite(linear) ? Math.max(0, Math.min(16, linear)) : 1
    this.replayGain = v
    if (this.replayGainNode && this.ctx) {
      this.replayGainNode.gain.setTargetAtTime(v, this.ctx.currentTime, 0.05)
    }
  }

  /** Set output gain / volume multiplier for fade-out effects */
  public setOutputGain(val: number) {
    if (this.gainNode && this.ctx) {
      const clamped = Math.max(0, Math.min(1, val))
      this.gainNode.gain.setValueAtTime(clamped, this.ctx.currentTime)
    }
  }
}

export const audioEngine = new WebAudioEngine()
