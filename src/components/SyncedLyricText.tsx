import { memo, useMemo } from 'react'
import type { LyricLine } from '../lib/lyrics'
import { activeWordIndex, type LyricWord } from '../lib/lyric-words'
import { useSmoothPlaybackTime } from '../lib/smooth-playback'

type LyricTextMode = 'focus' | 'list' | 'peek'

/**
 * Renders a lyric line with optional word-by-word highlight.
 * Solid colors only — progressive `background-clip: text` fill draws a
 * purple fringe on WebKit against the cover wash (stage + NP lyrics).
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
          <WordSpan key={i} word={w} state={passed ? 'sung' : 'idle'} />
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
  const wordIdx = useMemo(() => {
    const t = Math.max(0, time - 0.08)
    return activeWordIndex(words, t)
  }, [words, time])

  return (
    <span className={`lyric-words lyric-words--${mode} is-active`}>
      {words.map((w, i) => (
        <WordSpan
          key={i}
          word={w}
          state={i < wordIdx ? 'sung' : i === wordIdx ? 'current' : 'ahead'}
        />
      ))}
    </span>
  )
})

const WordSpan = memo(function WordSpan({
  word,
  state,
}: {
  word: LyricWord
  state: 'sung' | 'current' | 'ahead' | 'idle'
}) {
  return <span className={`lyric-word is-${state}`}>{word.text}</span>
})
