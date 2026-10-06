/**
 * Sub-second position for renderers that only report whole seconds (UPnP
 * RelTime is `H:MM:SS`). Polled once a second at a fixed phase, the reported
 * second can trail the audio by anything up to 1s, differently every track.
 *
 * Each poll bounds the track origin — the wall-clock ms at which RelTime was
 * 0: `floor(position) === rel` held somewhere between send and receive, so
 * origin ∈ [sentAt - (rel + 1)s, receivedAt - rel·s]. Bounds from successive
 * polls are intersected; an empty intersection means the playhead jumped
 * (seek, stall, track change) and the latest poll starts a fresh estimate.
 *
 * Polls are also scheduled to land where the next whole second should tick
 * over if the origin were mid-interval, so each one halves the uncertainty.
 */

/** Below this the estimate is limited by request round trips, not phase */
const LOCKED_MS = 20

export class TickPhase {
  private lo = -Infinity
  private hi = Infinity

  observe(rel: number, sentAt: number, receivedAt: number) {
    const lo = sentAt - (rel + 1) * 1000
    const hi = receivedAt - rel * 1000
    const nlo = Math.max(this.lo, lo)
    const nhi = Math.min(this.hi, hi)
    if (nlo > nhi) {
      this.lo = lo
      this.hi = hi
    } else {
      this.lo = nlo
      this.hi = nhi
    }
  }

  reset() {
    this.lo = -Infinity
    this.hi = Infinity
  }

  /** Seconds since the origin at `at`, or null before any poll */
  positionAt(at: number): number | null {
    if (!Number.isFinite(this.lo)) return null
    return (at - (this.lo + this.hi) / 2) / 1000
  }

  /** Delay until the next poll — roughly `base`, nudged to split the interval */
  nextPollDelay(now: number, base: number): number {
    if (!Number.isFinite(this.lo) || this.hi - this.lo < LOCKED_MS) return base
    const mid = (this.lo + this.hi) / 2
    const target = mid + Math.ceil((now + base * 0.6 - mid) / 1000) * 1000
    return Math.max(0, target - now)
  }
}
