import type { IngeniumContext } from '../context/context.ts'
import type { IngeniumMiddleware } from '../middleware/types.ts'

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
   *
   * Addresses that stand for one IPv4 host are keyed on that IPv4 address
   * whatever this is set to: IPv4-mapped (`::ffff:a.b.c.d`), the NAT64
   * well-known prefix `64:ff9b::/96`, and 6to4 (`2002::/16`). Behind a NAT64
   * translator with a prefix of your own, all IPv4 clients still share one
   * /64: supply a `keyGenerator` that reads the address out of it.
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

  /**
   * Names this limiter's counters inside a `store` you pass in. Default: one
   * derived from `windowMs` and `max`.
   *
   * Two limiters on one store, or on two stores backed by the same Redis, used
   * to count into the same key: a strict login limit was replaced by the loose
   * global one, and ordinary page views locked users out of login. With the
   * default, limiters with different settings no longer meet. Give each a
   * `name` when two share a store AND have the same `windowMs` and `max`, and
   * keep it the same on every replica. Not used with the built-in store, which
   * every limiter has to itself.
   */
  name?: string
}

/**
 * What {@link rateLimit} returns: the middleware, plus a way to clear one
 * client's counter (after a successful login, say). Use it instead of
 * `store.reset()`, which does not know the limiter's `name`.
 */
export interface RateLimitMiddleware extends IngeniumMiddleware {
  /**
   * Clear one client's counter. Pass the request context, which is run through
   * the limiter's `keyGenerator`, or a key exactly as that generator returns it.
   */
  reset(target: IngeniumContext | string): Promise<void>
}
