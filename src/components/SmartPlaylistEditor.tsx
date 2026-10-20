import { useEffect, useMemo, useState } from 'react'
import type { Playlist } from '../api/types'
import {
  createSmartPlaylist,
  updateSmartPlaylist,
  type NavidromePlaylist,
  type SmartRules,
} from '../api/navidrome'
import {
  generateSmartPlaylistFromPrompt,
  getOnDeviceAiAvailability,
  onDeviceAiSupported,
  type OnDeviceAiAvailability,
} from '../lib/on-device-ai'
import {
  FIELD_BY_ID,
  FIELD_GROUPS,
  FIELDS,
  OPERATOR_LABELS,
  OPERATORS_BY_TYPE,
  SMART_TEMPLATES,
  SORT_FIELDS,
  describeRules,
  newCond,
  newGroup,
  parseRules,
  serializeDraft,
  withField,
  withOp,
  type CondNode,
  type GroupNode,
  type RuleNode,
  type SmartDraft,
} from '../lib/smart-rules'
import { IconPlus, IconSparkles, IconTrash, IconX } from './Icons'

type EditorMode = 'visual' | 'describe' | 'json'

interface SmartPlaylistEditorProps {
  /** Edit this playlist; omit to create a new one */
  existing?: NavidromePlaylist | null
  /** Targets for “is in playlist” rules */
  playlists: Playlist[]
  onClose: () => void
  onSaved: (playlist: NavidromePlaylist) => void
}

const REFRESH_OPTIONS: { value: string; label: string }[] = [
  { value: '', label: 'Server default' },
  { value: '1h', label: 'Every hour' },
  { value: '12h', label: 'Twice a day' },
  { value: '1d', label: 'Once a day' },
  { value: '1w', label: 'Once a week' },
]

const MAX_DEPTH = 3

