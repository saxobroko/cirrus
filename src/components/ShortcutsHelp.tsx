import { IconX } from './Icons'

const GROUPS: { title: string; keys: [string, string][] }[] = [
  {
    title: 'Playback',
    keys: [
      ['Space', 'Play / pause'],
      ['← / →', 'Seek 10s back / forward'],
      ['⌘← / ⌘→', 'Previous / next track'],
      ['S', 'Toggle shuffle'],
      ['R', 'Cycle repeat'],
      ['M', 'Mute'],
      ['F', 'Like current track'],
      ['V', 'Cycle visualizer mode'],
      ['C', 'Clear queue'],
    ],
  },
  {
    title: 'Navigate',
    keys: [
      ['⌘K', 'Search everything'],
      ['/', 'Search page'],
      ['Q', 'Toggle queue dock'],
      ['N', 'Now playing'],
      ['?', 'This help'],
      ['Esc', 'Close panels (palette → help → NP → queue)'],
    ],
  },
  {
    title: 'Search & palette',
    keys: [
      ['1–5', 'Filter results (All / Songs / Albums / Artists / Playlists)'],
      ['↑ / ↓', 'Move selection'],
      ['Enter', 'Play or open'],
      ['⌥Enter', 'Play next'],
      ['⌘Enter', 'Add to queue (palette)'],
    ],
  },
]

export function ShortcutsHelp({ onClose }: { onClose: () => void }) {
  return (
    <div className="palette-backdrop" role="presentation" onClick={onClose}>
      <div
        className="shortcuts-card"
        role="dialog"
        aria-modal="true"
        aria-label="Keyboard shortcuts"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="shortcuts-head">
          <h2>Keyboard shortcuts</h2>
          <button type="button" className="icon-btn" onClick={onClose} aria-label="Close">
            <IconX size={18} />
          </button>
        </div>
        <div className="shortcuts-grid">
          {GROUPS.map((g) => (
            <div key={g.title} className="shortcuts-group">
              <h3>{g.title}</h3>
              <dl>
                {g.keys.map(([k, label]) => (
                  <div key={k} className="shortcut-row">
                    <dt>
                      {k.split(' / ').map((part, i) => (
                        <span key={part}>
                          {i > 0 && <span className="shortcut-or">/</span>}
                          <kbd>{part}</kbd>
                        </span>
                      ))}
                    </dt>
                    <dd>{label}</dd>
                  </div>
                ))}
              </dl>
            </div>
          ))}
        </div>
      </div>
    </div>
  )
}
