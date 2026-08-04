/** A–Z jump bar for long library lists */
export function LetterIndex({
  letters,
  onJump,
}: {
  letters: string[]
  onJump: (letter: string) => void
}) {
  if (letters.length < 4) return null
  return (
    <div className="letter-index" aria-label="Jump to letter">
      {letters.map((L) => (
        <button
          key={L}
          type="button"
          className="letter-index-btn"
          onClick={() => onJump(L)}
        >
          {L}
        </button>
      ))}
    </div>
  )
}

export function firstLetter(name: string): string {
  const c = (name || '').trim().charAt(0).toUpperCase()
  if (c >= 'A' && c <= 'Z') return c
  return '#'
}
