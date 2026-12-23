/**
 * Redis takes expiries as positive integers and answers anything else with an
 * error, so a computed TTL such as `days / 3 * 86400` would fail the request
 * that triggered the write.
 *
 * Rounds up (never expire early). Returns `null` for a TTL that is already
 * over, which the caller should treat as "remove the key", matching what the
 * in-memory stores do. Throws on NaN and infinities: guessing a lifetime for
 * a session or a rate-limit window is worse than failing loudly.
 */
export function toRedisTtl(ttl: number, label: string): number | null {
  if (typeof ttl !== 'number' || !Number.isFinite(ttl)) {
    throw new RangeError(`${label} must be a finite number, got ${String(ttl)}`)
  }
  if (ttl <= 0) return null
  return Math.min(Number.MAX_SAFE_INTEGER, Math.ceil(ttl))
}
