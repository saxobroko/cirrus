/**
 * Editable model for Navidrome smart-playlist criteria.
 *
 * Navidrome stores rules as `{ all|any: [ { <op>: { <field>: <value> } } | { all|any: [...] } ], sort, ... }`.
 * Anything the visual editor doesn't understand (custom tags, `path` playlist refs,
 * future operators) is kept as a raw JSON node so a round-trip never drops it.
 */
import type { SmartRules } from '../api/navidrome'

export type FieldType = 'string' | 'tag' | 'number' | 'boolean' | 'date' | 'playlist'

export interface FieldDef {
  id: string
  label: string
  type: FieldType
  group: string
  /** Unit shown after numeric inputs */
  unit?: string
  sortable?: boolean
}

export const FIELDS: FieldDef[] = [
  // Track
  { id: 'title', label: 'Title', type: 'string', group: 'Track', sortable: true },
  { id: 'artist', label: 'Artist', type: 'tag', group: 'Track', sortable: true },
  { id: 'albumartist', label: 'Album artist', type: 'tag', group: 'Track', sortable: true },
  { id: 'album', label: 'Album', type: 'string', group: 'Track', sortable: true },
  { id: 'genre', label: 'Genre', type: 'tag', group: 'Track', sortable: true },
  { id: 'composer', label: 'Composer', type: 'tag', group: 'Track' },
  { id: 'mood', label: 'Mood', type: 'tag', group: 'Track' },
  { id: 'year', label: 'Year', type: 'number', group: 'Track', sortable: true },
  { id: 'originalyear', label: 'Original year', type: 'number', group: 'Track', sortable: true },
  { id: 'tracknumber', label: 'Track number', type: 'number', group: 'Track', sortable: true },
  { id: 'discnumber', label: 'Disc number', type: 'number', group: 'Track', sortable: true },
  { id: 'duration', label: 'Duration', type: 'number', group: 'Track', unit: 'sec', sortable: true },
  { id: 'bpm', label: 'BPM', type: 'number', group: 'Track', sortable: true },
  { id: 'compilation', label: 'Compilation', type: 'boolean', group: 'Track' },
  { id: 'comment', label: 'Comment', type: 'string', group: 'Track' },
  { id: 'lyrics', label: 'Lyrics', type: 'string', group: 'Track' },
  { id: 'hascoverart', label: 'Has cover art', type: 'boolean', group: 'Track' },
  { id: 'explicitstatus', label: 'Explicit status', type: 'string', group: 'Track' },
  // Listening
  { id: 'loved', label: 'Loved', type: 'boolean', group: 'Listening' },
  { id: 'rating', label: 'Rating', type: 'number', group: 'Listening', unit: '★', sortable: true },
  { id: 'playcount', label: 'Play count', type: 'number', group: 'Listening', unit: 'plays', sortable: true },
  { id: 'lastplayed', label: 'Last played', type: 'date', group: 'Listening', sortable: true },
  { id: 'dateloved', label: 'Date loved', type: 'date', group: 'Listening', sortable: true },
  { id: 'daterated', label: 'Date rated', type: 'date', group: 'Listening', sortable: true },
  { id: 'averagerating', label: 'Average rating (all users)', type: 'number', group: 'Listening', sortable: true },
  // Library
  { id: 'dateadded', label: 'Date added', type: 'date', group: 'Library', sortable: true },
  { id: 'datemodified', label: 'Date modified', type: 'date', group: 'Library', sortable: true },
  { id: 'filepath', label: 'File path', type: 'string', group: 'Library' },
  { id: 'filetype', label: 'File type', type: 'string', group: 'Library', sortable: true },
  { id: 'bitrate', label: 'Bitrate', type: 'number', group: 'Library', unit: 'kbps', sortable: true },
  { id: 'bitdepth', label: 'Bit depth', type: 'number', group: 'Library', unit: 'bit', sortable: true },
  { id: 'samplerate', label: 'Sample rate', type: 'number', group: 'Library', unit: 'Hz', sortable: true },
  { id: 'channels', label: 'Channels', type: 'number', group: 'Library' },
  { id: 'size', label: 'File size', type: 'number', group: 'Library', unit: 'bytes', sortable: true },
  { id: 'missing', label: 'File missing', type: 'boolean', group: 'Library' },
  { id: 'library_id', label: 'Library ID', type: 'number', group: 'Library' },
  // Album
  { id: 'albumloved', label: 'Album loved', type: 'boolean', group: 'Album' },
  { id: 'albumrating', label: 'Album rating', type: 'number', group: 'Album', unit: '★', sortable: true },
  { id: 'albumplaycount', label: 'Album play count', type: 'number', group: 'Album', sortable: true },
  { id: 'albumlastplayed', label: 'Album last played', type: 'date', group: 'Album', sortable: true },
  { id: 'albumdateadded', label: 'Album date added', type: 'date', group: 'Album', sortable: true },
  { id: 'albumsongcount', label: 'Album track count', type: 'number', group: 'Album' },
  // Artist
  { id: 'artistloved', label: 'Artist loved', type: 'boolean', group: 'Artist' },
  { id: 'artistrating', label: 'Artist rating', type: 'number', group: 'Artist', unit: '★', sortable: true },
  { id: 'artistplaycount', label: 'Artist play count', type: 'number', group: 'Artist', sortable: true },
  { id: 'artistlastplayed', label: 'Artist last played', type: 'date', group: 'Artist', sortable: true },
  // Playlists
  { id: 'playlist', label: 'Playlist', type: 'playlist', group: 'Playlists' },
]