export function SmartPlaylistEditor({
  existing = null,
  playlists,
  onClose,
  onSaved,
}: SmartPlaylistEditorProps) {
  const [name, setName] = useState(existing?.name ?? '')
  const [comment, setComment] = useState(existing?.comment ?? '')
  const [isPublic, setIsPublic] = useState(existing?.public ?? false)
  const [draft, setDraft] = useState<SmartDraft>(() => parseRules(existing?.rules))
  const [mode, setMode] = useState<EditorMode>('visual')
  const [jsonText, setJsonText] = useState('')
  const [prompt, setPrompt] = useState('')
  const [aiAvail, setAiAvail] = useState<OnDeviceAiAvailability | null>(null)
  const [generating, setGenerating] = useState(false)
  const [aiPreview, setAiPreview] = useState<string[] | null>(null)
  const [templateId, setTemplateId] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const describeAvailable = onDeviceAiSupported()

  useEffect(() => {
    if (!describeAvailable) return
    let cancelled = false
    void getOnDeviceAiAvailability().then((a) => {
      if (cancelled) return
      setAiAvail(a)
      if (!existing && a.status === 'ready') setMode('describe')
    })
    return () => {
      cancelled = true
    }
  }, [describeAvailable, existing])

  const refPlaylists = useMemo(
    () => playlists.filter((p) => p.id !== existing?.id),
    [playlists, existing?.id],
  )

  const playlistName = useMemo(() => {
    const map = new Map(playlists.map((p) => [p.id, p.name]))
    return (id: string) => map.get(id)
  }, [playlists])

  const customRefresh =
    draft.refreshDelay !== '' && !REFRESH_OPTIONS.some((o) => o.value === draft.refreshDelay)

  const applyTemplate = (id: string) => {
    const t = SMART_TEMPLATES.find((x) => x.id === id)
    if (!t) return
    setTemplateId(id)
    setDraft(parseRules(t.rules))
    if (!name.trim() || SMART_TEMPLATES.some((x) => x.name === name)) setName(t.name)
    if (mode === 'json') setJsonText(JSON.stringify(t.rules, null, 2))
    setAiPreview(null)
    setMode('visual')
    setError(null)
  }

  const switchMode = (next: EditorMode) => {
    setError(null)
    if (next === mode) return
    if (mode === 'json') {
      try {
        setDraft(parseRules(JSON.parse(jsonText) as SmartRules))
      } catch {
        setError('That JSON is not valid — fix it or stay on JSON')
        return
      }
    }
    if (next === 'json') {
      try {
        setJsonText(JSON.stringify(serializeDraft(draft), null, 2))
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e))
        return
      }
    }
    setMode(next)
  }

  const handleGenerate = async () => {
    setError(null)
    setGenerating(true)
    try {
      const result = await generateSmartPlaylistFromPrompt(prompt)
      setName(result.name)
      if (result.comment) setComment(result.comment)
      setDraft(parseRules(result.rules))
      setTemplateId(null)
      const summary = describeRules(result.rules, playlistName)
      setAiPreview([...summary.conditions, ...summary.extras])
      setMode('visual')
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setGenerating(false)
    }
  }

  const handleSave = async () => {
    setError(null)
    if (!name.trim()) {
      setError('Give the playlist a name')
      return
    }
    let rules: SmartRules
    try {
      rules = mode === 'json' ? (JSON.parse(jsonText) as SmartRules) : serializeDraft(draft)
    } catch (e) {
      setError(e instanceof SyntaxError ? 'That JSON is not valid' : (e as Error).message)
      return
    }
    setSaving(true)
    try {
      const input = { name: name.trim(), comment: comment.trim(), public: isPublic, rules }
      const saved = existing
        ? await updateSmartPlaylist(existing.id, input)
        : await createSmartPlaylist(input)
      onSaved(saved)
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="modal-root" role="dialog" aria-label="Smart playlist editor">
      <div className="modal-backdrop" onClick={onClose} />
      <div className="modal-panel smart-editor">
        <header className="modal-header">
          <h2>{existing ? 'Edit smart playlist' : 'New smart playlist'}</h2>
          <button type="button" className="icon-btn touch-44" onClick={onClose} aria-label="Close">
            <IconX size={18} />
          </button>
        </header>

        <div className="modal-body">
          {!existing && (
            <div className="sr-templates">
              <div className="sr-label">Start from</div>
              <div className="sr-template-row">
                {SMART_TEMPLATES.map((t) => (
                  <button
                    key={t.id}
                    type="button"
                    className={`sr-template ${templateId === t.id ? 'on' : ''}`}
                    onClick={() => applyTemplate(t.id)}
                  >
                    <strong>{t.name}</strong>
                    <span>{t.blurb}</span>
                  </button>
                ))}
              </div>
            </div>
          )}

          {existing?.fileBacked && (
            <p className="hint sr-warning">
              This playlist comes from an .nsp file on the server. Saving here works, but the
              next library scan will put the file’s rules back if the file changes.
            </p>
          )}

          <label className="field">
            <span>Name</span>
            <input value={name} onChange={(e) => setName(e.target.value)} placeholder="Late night drive" />
          </label>
          <label className="field">
            <span>Description</span>
            <input
              value={comment}
              onChange={(e) => setComment(e.target.value)}
              placeholder="Optional"
            />
          </label>

          <div className="sr-section-head">
            <div className="sr-label">Rules</div>
            <div className="sr-seg sr-mode-seg" role="group" aria-label="Editor mode">
              <button
                type="button"
                className={mode === 'visual' ? 'on' : ''}
                onClick={() => switchMode('visual')}
              >
                Visual
              </button>
              {describeAvailable && (
                <button
                  type="button"
                  className={mode === 'describe' ? 'on' : ''}
                  onClick={() => switchMode('describe')}
                >
                  Describe
                </button>
              )}
              <button
                type="button"
                className={mode === 'json' ? 'on' : ''}
                onClick={() => switchMode('json')}
              >
                JSON
              </button>
            </div>
          </div>

          {mode === 'json' ? (
            <label className="field">
              <textarea
                className="sr-json"
                value={jsonText}
                onChange={(e) => setJsonText(e.target.value)}
                spellCheck={false}
                rows={14}
              />
              <span className="sr-json-hint">
                Navidrome .nsp format — any field or custom tag works here.
              </span>
            </label>
          ) : mode === 'describe' ? (
            <div className="sr-describe">
              {aiAvail && aiAvail.status !== 'ready' && (
                <p className="hint sr-warning">{aiAvail.reason || 'Apple Intelligence unavailable'}</p>
              )}
              <label className="field">
                <span>What should this playlist include?</span>
                <textarea
                  className="sr-describe-input"
                  value={prompt}
                  onChange={(e) => setPrompt(e.target.value)}
                  rows={4}
                  placeholder="e.g. Upbeat work-safe rock under 5 minutes, prefer favourites"
                  disabled={generating || aiAvail?.status === 'unavailable'}
                />
              </label>
              <button
                type="button"
                className="btn btn-secondary"
                onClick={handleGenerate}
                disabled={
                  generating ||
                  !prompt.trim() ||
                  aiAvail?.status === 'unavailable' ||
                  aiAvail?.status === 'preparing'
                }
              >
                <IconSparkles size={15} />{' '}
                {generating
                  ? 'Thinking…'
                  : aiAvail?.status === 'preparing'
                    ? 'Downloading model…'
                    : 'Generate rules'}
              </button>
              <p className="hint sr-hint">
                Runs on-device with Apple Intelligence — nothing leaves your phone. Review the
                visual rules before saving.
              </p>
            </div>
          ) : (
            <>
              {aiPreview && aiPreview.length > 0 && (
                <div className="sr-ai-preview">
                  <div className="sr-label">From your description</div>
                  <ul>
                    {aiPreview.map((line, i) => (
                      <li key={i}>{line}</li>
                    ))}
                  </ul>
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    onClick={() => {
                      setAiPreview(null)
                      setMode('describe')
                    }}
                  >
                    Tweak description
                  </button>
                </div>
              )}

              <RuleGroup
                group={draft.root}
                depth={0}
                playlists={refPlaylists}
                onChange={(root) => {
                  setAiPreview(null)
                  setDraft((d) => ({ ...d, root }))
                }}
              />

              <div className="sr-label sr-label--spaced">Order</div>
              <SortEditor draft={draft} onChange={setDraft} />

              <div className="sr-label sr-label--spaced">Limit</div>
              <div className="sr-inline">
                <div className="sr-seg" role="group" aria-label="Limit">
                  {(
                    [
                      ['none', 'No limit'],
                      ['count', 'Songs'],
                      ['percent', 'Percent'],
                    ] as const
                  ).map(([id, label]) => (
                    <button
                      key={id}
                      type="button"
                      className={draft.limitMode === id ? 'on' : ''}
                      onClick={() => setDraft((d) => ({ ...d, limitMode: id }))}
                    >
                      {label}
                    </button>
                  ))}
                </div>
                {draft.limitMode !== 'none' && (
                  <input
                    className="sr-input sr-input--num"
                    type="number"
                    inputMode="numeric"
                    min={1}
                    max={draft.limitMode === 'percent' ? 100 : undefined}
                    value={draft.limit}
                    onChange={(e) => setDraft((d) => ({ ...d, limit: Number(e.target.value) }))}
                    aria-label={draft.limitMode === 'percent' ? 'Percent of matches' : 'Max songs'}
                  />
                )}
                {draft.limitMode === 'percent' && <span className="sr-unit">% of matches</span>}
              </div>

              <div className="sr-label sr-label--spaced">Refresh</div>
              <div className="sr-inline">
                <select
                  className="sr-input"
                  value={customRefresh ? 'custom' : draft.refreshDelay}
                  onChange={(e) => {
                    const v = e.target.value
                    setDraft((d) => ({ ...d, refreshDelay: v === 'custom' ? '6h' : v }))
                  }}
                >
                  {REFRESH_OPTIONS.map((o) => (
                    <option key={o.value} value={o.value}>
                      {o.label}
                    </option>
                  ))}
                  <option value="custom">Custom…</option>
                </select>
                {customRefresh && (
                  <input
                    className="sr-input sr-input--num"
                    value={draft.refreshDelay}
                    onChange={(e) => setDraft((d) => ({ ...d, refreshDelay: e.target.value }))}
                    placeholder="e.g. 3d or 1d12h"
                    aria-label="Custom refresh interval"
                  />
                )}
              </div>
              <p className="hint sr-hint">
                How long the track list stays the same before Navidrome re-runs the rules. Use a
                day or more for random mixes so downloads stay in sync.
              </p>
            </>
          )}

          <label className="checkbox sr-public">
            <input type="checkbox" checked={isPublic} onChange={(e) => setIsPublic(e.target.checked)} />
            Visible to other users on this server
          </label>

          {error && <div className="alert alert-error">{error}</div>}
        </div>

        <footer className="modal-footer">
          <button type="button" className="btn btn-ghost" onClick={onClose}>
            Cancel
          </button>
          <button type="button" className="btn btn-primary" onClick={handleSave} disabled={saving}>
            <IconSparkles size={15} />{' '}
            {saving ? 'Saving…' : existing ? 'Save rules' : 'Create smart playlist'}
          </button>
        </footer>
      </div>
    </div>
  )
}

