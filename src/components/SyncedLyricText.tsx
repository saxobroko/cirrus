import { memo, useMemo, type CSSProperties } from 'react'
import type { LyricLine } from '../lib/lyrics'
import {
  activeWordIndex,
  wordProgress,
  type LyricWord,
} from '../lib/lyric-words'
import { useSmoothPlaybackTime } from '../lib/smooth-playback'

type LyricTextMode = 'focus' | 'list' | 'peek'

/**
 * Renders a lyric line with optional word-by-word karaoke highlight.
 * Only the active line mounts the smooth clock (keeps the panel cheap).
 */
export const SyncedLyricText = memo(function SyncedLyricText({
  line,
  active,
  passed = false,
  offset = 0,
  mode = 'focus',
}: {
  line: LyricLine
  active: boolean
  passed?: boolean
  offset?: number
  mode?: LyricTextMode
}) {
  const words = line.words
  if (!words?.length) {
    return <span className="lyric-text-plain">{line.text}</span>
  }

  if (!active) {
    return (
      <span
        className={`lyric-words lyric-words--${mode} ${
          passed ? 'is-passed' : 'is-upcoming'
        }`}
      >
        {words.map((w, i) => (
          <WordSpan
            key={i}
            word={w}
            state={passed ? 'sung' : 'idle'}
            progress={passed ? 1 : 0}
          />
        ))}
      </span>
    )
  }

  return <ActiveWords words={words} offset={offset} mode={mode} />
})

const ActiveWords = memo(function ActiveWords({
  words,
  offset,
  mode,
}: {
  words: LyricWord[]
  offset: number
  mode: LyricTextMode
}) {
  const time = useSmoothPlaybackTime(true, offset)
  const { wordIdx, progress } = useMemo(() => {
    const t = Math.max(0, time - 0.08)
    const idx = activeWordIndex(words, t)
    if (idx < 0) return { wordIdx: -1, progress: 0 }
    return { wordIdx: idx, progress: wordProgress(words[idx]!, t) }
  }, [words, time])

  return (
    <span className={`lyric-words lyric-words--${mode} is-active`}>
      {words.map((w, i) => (
        <WordSpan
          key={i}
          word={w}
          progress={
            i < wordIdx ? 1 : i === wordIdx ? Math.min(1, progress) : 0
          }
          /* Snap to sung once nearly full so we never flash dim mid-fill */
          state={
            i < wordIdx || (i === wordIdx && progress >= 0.96)
              ? 'sung'
              : i === wordIdx
                ? 'current'
                : 'ahead'
          }
        />
      ))}
    </span>
  )
})

const WordSpan = memo(function WordSpan({
  word,
  state,
  progress,
}: {
  word: LyricWord
  state: 'sung' | 'current' | 'ahead' | 'idle'
  progress: number
}) {
  const pct = Math.round(progress * 100)
  return (
    <span
      className={`lyric-word is-${state}`}
      style={
        state === 'current'
          ? ({ ['--word-p']: `${pct}%` } as CSSProperties)
          : undefined
      }
    >
      {word.text}
    </span>
  )
})
