/**
 * Web Audio API Engine for Cirrus
 * Provides 10-band parametric equalizer, gain control, and AnalyserNode for visualizers.
 */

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

class WebAudioEngine {
  private ctx: AudioContext | null = null
  private source: MediaElementAudioSourceNode | null = null
  private filters: BiquadFilterNode[] = []
  private analyser: AnalyserNode | null = null
  private gainNode: GainNode | null = null
  private enabled = true
  private boundElement: HTMLAudioElement | null = null

  /** Connect an HTMLAudioElement to the Web Audio pipeline */
  public attach(audioElement: HTMLAudioElement) {
    if (this.boundElement === audioElement && this.ctx) return

    try {
      if (!this.ctx) {
        const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext
        this.ctx = new AudioCtx()
      }

      if (this.ctx.state === 'suspended') {
        void this.ctx.resume()
      }

      if (this.boundElement !== audioElement) {
        this.boundElement = audioElement

        // Disconnect previous if any
        if (this.source) {
          try {
            this.source.disconnect()
          } catch {
            /* ignore */
          }
        }

        this.source = this.ctx.createMediaElementSource(audioElement)
        this.analyser = this.ctx.createAnalyser()
        this.analyser.fftSize = 128
        this.analyser.smoothingTimeConstant = 0.8

        this.gainNode = this.ctx.createGain()

        // Create 10 filter nodes
        this.filters = EQ_FREQUENCIES.map((freq, idx) => {
          const filter = this.ctx!.createBiquadFilter()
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

        // Connect chain: source -> filter[0] -> ... -> filter[9] -> gainNode -> analyser -> destination
        let node: AudioNode = this.source
        for (const filter of this.filters) {
          node.connect(filter)
          node = filter
        }
        node.connect(this.gainNode)
        this.gainNode.connect(this.analyser)
        this.analyser.connect(this.ctx.destination)
      }
    } catch (err) {
      console.warn('[audio-engine] Web Audio API init warning:', err)
    }
  }

  public resume() {
    if (this.ctx && this.ctx.state === 'suspended') {
      void this.ctx.resume()
    }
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
      this.analyser.getByteFrequencyData(array as unknown as Uint8Array<ArrayBuffer>)
    } else {
      array.fill(0)
    }
  }

  public getFrequencyBinCount(): number {
    return this.analyser ? this.analyser.frequencyBinCount : 32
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