function RuleGroup({
  group,
  depth,
  playlists,
  onChange,
  onRemove,
}: {
  group: GroupNode
  depth: number
  playlists: Playlist[]
  onChange: (g: GroupNode) => void
  onRemove?: () => void
}) {
  const setChild = (i: number, node: RuleNode) =>
    onChange({ ...group, children: group.children.map((c, j) => (j === i ? node : c)) })
  const removeChild = (i: number) =>
    onChange({ ...group, children: group.children.filter((_, j) => j !== i) })

  return (
    <div className={`sr-group ${depth > 0 ? 'sr-group--nested' : ''}`}>
      <div className="sr-group-head">
        <span>Match</span>
        <div className="sr-seg" role="group" aria-label="Match">
          {(['all', 'any'] as const).map((m) => (
            <button
              key={m}
              type="button"
              className={group.match === m ? 'on' : ''}
              onClick={() => onChange({ ...group, match: m })}
            >
              {m === 'all' ? 'All' : 'Any'}
            </button>
          ))}
        </div>
        <span>{depth === 0 ? 'of these rules' : 'of'}</span>
        {onRemove && (
          <button
            type="button"
            className="icon-btn sr-remove"
            onClick={onRemove}
            aria-label="Remove group"
          >
            <IconTrash size={15} />
          </button>
        )}
      </div>

      {group.children.map((child, i) =>
        child.kind === 'group' ? (
          <RuleGroup
            key={child.id}
            group={child}
            depth={depth + 1}
            playlists={playlists}
            onChange={(g) => setChild(i, g)}
            onRemove={() => removeChild(i)}
          />
        ) : child.kind === 'raw' ? (
          <div key={child.id} className="sr-cond sr-cond--raw">
            <input
              className="sr-input sr-raw"
              value={child.json}
              onChange={(e) => setChild(i, { ...child, json: e.target.value })}
              spellCheck={false}
              aria-label="Custom rule JSON"
            />
            <button
              type="button"
              className="icon-btn sr-remove"
              onClick={() => removeChild(i)}
              aria-label="Remove rule"
            >
              <IconX size={15} />
            </button>
          </div>
        ) : (
          <Condition
            key={child.id}
            cond={child}
            playlists={playlists}
            onChange={(c) => setChild(i, c)}
            onRemove={group.children.length > 1 || depth > 0 ? () => removeChild(i) : undefined}
          />
        ),
      )}

      <div className="sr-group-actions">
        <button
          type="button"
          className="btn btn-ghost btn-sm"
          onClick={() => onChange({ ...group, children: [...group.children, newCond()] })}
        >
          <IconPlus size={14} /> Rule
        </button>
        {depth < MAX_DEPTH - 1 && (
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            onClick={() =>
              onChange({
                ...group,
                children: [...group.children, newGroup(group.match === 'all' ? 'any' : 'all')],
              })
            }
          >
            <IconPlus size={14} /> Group
          </button>
        )}
      </div>
    </div>
  )
}