export const FIELD_BY_ID = new Map(FIELDS.map((f) => [f.id, f]))
export const FIELD_GROUPS = [...new Set(FIELDS.map((f) => f.group))]
export const SORT_FIELDS = FIELDS.filter((f) => f.sortable)

export const OPERATOR_LABELS: Record<string, string> = {
  is: 'is',
  isNot: 'is not',
  contains: 'contains',
  notContains: "doesn't contain",
  startsWith: 'starts with',
  endsWith: 'ends with',
  gt: 'more than',
  lt: 'less than',
  inTheRange: 'between',
  before: 'before',
  after: 'after',
  inTheLast: 'in the last',
  notInTheLast: 'not in the last',
  inPlaylist: 'is in',
  notInPlaylist: 'is not in',
  isPresent: 'has a value',
  isMissing: 'is empty',
}

export const OPERATORS_BY_TYPE: Record<FieldType, string[]> = {
  string: ['contains', 'notContains', 'is', 'isNot', 'startsWith', 'endsWith', 'isPresent', 'isMissing'],
  tag: ['is', 'isNot', 'contains', 'notContains', 'startsWith', 'endsWith', 'isPresent', 'isMissing'],
  number: ['is', 'isNot', 'gt', 'lt', 'inTheRange'],
  boolean: ['is'],
  date: ['inTheLast', 'notInTheLast', 'before', 'after', 'inTheRange'],
  playlist: ['inPlaylist', 'notInPlaylist'],
}

const ALL_OPS = new Set(Object.keys(OPERATOR_LABELS))

let nextId = 0
const uid = () => `r${++nextId}`

export interface CondNode {
  kind: 'cond'
  id: string
  field: string
  op: string
  /** string | number | boolean | [a, b] — shape depends on op */
  value: unknown
}

export interface GroupNode {
  kind: 'group'
  id: string
  match: 'all' | 'any'
  children: RuleNode[]
}

export interface RawNode {
  kind: 'raw'
  id: string
  json: string
}

export type RuleNode = CondNode | GroupNode | RawNode

export interface SortKey {
  field: string
  desc: boolean
}

export interface SmartDraft {
  root: GroupNode
  /** Empty = Navidrome default order */
  sort: SortKey[]
  random: boolean
  limitMode: 'none' | 'count' | 'percent'
  limit: number
  refreshDelay: string
}

export function today(): string {
  return new Date().toISOString().slice(0, 10)
}

export function defaultValue(field: string, op: string): unknown {
  const type = FIELD_BY_ID.get(field)?.type ?? 'string'
  if (op === 'isPresent' || op === 'isMissing') return true
  if (op === 'inTheLast' || op === 'notInTheLast') return 30
  if (op === 'before' || op === 'after') return today()
  if (op === 'inTheRange') return type === 'date' ? [today(), today()] : [1990, 1999]
  if (type === 'boolean') return true
  if (type === 'number') return field === 'rating' ? 4 : 0
  return ''
}

export function newCond(field = 'loved'): CondNode {
  const type = FIELD_BY_ID.get(field)?.type ?? 'string'
  const op = OPERATORS_BY_TYPE[type][0]
  return { kind: 'cond', id: uid(), field, op, value: defaultValue(field, op) }
}

