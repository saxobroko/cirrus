/** Keep the active lyric fully on-screen in the karaoke rail (upper-third bias). */
export function scrollActiveLyricIntoView(
  parent: HTMLElement,
  el: HTMLElement,
  opts?: {
    /** Where the line midpoint should sit (0–1 of viewport). Default 0.32 */
    targetFrac?: number
    /** Inset from top/bottom that must stay clear of the line. */
    edgeFrac?: number
  },
): void {
  const targetFrac = opts?.targetFrac ?? 0.32
  const edgeFrac = opts?.edgeFrac ?? 0.06
  const parentRect = parent.getBoundingClientRect()
  const elRect = el.getBoundingClientRect()
  const elTop =
    parent.scrollTop + (elRect.top - parentRect.top)
  const elHeight = elRect.height
  const elMid = elTop + elHeight / 2
  const viewH = parent.clientHeight
  const maxScroll = Math.max(0, parent.scrollHeight - viewH)

  let top = elMid - viewH * targetFrac
  // Ensure the full line stays inside the safe band after scrolling.
  const safeTop = viewH * edgeFrac
  const safeBottom = viewH * (1 - edgeFrac)
  if (elHeight < safeBottom - safeTop) {
    const lineTopAfter = elTop - top
    const lineBottomAfter = lineTopAfter + elHeight
    if (lineTopAfter < safeTop) top -= safeTop - lineTopAfter
    if (lineBottomAfter > safeBottom) top += lineBottomAfter - safeBottom
  }

  parent.scrollTo({
    top: Math.max(0, Math.min(maxScroll, top)),
    behavior: 'auto',
  })
}