function Condition({
  cond,
  playlists,
  onChange,
  onRemove,
}: {
  cond: CondNode
  playlists: Playlist[]
  onChange: (c: CondNode) => void
  onRemove?: () => void
}) {
  const def = FIELD_BY_ID.get(cond.field)
  const type = def?.type ?? 'string'
  const ops = OPERATORS_BY_TYPE[type]

  return (
    <div className="sr-cond">
      <select
        className="sr-input sr-field"
        value={cond.field}
        onChange={(e) => onChange(withField(cond, e.target.value))}
        aria-label="Field"
      >
        {FIELD_GROUPS.map((g) => (
          <optgroup key={g} label={g}>
            {FIELDS.filter((f) => f.group === g).map((f) => (
              <option key={f.id} value={f.id}>
                {f.label}
              </option>
            ))}
          </optgroup>
        ))}
      </select>

      {type === 'boolean' ? (
        <select
          className="sr-input sr-op"
          value={cond.value ? 'true' : 'false'}
          onChange={(e) => onChange({ ...cond, value: e.target.value === 'true' })}
          aria-label="Value"
        >
          <option value="true">is yes</option>
          <option value="false">is no</option>
        </select>
      ) : (
        <select
          className="sr-input sr-op"
          value={cond.op}
          onChange={(e) => onChange(withOp(cond, e.target.value))}
          aria-label="Operator"
        >
          {ops.map((op) => (
            <option key={op} value={op}>
              {OPERATOR_LABELS[op]}
            </option>
          ))}
        </select>
      )}

      <div className="sr-value">
        <ConditionValue cond={cond} playlists={playlists} onChange={onChange} />
      </div>

      {onRemove ? (
        <button type="button" className="icon-btn sr-remove" onClick={onRemove} aria-label="Remove rule">
          <IconX size={15} />
        </button>
      ) : (
        <span className="sr-remove" />
      )}
    </div>
  )
}