export function newGroup(match: 'all' | 'any' = 'any'): GroupNode {
  return { kind: 'group', id: uid(), match, children: [newCond()] }
}

/** Switch a condition to another field, keeping the operator when it still applies */
export function withField(c: CondNode, field: string): CondNode {
  const type = FIELD_BY_ID.get(field)?.type ?? 'string'
  const ops = OPERATORS_BY_TYPE[type]
  const op = ops.includes(c.op) ? c.op : ops[0]
  const prevType = FIELD_BY_ID.get(c.field)?.type
  const value = op === c.op && prevType === type ? c.value : defaultValue(field, op)
  return { ...c, field, op, value }
}

export function withOp(c: CondNode, op: string): CondNode {
  return { ...c, op, value: defaultValue(c.field, op) }
}

// ── Parse ───────────────────────────────────────────────

function parseNode(raw: unknown): RuleNode {
  const rawNode = (): RawNode => ({ kind: 'raw', id: uid(), json: JSON.stringify(raw) })
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return rawNode()
  const keys = Object.keys(raw)
  if (keys.length !== 1) return rawNode()
  const op = keys[0]
  const arg = (raw as Record<string, unknown>)[op]
  if ((op === 'all' || op === 'any') && Array.isArray(arg)) {
    return { kind: 'group', id: uid(), match: op, children: arg.map(parseNode) }
  }
  if (!ALL_OPS.has(op) || !arg || typeof arg !== 'object' || Array.isArray(arg)) return rawNode()
  const inner = arg as Record<string, unknown>
  const innerKeys = Object.keys(inner)
  if (innerKeys.length !== 1) return rawNode()

  if (op === 'inPlaylist' || op === 'notInPlaylist') {
    if (typeof inner.id !== 'string') return rawNode()
    return { kind: 'cond', id: uid(), field: 'playlist', op, value: inner.id }
  }
  const field = innerKeys[0].toLowerCase()
  const def = FIELD_BY_ID.get(field)
  if (!def || !OPERATORS_BY_TYPE[def.type].includes(op === 'isNot' && def.type === 'boolean' ? 'is' : op)) {
    return rawNode()
  }
  let value = inner[innerKeys[0]]
  // "isNot loved true" reads better as "loved is false"
  if (def.type === 'boolean' && op === 'isNot') {
    return { kind: 'cond', id: uid(), field, op: 'is', value: !value }
  }
  if (op === 'inTheRange' && (!Array.isArray(value) || value.length !== 2)) return rawNode()
  if (def.type === 'number' && op !== 'inTheRange') value = Number(value)
  return { kind: 'cond', id: uid(), field, op, value }
}

function parseSort(sort: string | undefined, order: string | undefined): {
  keys: SortKey[]
  random: boolean
} {
  const s = (sort || '').trim()
  if (!s) return { keys: [], random: false }
  if (s.toLowerCase() === 'random') return { keys: [], random: true }
  const flip = order?.toLowerCase() === 'desc'
  const keys = s
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part) => {
      const desc = part.startsWith('-')
      const field = part.replace(/^[+-]/, '').toLowerCase()
      return { field, desc: flip ? !desc : desc }
    })
  return { keys, random: false }
}

export function parseRules(rules: SmartRules | null | undefined): SmartDraft {
  const match: 'all' | 'any' = rules?.any?.length ? 'any' : 'all'
  const list = (match === 'any' ? rules?.any : rules?.all) ?? []
  const { keys, random } = parseSort(rules?.sort, rules?.order)
  const limitMode = rules?.limitPercent ? 'percent' : rules?.limit ? 'count' : 'none'
  return {
    root: {
      kind: 'group',
      id: uid(),
      match,
      children: list.length ? list.map(parseNode) : [newCond()],
    },
    sort: keys,
    random,
    limitMode,
    limit: rules?.limitPercent || rules?.limit || 100,
    refreshDelay: rules?.refreshDelay || '',
  }
}

// ── Serialize ───────────────────────────────────────────

function condValue(c: CondNode): unknown {
  const type = FIELD_BY_ID.get(c.field)?.type ?? 'string'
  if (c.op === 'isPresent' || c.op === 'isMissing') return true
  if (c.op === 'inTheLast' || c.op === 'notInTheLast') return Math.max(1, Math.round(Number(c.value) || 1))
  if (c.op === 'inTheRange') {
    const [a, b] = Array.isArray(c.value) ? c.value : [c.value, c.value]
    return type === 'date' ? [String(a), String(b)] : [Number(a) || 0, Number(b) || 0]
  }
  if (type === 'boolean') return Boolean(c.value)
  if (type === 'number') return Number(c.value) || 0
  return String(c.value ?? '')
}

