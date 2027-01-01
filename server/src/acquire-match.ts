const AUDIO_EXT = new Set(['flac', 'mp3', 'm4a', 'aac', 'ogg', 'opus', 'wav'])

export type SlskdFile = {
  filename: string
  size?: number
  bitRate?: number
  sampleRate?: number
  bitDepth?: number
}

export function fileExt(name: string): string {
  const base = name.split(/[/\\]/).pop() || name
  const dot = base.lastIndexOf('.')
  return dot >= 0 ? base.slice(dot + 1).toLowerCase() : ''
}

export function fileStem(name: string): string {
  const base = name.split(/[/\\]/).pop() || name
  return base.replace(/\.[^.]+$/, '')
}

export function isAudioFile(name: string): boolean {
  return AUDIO_EXT.has(fileExt(name))
}

export function sequenceRatio(a: string, b: string): number {
  if (a === b) return 1
  if (!a.length || !b.length) return 0
  const prev = new Array<number>(b.length + 1).fill(0)
  for (let i = 1; i <= a.length; i++) {
    let diag = 0
    for (let j = 1; j <= b.length; j++) {
      const tmp = prev[j]!
      prev[j] = a[i - 1] === b[j - 1] ? diag + 1 : Math.max(prev[j]!, prev[j - 1]!)
      diag = tmp
    }
  }
  return (2 * prev[b.length]!) / (a.length + b.length)
}

function stripLead(separator: string, lidarrName: string, slskdName: string): string {
  if (!separator) return slskdName
  const keep = lidarrName.split(separator).length
  return slskdName.split(separator).slice(-keep).join(separator)
}

export function filenameRatio(lidarrName: string, slskdName: string): number {
  let ratio = sequenceRatio(lidarrName, slskdName)
  if (ratio >= 0.8) return ratio
  for (const sep of [' ', '_']) {
    ratio = Math.max(ratio, sequenceRatio(lidarrName, stripLead(sep, lidarrName, slskdName)))
  }
  return ratio
}

export function folderAudioKind(files: SlskdFile[]): { count: number; ext: string } {
  let ext = ''
  let count = 0
  for (const file of files) {
    const next = fileExt(file.filename)
    if (!AUDIO_EXT.has(next)) continue
    if (!ext) ext = next
    else if (ext !== next) return { count: 0, ext: '' }
    count++
  }
  return { count, ext }
}

export function albumFilesMatch(
  trackTitles: string[],
  files: SlskdFile[],
  albumTitle: string,
  minRatio = 0.8,
): boolean {
  const audio = files.filter((f) => isAudioFile(f.filename))
  if (audio.length !== trackTitles.length || !trackTitles.length) return false
  const used = new Set<number>()
  for (const title of trackTitles) {
    const want = `${title}.flac`
    let best = -1
    let bestRatio = 0
    for (let i = 0; i < audio.length; i++) {
      if (used.has(i)) continue
      const raw = audio[i]!.filename
      const named = `${fileStem(raw)}.${fileExt(raw)}`
      let ratio = filenameRatio(want, named)
      ratio = Math.max(ratio, filenameRatio(`${albumTitle} ${want}`, named))
      if (ratio > bestRatio) {
        bestRatio = ratio
        best = i
      }
    }
    if (best < 0 || bestRatio < minRatio) return false
    used.add(best)
  }
  return used.size === trackTitles.length
}

export function titleVariants(title: string): string[] {
  const out: string[] = []
  const bare = title.replace(/\s*[([][^)\]]*[)\]]/g, '').trim()
  if (bare && bare !== title) out.push(bare)
  const base = bare || title
  const undotted = base.replace(/(?<=\w)\.(?=\w|\s|$)/g, '').trim()
  if (undotted && undotted !== base) out.push(undotted)
  const first = base.split(/\s+[-:–—]\s+/)[0]?.trim() || ''
  if (first && first !== base && first.length > 2) out.push(first)
  return [...new Set(out)]
}

export function soulseekQuery(text: string): string {
  return text
    .normalize('NFKC')
    .replace(/[‐‑‒–—]/g, '-')
    .replace(/[’‘]/g, "'")
    .replace(/[“”]/g, '')
    .replace(/[&()[\]:/,#%*!?]/g, ' ')
    .split(/\s+/)
    .filter((w) => w && w !== '-' && (w.length > 1 || /[a-z0-9]/i.test(w)))
    .join(' ')
}

export function sanitizeFolderName(name: string): string {
  return name.replace(/[<>:."/\\|?*]/g, '').trim()
}