function ConditionValue({
  cond,
  playlists,
  onChange,
}: {
  cond: CondNode
  playlists: Playlist[]
  onChange: (c: CondNode) => void
}) {
  const def = FIELD_BY_ID.get(cond.field)
  const type = def?.type ?? 'string'
  const set = (value: unknown) => onChange({ ...cond, value })

  if (type === 'boolean' || cond.op === 'isPresent' || cond.op === 'isMissing') return null

  if (type === 'playlist') {
    return (
      <select
        className="sr-input"
        value={String(cond.value ?? '')}
        onChange={(e) => set(e.target.value)}
        aria-label="Playlist"
      >
        <option value="">Choose…</option>
        {playlists.map((p) => (
          <option key={p.id} value={p.id}>
            {p.name}
          </option>
        ))}
      </select>
    )
  }

  if (cond.op === 'inTheLast' || cond.op === 'notInTheLast') {
    return (
      <>
        <input
          className="sr-input sr-input--num"
          type="number"
          inputMode="numeric"
          min={1}
          value={Number(cond.value) || ''}
          onChange={(e) => set(Number(e.target.value))}
          aria-label="Days"
        />
        <span className="sr-unit">days</span>
      </>
    )
  }

  const inputType = type === 'date' ? 'date' : type === 'number' ? 'number' : 'text'
  const coerce = (v: string) => (type === 'number' ? (v === '' ? '' : Number(v)) : v)

  if (cond.op === 'inTheRange') {
    const [a, b] = Array.isArray(cond.value) ? cond.value : ['', '']
    return (
      <>
        <input
          className="sr-input sr-input--num"
          type={inputType}
          inputMode={type === 'number' ? 'decimal' : undefined}
          value={String(a ?? '')}
          onChange={(e) => set([coerce(e.target.value), b])}
          aria-label="From"
        />
        <span className="sr-unit">and</span>
        <input
          className="sr-input sr-input--num"
          type={inputType}
          inputMode={type === 'number' ? 'decimal' : undefined}
          value={String(b ?? '')}
          onChange={(e) => set([a, coerce(e.target.value)])}
          aria-label="To"
        />
      </>
    )
  }

  return (
    <>
      <input
        className={`sr-input ${type === 'number' ? 'sr-input--num' : ''}`}
        type={inputType}
        inputMode={type === 'number' ? 'decimal' : undefined}
        value={String(cond.value ?? '')}
        onChange={(e) => set(coerce(e.target.value))}
        placeholder={type === 'tag' || type === 'string' ? 'Value' : undefined}
        aria-label="Value"
      />
      {def?.unit && type === 'number' && <span className="sr-unit">{def.unit}</span>}
    </>
  )
}