function serializeNode(n: RuleNode): unknown {
  if (n.kind === 'raw') {
    try {
      return JSON.parse(n.json)
    } catch {
      throw new Error(`Invalid JSON in custom rule: ${n.json.slice(0, 60)}`)
    }
  }
  if (n.kind === 'group') {
    if (!n.children.length) throw new Error('A rule group is empty — add a rule or remove it')
    return { [n.match]: n.children.map(serializeNode) }
  }
  if (n.field === 'playlist') {
    if (!n.value) throw new Error('Pick a playlist for the playlist rule')
    return { [n.op]: { id: String(n.value) } }
  }
  return { [n.op]: { [n.field]: condValue(n) } }
}

export function serializeDraft(d: SmartDraft): SmartRules {
  if (!d.root.children.length) throw new Error('Add at least one rule')
  const rules: SmartRules = { [d.root.match]: d.root.children.map(serializeNode) }
  if (d.random) {
    rules.sort = 'random'
  } else if (d.sort.length === 1) {
    // Single key keeps the sort/order form every Navidrome version understands
    rules.sort = d.sort[0].field
    rules.order = d.sort[0].desc ? 'desc' : 'asc'
  } else if (d.sort.length > 1) {
    rules.sort = d.sort.map((k) => `${k.desc ? '-' : ''}${k.field}`).join(',')
  }
  const limit = Math.max(1, Math.round(d.limit || 1))
  if (d.limitMode === 'count') rules.limit = limit
  if (d.limitMode === 'percent') rules.limitPercent = Math.min(100, limit)
  if (d.refreshDelay.trim()) rules.refreshDelay = d.refreshDelay.trim()
  return rules
}

/**
 * Sanitize model-produced SmartRules before save.
 * Round-trips through parse/serialize so unknown fields become raw nodes
 * and empty trees / bad limits are rejected with a clear error.
 */
export function validateAiSmartRules(raw: unknown): SmartRules {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Apple Intelligence returned no playlist rules — try again')
  }
  const obj = raw as Record<string, unknown>
  const hasAll = Array.isArray(obj.all) && obj.all.length > 0
  const hasAny = Array.isArray(obj.any) && obj.any.length > 0
  if (!hasAll && !hasAny) {
    throw new Error('Apple Intelligence returned empty rules — try again')
  }
  const draft = parseRules(obj as SmartRules)
  return serializeDraft(draft)
}

// ── Describe ────────────────────────────────────────────

function fmtValue(c: CondNode, playlistName: (id: string) => string | undefined): string {
  const def = FIELD_BY_ID.get(c.field)
  if (c.field === 'playlist') return `“${playlistName(String(c.value)) ?? 'another playlist'}”`
  if (c.op === 'inTheLast' || c.op === 'notInTheLast') {
    const n = Number(c.value)
    return `${n} day${n === 1 ? '' : 's'}`
  }
  if (c.op === 'inTheRange' && Array.isArray(c.value)) return `${c.value[0]} and ${c.value[1]}`
  if (typeof c.value === 'string') return def?.type === 'date' ? c.value : `“${c.value}”`
  const unit = def?.unit ? (def.unit === '★' ? '★' : ` ${def.unit}`) : ''
  return `${c.value}${unit}`
}

export function describeCond(c: CondNode, playlistName: (id: string) => string | undefined): string {
  const def = FIELD_BY_ID.get(c.field)
  const label = def?.label ?? c.field
  if (def?.type === 'boolean') return c.value ? label : `Not ${label.toLowerCase()}`
  if (c.op === 'isPresent' || c.op === 'isMissing') return `${label} ${OPERATOR_LABELS[c.op]}`
  if (c.field === 'playlist') return `${c.op === 'inPlaylist' ? 'In' : 'Not in'} ${fmtValue(c, playlistName)}`
  return `${label} ${OPERATOR_LABELS[c.op] ?? c.op} ${fmtValue(c, playlistName)}`
}

