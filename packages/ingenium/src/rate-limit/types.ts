import type { IngeniumContext } from '../context/context.ts'

/**
 * Pluggable backing store for the rate-limit middleware. The default
 * in-memory implementation is sync internally but exposes a Promise-based
 * surface so a Redis (or other distributed) store can drop in unchanged.
 */
export interface RateLimitStore {
  /**
   * Record a hit for `key`. Returns the new count and the unix-millis
   * timestamp at which the current window expires.
   *
   * Implementations MUST roll the window over when `Date.now() >= resetAt`,
   * resetting the count to 1.
   */
  hit(key: string, windowMs: number): Promise<{ count: number; resetAt: number }>

  /** Clear the counter for `key`. Used by tests and by ops tooling. */
  reset(key: string): Promise<void>
}

/**
 * Options for {@link rateLimit}.
 */
export interface RateLimitOptions {
  /**
   * Window length in milliseconds. Default: `60_000` (one minute).
   *
   * Each key is allowed at most `max` requests per window. Counts reset
   * sharply at window boundaries (fixed-window algorithm). Must be a positive
   * finite number; anything else throws at construction.
   */
  windowMs?: number

  /** Max requests per `windowMs` per key, a positive integer. Default: `100`. */
  max?: number

  /**
   * Build the limiter key for a request. Default: the client address from
   * `ctx.ip`, with IPv6 addresses grouped by {@link RateLimitOptions.ipv6Subnet}.
   *
   * **Security**: the default never reads `X-Forwarded-For` by itself. `ctx.ip`
   * consults it only when the app's `trustProxy` says the peer is one of your
   * proxies. Behind a proxy you therefore MUST set `trustProxy`, or every client
   * shares the proxy's single bucket. A custom generator that reads a header
   * directly lets clients choose their own bucket. May be async.
   */
  keyGenerator?: (ctx: IngeniumContext) => string | Promise<string>

  /**
   * IPv6 prefix length the default key generator groups clients by. Default
   * `64`: that is the smallest block an ISP or host hands to one customer, so
   * limiting single addresses would let anyone rotate past the limit. Lower it
   * (e.g. `56`) to be stricter, or pass `128` to key on the exact address.
   */
  ipv6Subnet?: number

  /**
   * Skip rate-limiting for a given request. When this returns `true`, no
   * counter hit is recorded and no `X-RateLimit-*` headers are written. May be
   * async. Default: never skip.
   */
  skip?: (ctx: IngeniumContext) => boolean | Promise<boolean>

  /**
   * Backing store. Default: an in-process {@link MemoryStore}. Swap in a
   * shared store (Redis etc.) when running multiple replicas.
   */
  store?: RateLimitStore
}
