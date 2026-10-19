# Style notes: bringing the app in line with Now Playing

The four screens that feel most "finished" — Now Playing, the remote view, the lyrics page and the
nothing-playing screen — share one visual language. The library, detail pages, home and settings
mostly predate it. These notes describe that language and where the rest of the app drifts from it.

**Implemented (phone layout):** neutral tokens and `.kicker`, white primary buttons, album /
playlist / artist / For You headers (cover wash, large cover, centred stack, one round action
row with ⋮), track rows without the table header, glass Home tiles, Settings (centred profile,
kicker-headed glass groups, white toggles, display name auto-saves, tab bar sheet), and the
Downloads empty state. The CSS lives in the "MATTE LANGUAGE" block at the end of `App.css`.
Still open: desktop glass layout, scroll-revealed filter field, registering `--tint-h`.

## The language (what the good screens do)

- **Full-bleed matte wash, not boxes.** Content floats directly on a single colour taken from the
  cover (`--np-wash`) or on near-black (`#0b0b0d`). There are almost no bordered panels; separation
  comes from spacing and type weight.
- **Neutral white-alpha palette.** Secondary text is `rgba(255,255,255,0.55)`, tertiary `0.4–0.45`,
  surfaces `rgba(255,255,255,0.06–0.11)`, hairlines `0.08`. The global tokens (`--bg-panel #0e1220`,
  `--text-muted #8f97ad`) are blue-tinted and read as a different app next to Now Playing.
- **Type with real contrast.** Thin display weights (the 200-weight clock) next to 600–700 titles;
  tiny uppercase kickers (≈0.7rem, 0.1–0.14em tracking, muted) above large headings. Times use
  `tabular-nums`.
- **One focal point, centred.** A large square cover or clock, then title / artist / meta stacked
  and centred, then actions. Generous vertical rhythm.
- **Restrained colour.** The primary control is a white circle with a dark glyph (Now Playing play
  button). Accent colour only marks state (repeat on, active device, progress fill).
- **Glass round secondary controls.** `.glass-round`: 40–44pt frosted circles with white icons.
- **Motion that explains change.** Rise-in with a short stagger (14px, scale 0.985, 0.6–0.7s,
  `cubic-bezier(0.2, 0.8, 0.2, 1)`), crossfades between states, cover tint transitioning via the
  registered `--np-wash` property, chrome that fades away when idle.
- **Ambient background.** Blurred cover or slow drifting glow instead of flat fills.

## Where the rest of the app drifts

### Home
- Shortcut tiles (Albums / Artists / Playlists / Liked / Downloads) are saturated accent blocks with
  borders and glow; they dominate the screen. Use glass tiles (`surface 0.06` + hairline, white
  icons) so cover art carries the colour.
- Play / shuffle pills next to section headings use the accent fill; switch to the white primary +
  glass secondary pairing.
- "Jump back in" and "For you" cards are close to the remote's device cards — align them exactly
  (48px cover, 14px radius, two-line text, muted 0.55 secondary) and reuse one component.

### Album / playlist / For You / artist detail
- Header alignment is mixed: the "ALBUM" kicker is left-aligned while title and meta are centred.
  Centre the kicker too (with letter-spacing compensation, see below).
- The cover is small (~45% width). Now Playing proves a large cover works on this phone; use
  ~65–70vw with the same radius and shadow.
- Background is a faint corner glow over black. Use the Now Playing wash: cover colour at the top
  fading to near-black behind the track list.
- Action buttons wrap onto two rows (Play / Shuffle / Queue, then Play next / Downloaded) and mix a
  glowing accent pill with outline pills. Replace with one row: large white Play circle, glass-round
  Shuffle, Download, Queue, and a ⋮ for the rest (Play next etc. move to the action sheet).
- Play button colour changes per page (blue on albums, purple on For You, gold on home) because
  each picks up the dynamic accent. A white primary is stable everywhere.

### Track lists (mobile)
- The `#  TITLE  TIME` table header is a desktop idiom. Drop it on phones and style rows like the
  remote's "Up next" list: number or small cover, two-line title/artist, muted duration, single
  trailing ⋮. Heart can live in the sheet / swipe action to cut per-row icons from three to one.
- The filter field is a heavy filled box; make it a subtle glass field that appears on scroll-up.

### Settings ("You")
- Grouped cards are fine structurally, but use neutral glass surfaces instead of tinted panels, and
  the same uppercase kicker style as the remote (currently larger, with icons).
- The gold glowing "Save profile" button → white primary or auto-save.
- Long rows of selects (bottom-nav slots) could become a sheet with a live preview of the tab bar.

### Library tabs (Albums / Artists / Playlists / Genres)
- Pill tabs and alphabet strip are close already; tone the active pill down from solid white to
  `surface 0.16` + white text so it matches glass controls, and use the kicker style for counts.

### Empty, loading and offline states
- Downloads-empty, search-empty, offline and first-launch screens should reuse the nothing-playing
  pattern: one large light-weight line, a short headline, a balanced one-sentence hint, optional
  action cards. Same rise-in stagger.

### Desktop
- The remote desk layout (glass side panels over a blurred cover background) is a better model for
  the desktop app than the current sidebar + flat panels: same columns, but surfaces become glass
  over the playing cover.

## Shared rules worth codifying

- **Tokens:** add neutral `--surface-1/2/3`, `--hairline`, `--text-2/3` (white-alpha) and migrate
  pages off the blue-tinted panel colours gradually.
- **Kicker class:** one `.kicker` (0.7rem, 600, 0.1em tracking, uppercase, `--text-3`) instead of
  per-page variants.
- **Optical centring:** centred uppercase text with tracking gets `padding-left` equal to its
  `letter-spacing`; centred copy gets `text-wrap: balance`; times get `tabular-nums`.
- **Primary/secondary buttons:** white circle/pill primary, `.glass-round` secondary, accent only
  for on-state.
- **Motion tokens:** promote the remote's rise-in / sink-out / crossfade keyframes to shared
  utilities and use them for page entry and state swaps; register `--tint-h` (like `--np-wash`) so
  the dynamic cover theme cross-fades instead of snapping.
- **Verification:** the `tmp/remote-harness` approach (real component, mocked API, headless Chrome
  screenshots + DOM centre measurements) generalises well to other screens for alignment checks.