function describeNode(n: RuleNode, playlistName: (id: string) => string | undefined): string {
  if (n.kind === 'raw') return n.json
  if (n.kind === 'cond') return describeCond(n, playlistName)
  const joiner = n.match === 'all' ? ' and ' : ' or '
  return `(${n.children.map((c) => describeNode(c, playlistName)).join(joiner)})`
}

const REFRESH_LABELS: Record<string, string> = {
  '1h': 'hourly',
  '12h': 'twice a day',
  '1d': 'daily',
  '1w': 'weekly',
}

export function sortLabel(field: string): string {
  if (field === 'random') return 'Random'
  return FIELD_BY_ID.get(field)?.label ?? field
}

/** Human-readable rule summary for the playlist page */
export function describeRules(
  rules: SmartRules,
  playlistName: (id: string) => string | undefined = () => undefined,
): { match: 'all' | 'any'; conditions: string[]; extras: string[] } {
  const d = parseRules(rules)
  const conditions = d.root.children.map((n) => describeNode(n, playlistName))
  const extras: string[] = []
  if (d.random) extras.push('Random order')
  else if (d.sort.length) {
    extras.push(
      `Sorted by ${d.sort.map((k) => `${sortLabel(k.field).toLowerCase()} ${k.desc ? '↓' : '↑'}`).join(', ')}`,
    )
  }
  if (d.limitMode === 'count') extras.push(`Up to ${d.limit} songs`)
  if (d.limitMode === 'percent') extras.push(`${d.limit}% of matches`)
  if (d.refreshDelay) {
    extras.push(`Refreshes ${REFRESH_LABELS[d.refreshDelay] ?? `every ${d.refreshDelay}`}`)
  }
  return { match: d.root.match, conditions, extras }
}

// ── Templates ───────────────────────────────────────────

export interface SmartTemplate {
  id: string
  name: string
  blurb: string
  rules: SmartRules
}

export const SMART_TEMPLATES: SmartTemplate[] = [
  {
    id: 'recent',
    name: 'Recently played',
    blurb: 'Played in the last 30 days',
    rules: { all: [{ inTheLast: { lastplayed: 30 } }], sort: 'lastplayed', order: 'desc', limit: 100 },
  },
  {
    id: 'loved',
    name: 'Favourites',
    blurb: 'Every loved track, newest first',
    rules: { all: [{ is: { loved: true } }], sort: 'dateloved', order: 'desc' },
  },
  {
    id: 'forgotten',
    name: 'Forgotten favourites',
    blurb: "Loved, but not played in 3 months",
    rules: {
      all: [{ is: { loved: true } }, { notInTheLast: { lastplayed: 90 } }],
      sort: 'random',
      limit: 50,
    },
  },
  {
    id: 'daily',
    name: 'Daily mix',
    blurb: '30 recent plays, reshuffled once a day',
    rules: { all: [{ inTheLast: { lastplayed: 60 } }], sort: 'random', limit: 30, refreshDelay: '1d' },
  },
  {
    id: 'on-repeat',
    name: 'On repeat',
    blurb: 'Most played this month',
    rules: {
      all: [{ inTheLast: { lastplayed: 30 } }, { gt: { playcount: 5 } }],
      sort: 'playcount',
      order: 'desc',
      limit: 50,
    },
  },
  {
    id: 'top-rated',
    name: 'Top rated',
    blurb: '4★ and up, or loved',
    rules: {
      all: [{ any: [{ gt: { rating: 3 } }, { is: { loved: true } }] }],
      sort: '-rating,-playcount',
      limit: 200,
    },
  },
  {
    id: 'added',
    name: 'Recently added albums',
    blurb: 'Last 30 days, in album order',
    rules: {
      all: [{ inTheLast: { albumdateadded: 30 } }],
      sort: '-albumdateadded,album,discnumber,tracknumber',
    },
  },
  {
    id: 'unplayed',
    name: 'Never played',
    blurb: '100 random tracks you haven’t heard yet',
    rules: { all: [{ is: { playcount: 0 } }], sort: 'random', limit: 100 },
  },
  {
    id: 'decade',
    name: '90s',
    blurb: 'Released 1990–1999',
    rules: { all: [{ inTheRange: { year: [1990, 1999] } }], sort: 'random', limit: 100 },
  },
  {
    id: 'lossless',
    name: 'Lossless',
    blurb: 'FLAC files only',
    rules: { all: [{ is: { filetype: 'flac' } }], sort: 'random', limit: 200 },
  },
]
