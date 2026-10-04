import { useState } from 'react'
import { BottomSheet } from './BottomSheet'
import { IconChevronLeft } from './Icons'
import { hasSelfHostedLrclib } from '../api/enrichment'
import {
  LYRICS_PROVIDER_INFO,
  normalizeLyricsProviders,
  usePrefsStore,
  type LyricsProviderId,
} from '../stores/prefs'

function providerNote(
  id: LyricsProviderId,
  enrichmentEnabled: boolean,
  lrclibBaseUrl: string,
): string | null {
  if (id === 'lrclib' || id === 'lrclib-self') {
    if (!enrichmentEnabled) return 'Off — turn on Online covers & lyrics'
    if (id === 'lrclib-self' && !hasSelfHostedLrclib(lrclibBaseUrl)) {
      return 'Skipped — no LRCLIB server URL set'
    }
  }
  return null
}

export function LyricsProvidersSheet({
  open,
  onClose,
}: {
  open: boolean
  onClose: () => void
}) {
  const rawProviders = usePrefsStore((s) => s.lyricsProviders)
  const preferSynced = usePrefsStore((s) => s.lyricsPreferSynced)
  const enrichmentEnabled = usePrefsStore((s) => s.enrichmentEnabled)
  const lrclibBaseUrl = usePrefsStore((s) => s.lrclibBaseUrl)
  const setLyricsProviders = usePrefsStore((s) => s.setLyricsProviders)
  const setLyricsPreferSynced = usePrefsStore((s) => s.setLyricsPreferSynced)
  const resetLyricsProviders = usePrefsStore((s) => s.resetLyricsProviders)
  const providers = normalizeLyricsProviders(rawProviders)
  const [expanded, setExpanded] = useState(false)

  const move = (index: number, delta: number) => {
    const target = index + delta
    if (target < 0 || target >= providers.length) return
    const next = [...providers]
    ;[next[index], next[target]] = [next[target], next[index]]
    setLyricsProviders(next)
  }

  const toggle = (id: LyricsProviderId) => {
    setLyricsProviders(
      providers.map((p) => (p.id === id ? { ...p, enabled: !p.enabled } : p)),
    )
  }

  return (
    <BottomSheet
      open={open}
      onClose={onClose}
      title="Lyrics providers"
      expanded={expanded}
      onToggleExpand={() => setExpanded((v) => !v)}
    >
      <p className="hint lyrics-providers-hint">
        Cirrus asks each enabled provider in this order.
      </p>
      <label className="prefs-toggle lyrics-providers-synced">
        <div className="prefs-label">
          <strong>Prefer synced lyrics</strong>
          <span>
            {preferSynced
              ? 'Try every provider for synced lyrics before using plain text'
              : 'Use the first provider that has any lyrics'}
          </span>
        </div>
        <input
          type="checkbox"
          checked={preferSynced}
          onChange={(e) => setLyricsPreferSynced(e.target.checked)}
        />
      </label>
      <ol className="lyrics-providers-list">
        {providers.map((p, i) => {
          const info = LYRICS_PROVIDER_INFO[p.id]
          const note = providerNote(p.id, enrichmentEnabled, lrclibBaseUrl)
          return (
            <li
              key={p.id}
              className={`lyrics-provider-item${p.enabled ? '' : ' lyrics-provider-item--off'}`}
            >
              <div className="lyrics-provider-order">
                <button
                  type="button"
                  className="icon-btn touch-44"
                  disabled={i === 0}
                  onClick={() => move(i, -1)}
                  aria-label={`Move ${info.label} up`}
                >
                  <IconChevronLeft size={18} className="lyrics-provider-up" />
                </button>
                <button
                  type="button"
                  className="icon-btn touch-44"
                  disabled={i === providers.length - 1}
                  onClick={() => move(i, 1)}
                  aria-label={`Move ${info.label} down`}
                >
                  <IconChevronLeft size={18} className="lyrics-provider-down" />
                </button>
              </div>
              <label className="prefs-toggle lyrics-provider-main">
                <div className="prefs-label">
                  <strong>
                    <span className="lyrics-provider-rank">{i + 1}</span>
                    {info.label}
                  </strong>
                  <span>{info.description}</span>
                  {note && p.enabled && (
                    <span className="lyrics-provider-note">{note}</span>
                  )}
                </div>
                <input
                  type="checkbox"
                  checked={p.enabled}
                  onChange={() => toggle(p.id)}
                  aria-label={`Use ${info.label}`}
                />
              </label>
            </li>
          )
        })}
      </ol>
      <button
        type="button"
        className="btn btn-ghost btn-sm lyrics-providers-reset"
        onClick={() => resetLyricsProviders()}
      >
        Reset to default
      </button>
    </BottomSheet>
  )
}
