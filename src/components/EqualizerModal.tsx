import { useEffect, useState } from 'react'
import { audioEngine, EQ_FREQUENCIES, EQ_PRESETS } from '../lib/audio-engine'
import { usePrefsStore } from '../stores/prefs'
import { IconEqualizer, IconRefresh, IconX } from './Icons'

export function EqualizerModal({ onClose }: { onClose: () => void }) {
  const eqEnabled = usePrefsStore((s) => s.eqEnabled)
  const eqPreset = usePrefsStore((s) => s.eqPreset)
  const eqGains = usePrefsStore((s) => s.eqGains)
  const setEqEnabled = usePrefsStore((s) => s.setEqEnabled)
  const setEqPreset = usePrefsStore((s) => s.setEqPreset)
  const setEqGains = usePrefsStore((s) => s.setEqGains)

  const [localGains, setLocalGains] = useState<number[]>(
    eqGains.length === 10 ? eqGains : [0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  )

  useEffect(() => {
    audioEngine.setEnabled(eqEnabled)
    audioEngine.setAllGains(localGains)
  }, [eqEnabled, localGains])

  const handleGainChange = (index: number, val: number) => {
    const next = [...localGains]
    next[index] = val
    setLocalGains(next)
    setEqGains(next)
    setEqPreset('Custom')
    audioEngine.setBandGain(index, val)
  }

  const handlePresetSelect = (presetName: string) => {
    setEqPreset(presetName)
    if (EQ_PRESETS[presetName]) {
      const presetGains = EQ_PRESETS[presetName]
      setLocalGains(presetGains)
      setEqGains(presetGains)
      audioEngine.setAllGains(presetGains)
    }
  }

  const handleReset = () => {
    handlePresetSelect('Flat')
  }

  const formatFreq = (f: number) => {
    if (f >= 1000) return `${f / 1000}k`
    return `${f}`
  }

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div
        className="modal-card eq-modal-card glass-panel"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="modal-head">
          <div className="modal-title-group">
            <IconEqualizer size={22} className="accent-text" />
            <h2 className="modal-title">Audio Equalizer</h2>
          </div>
          <button
            type="button"
            className="icon-btn touch-44"
            onClick={onClose}
            aria-label="Close"
          >
            <IconX size={20} />
          </button>
        </div>

        <div className="eq-modal-body">
          <div className="eq-top-bar">
            <label className="toggle-switch">
              <input
                type="checkbox"
                checked={eqEnabled}
                onChange={(e) => {
                  setEqEnabled(e.target.checked)
                  audioEngine.setEnabled(e.target.checked)
                }}
              />
              <span className="toggle-slider" />
              <span className="toggle-label">
                {eqEnabled ? 'Equalizer Active' : 'Bypassed'}
              </span>
            </label>

            <div className="eq-presets-group">
              <span className="eq-presets-label">Preset:</span>
              <select
                className="select-input eq-preset-select"
                value={eqPreset}
                onChange={(e) => handlePresetSelect(e.target.value)}
                disabled={!eqEnabled}
              >
                {Object.keys(EQ_PRESETS).map((p) => (
                  <option key={p} value={p}>
                    {p}
                  </option>
                ))}
                {eqPreset === 'Custom' && <option value="Custom">Custom</option>}
              </select>

              <button
                type="button"
                className="btn btn-ghost btn-sm"
                onClick={handleReset}
                disabled={!eqEnabled}
                title="Reset to Flat"
              >
                <IconRefresh size={14} />
                Reset
              </button>
            </div>
          </div>

          <div className={`eq-sliders-container ${!eqEnabled ? 'disabled' : ''}`}>
            {EQ_FREQUENCIES.map((freq, idx) => {
              const gain = localGains[idx] ?? 0
              return (
                <div key={freq} className="eq-slider-col">
                  <span className="eq-gain-val">
                    {gain > 0 ? `+${gain}` : gain}dB
                  </span>
                  <div className="eq-slider-track-wrap">
                    <input
                      type="range"
                      className="eq-vertical-slider"
                      min={-12}
                      max={12}
                      step={1}
                      value={gain}
                      disabled={!eqEnabled}
                      onChange={(e) => handleGainChange(idx, Number(e.target.value))}
                    />
                  </div>
                  <span className="eq-freq-label">{formatFreq(freq)}</span>
                </div>
              )
            })}
          </div>
        </div>
      </div>
    </div>
  )
}