function SortEditor({
  draft,
  onChange,
}: {
  draft: SmartDraft
  onChange: (fn: (d: SmartDraft) => SmartDraft) => void
}) {
  const mode = draft.random ? 'random' : draft.sort.length ? 'custom' : 'default'
  const setKey = (i: number, patch: Partial<SmartDraft['sort'][number]>) =>
    onChange((d) => ({ ...d, sort: d.sort.map((k, j) => (j === i ? { ...k, ...patch } : k)) }))

  return (
    <div className="sr-sort">
      <div className="sr-seg" role="group" aria-label="Order">
        <button
          type="button"
          className={mode === 'default' ? 'on' : ''}
          onClick={() => onChange((d) => ({ ...d, random: false, sort: [] }))}
        >
          Default
        </button>
        <button
          type="button"
          className={mode === 'random' ? 'on' : ''}
          onClick={() => onChange((d) => ({ ...d, random: true }))}
        >
          Random
        </button>
        <button
          type="button"
          className={mode === 'custom' ? 'on' : ''}
          onClick={() =>
            onChange((d) => ({
              ...d,
              random: false,
              sort: d.sort.length ? d.sort : [{ field: 'dateadded', desc: true }],
            }))
          }
        >
          Sorted by
        </button>
      </div>

      {mode === 'custom' &&
        draft.sort.map((k, i) => (
          <div key={i} className="sr-sort-row">
            <span className="sr-unit">{i === 0 ? 'by' : 'then'}</span>
            <select
              className="sr-input"
              value={k.field}
              onChange={(e) => setKey(i, { field: e.target.value })}
              aria-label="Sort field"
            >
              {!SORT_FIELDS.some((f) => f.id === k.field) && <option value={k.field}>{k.field}</option>}
              {SORT_FIELDS.map((f) => (
                <option key={f.id} value={f.id}>
                  {f.label}
                </option>
              ))}
            </select>
            <button
              type="button"
              className="btn btn-secondary btn-sm sr-dir"
              onClick={() => setKey(i, { desc: !k.desc })}
            >
              {k.desc ? 'High → low' : 'Low → high'}
            </button>
            <button
              type="button"
              className="icon-btn sr-remove"
              aria-label="Remove sort"
              onClick={() => onChange((d) => ({ ...d, sort: d.sort.filter((_, j) => j !== i) }))}
            >
              <IconX size={15} />
            </button>
          </div>
        ))}
      {mode === 'custom' && draft.sort.length < 4 && (
        <button
          type="button"
          className="btn btn-ghost btn-sm sr-add-sort"
          onClick={() =>
            onChange((d) => ({ ...d, sort: [...d.sort, { field: 'title', desc: false }] }))
          }
        >
          <IconPlus size={14} /> Then by…
        </button>
      )}
    </div>
  )
}
