import type { RateLimitStore } from 'ingenium'
import type { RedisClientLike } from './client.ts'
import { toRedisTtl } from './ttl.ts'

/**
 * Atomic fixed-window counter. INCR is atomic on its own; the `PEXPIRE`
 * piggybacks on the first hit so the window starts the moment the counter is
 * created. The trailing `PTTL` gives us the precise reset time without a
 * second round-trip and without trusting the caller's clock.
 *
 * A counter found without an expiry (PTTL -1) gets one now. That state isn't
 * reachable through this script, but a PERSIST, a restore, or another writer
 * can cause it, and such a counter only grows: the client would stay blocked
 * until somebody deletes the key by hand.
 *
 * The comment marker on line 1 is load-bearing for the in-memory fake used
 * by the test suite — see test/fake-client.ts. Real Redis ignores it.
 */
const HIT_SCRIPT = `-- INGENIUM_RATELIMIT_HIT v2
local current = redis.call('INCR', KEYS[1])
local ttl = -1
if current > 1 then
  ttl = redis.call('PTTL', KEYS[1])
end
if ttl < 0 then
  redis.call('PEXPIRE', KEYS[1], ARGV[1])
  ttl = tonumber(ARGV[1])
end
return {current, ttl}`

export interface RedisRateLimitStoreOptions {
  /** Connected Redis client. Caller owns lifecycle. */
  client: RedisClientLike
  /**
   * Key prefix for every entry. Default `'ingenium:rl:'`.
   *
   * Not needed to keep limiters apart: `rateLimit()` puts the limiter's `name`
   * (by default its window and limit) in front of every key it hands to a
   * store, so several limiters can share one Redis under the same prefix. Set
   * it to keep apps or environments apart that share a Redis.
   */
  prefix?: string
}

/**
 * Redis-backed {@link RateLimitStore}. Uses a single Lua call per hit so the
 * INCR + PEXPIRE + PTTL trio is atomic — no race where two replicas both see
 * `count == 1` and each set their own expiry, and no race where the counter
 * exists without a TTL because the expire happened in a separate round-trip
 * that lost.
 *
 * `resetAt` is computed from `PTTL` on the server side, so the value is
 * consistent across replicas even if their clocks drift. We add `Date.now()`
 * locally only to produce the absolute timestamp the rest of Ingenium
 * works with; a small clock skew there affects header reporting only, not
 * the actual rate-limit decision (which Redis owns).
 */
export class RedisRateLimitStore implements RateLimitStore {
  private readonly client: RedisClientLike
  private readonly prefix: string

  constructor(opts: RedisRateLimitStoreOptions) {
    this.client = opts.client
    this.prefix = opts.prefix ?? 'ingenium:rl:'
  }

  async hit(key: string, windowMs: number): Promise<{ count: number; resetAt: number }> {
    // A window that is already over still has to count the hit, so the smallest
    // valid expiry stands in for zero.
    const window = toRedisTtl(windowMs, 'RedisRateLimitStore: windowMs') ?? 1
    const result = await this.client.eval(HIT_SCRIPT, {
      keys: [this.prefix + key],
      arguments: [String(window)],
    })

    if (!Array.isArray(result) || result.length !== 2) {
      throw new Error(
        `RedisRateLimitStore: unexpected EVAL result shape: ${JSON.stringify(result)}`,
      )
    }
    // Clients can be configured to return integers as strings. A string count
    // would make `count > max` compare correctly but `count + 1` concatenate.
    const count = Number(result[0])
    const ttlMs = Number(result[1])
    return { count, resetAt: Date.now() + Math.max(0, ttlMs) }
  }

  async reset(key: string): Promise<void> {
    await this.client.del(this.prefix + key)
  }
}
