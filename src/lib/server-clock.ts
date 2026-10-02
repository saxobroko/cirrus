/**
 * Estimate of this device's clock offset to the Cirrus server, so presence
 * timestamps from different devices can be compared on one clock.
 *
 * Each round trip bounds the offset: the server read its clock somewhere
 * between send and receive, so the true offset lies in
 * [serverNow - receivedAt, serverNow - sentAt] however lopsided the two legs
 * were. Bounds from several samples are intersected and the value closest to
 * zero is used — NTP-synced clocks usually agree better than a round trip can
 * measure (iOS CapacitorHttp responses in particular sit in the JS bridge),
 * so only correct what the bounds prove.
 */

type Sample = { lo: number; hi: number; at: number }

const MAX_SAMPLES = 16
const MAX_AGE_MS = 10 * 60_000

let samples: Sample[] = []

export function recordServerTimeSample(
  sentAt: number,
  receivedAt: number,
  serverNow: number,
) {
  const rtt = receivedAt - sentAt
  if (!Number.isFinite(serverNow) || rtt < 0 || rtt > 10_000) return
  samples.push({ lo: serverNow - receivedAt, hi: serverNow - sentAt, at: receivedAt })
  const cutoff = receivedAt - MAX_AGE_MS
  samples = samples.filter((s) => s.at >= cutoff).slice(-MAX_SAMPLES)
}

/** Milliseconds to add to `Date.now()` to get server time, or null before any sample. */
export function serverClockOffset(): number | null {
  if (!samples.length) return null
  let lo = -Infinity
  let hi = Infinity
  for (const s of samples) {
    lo = Math.max(lo, s.lo)
    hi = Math.min(hi, s.hi)
  }
  if (lo > hi) {
    // A clock was stepped — older bounds no longer apply
    samples = samples.slice(-1)
    lo = samples[0].lo
    hi = samples[0].hi
  }
  return Math.min(hi, Math.max(lo, 0))
}

export function serverNow(): number {
  return Date.now() + (serverClockOffset() ?? 0)
}
