/**
 * Largest delay Node's timers accept. Anything above it is replaced with 1 ms
 * (plus a warning), so "every 30 days" would become a busy loop.
 */
export const MAX_TIMER_MS = 2 ** 31 - 1

const MIN_SWEEP_MS = 1_000
const MAX_SWEEP_MS = 60_000

/**
 * How often an expiring in-memory store should sweep, given one entry's TTL.
 * Expiry is always enforced on read, so the sweep only reclaims memory and its
 * period is free to be bounded: a 24 h TTL must not mean garbage sits for a
 * day, and a 5 ms TTL must not mean 200 full scans a second.
 */
export function sweepIntervalFor(ttlMs: number): number {
  return Math.min(MAX_SWEEP_MS, Math.max(MIN_SWEEP_MS, ttlMs))
}
