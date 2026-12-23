import { createHash } from 'node:crypto'
import type { IngeniumContext } from '../context/context.ts'
import type { IngeniumMiddleware } from '../middleware/types.ts'
import { MemoryStore } from './store.ts'
import type { RateLimitOptions } from './types.ts'
import { ipNetworkKey } from '../util/ip.ts'

const IS_DEV = process.env.NODE_ENV !== 'production'

/**
 * Warn once per process when a limiter falls back to the in-process store.
 * The default `MemoryStore` keeps counters per-process: behind a load balancer
 * each replica enforces its own window, so the effective limit is `max ×
 * replicas` and bursts fragment across pods. We nudge rather than change the
 * default so single-replica apps and tests keep zero-config behavior.
 */
let warnedDefaultStore = false

/**
 * Longest key handed to the store verbatim. A custom `keyGenerator` often
 * returns a request header, and headers can be 16 KB: across the store's 100k
 * entries that is more than a gigabyte of attacker-chosen strings.
 */
const MAX_KEY_LENGTH = 256

/**
 * Default key generator — buckets by client IP.
 *
 * WHY `ctx.ip` and not the raw `x-forwarded-for` / `x-real-ip` headers:
 * those headers are entirely client-controlled. A client can forge an
 * arbitrary `X-Forwarded-For` to (a) evade the limit by rotating a fake
 * first hop on every request, or (b) frame a victim by pinning their real
 * IP into the throttle bucket. `ctx.ip` respects the app's configured trust
 * boundary — it only walks the XFF chain when `trustProxy` is set (i.e. when
 * the operator has asserted an upstream proxy it controls), and otherwise
 * returns the immediate socket peer. Trusting the header directly would make
 * the limiter trivially bypassable on any internet-facing deployment.
 */
function defaultKeyGenerator(ctx: IngeniumContext, ipv6Subnet: number): string {
  const ip = ctx.ip
  return ip && ip.length > 0 ? ipNetworkKey(ip, ipv6Subnet) : 'unknown'
}

/**
 * Fixed-window rate-limiting middleware. Each key is allowed at most `max`
 * requests per `windowMs`. Over-limit requests get a `429 Too Many
 * Requests` response with `Retry-After` and a JSON body.
 *
 * Every passing response carries `X-RateLimit-Limit`,
 * `X-RateLimit-Remaining`, and `X-RateLimit-Reset` (unix seconds).
 *
 * @example
 *   app.use(rateLimit({ max: 100, windowMs: 60_000 }))
 *   app.use('/auth', rateLimit({ max: 5, windowMs: 60_000 }))
 */
export function rateLimit(opts: RateLimitOptions = {}): IngeniumMiddleware {
  const windowMs = opts.windowMs ?? 60_000
  const max = opts.max ?? 100
  const ipv6Subnet = opts.ipv6Subnet ?? 64
  const keyGenerator =
    opts.keyGenerator ?? ((ctx: IngeniumContext) => defaultKeyGenerator(ctx, ipv6Subnet))
  const skip = opts.skip
  const store = opts.store ?? new MemoryStore()

  // Checked by type, not just sign: `count > NaN` is always false, so a limit
  // read from a missing env var would never trigger, and a string `windowMs`
  // concatenates with the clock and never expires.
  if (!Number.isFinite(windowMs) || windowMs <= 0) {
    throw new Error(`rateLimit: windowMs must be > 0 and finite, got ${String(windowMs)}`)
  }
  if (!Number.isSafeInteger(max) || max <= 0) {
    throw new Error(
      `rateLimit: max must be > 0 and an integer, got ${String(max)} (use \`skip\` to turn the limit off)`,
    )
  }
  if (!Number.isInteger(ipv6Subnet) || ipv6Subnet < 1 || ipv6Subnet > 128) {
    throw new Error(`rateLimit: ipv6Subnet must be an integer from 1 to 128, got ${String(ipv6Subnet)}`)
  }

  if (IS_DEV && opts.store === undefined && !warnedDefaultStore) {
    warnedDefaultStore = true
    try {
      process.emitWarning(
        'rateLimit() is using the in-process MemoryStore: counters are per-process, so behind multiple replicas each instance keeps its own window (effective limit ≈ max × replicas) and bursts fragment across pods. For multi-instance deployments pass a shared store (e.g. the Redis store from the ingenium-redis package).',
        { type: 'IngeniumRateLimitMemoryStoreWarning' },
      )
    } catch {
      // process.emitWarning can throw in unusual runtimes (workers); swallow.
    }
  }

  return async (ctx, next) => {
    // Both callbacks are awaited because an un-awaited Promise fails open: it is
    // truthy (every request skipped) and unique (every request its own key).
    if (skip && (await skip(ctx))) {
      return next()
    }

    const generated = keyGenerator(ctx)
    let key = typeof generated === 'string' ? generated : await generated
    if (typeof key === 'string' && key.length > MAX_KEY_LENGTH) {
      key = `sha256:${createHash('sha256').update(key).digest('base64url')}`
    }
    const { count, resetAt } = await store.hit(key, windowMs)

    const remaining = Math.max(0, max - count)
    const resetSeconds = Math.ceil(resetAt / 1000)

    ctx.set('x-ratelimit-limit', String(max))
    ctx.set('x-ratelimit-remaining', String(remaining))
    ctx.set('x-ratelimit-reset', String(resetSeconds))

    if (count > max) {
      const retryAfter = Math.max(1, Math.ceil((resetAt - Date.now()) / 1000))
      ctx.set('retry-after', String(retryAfter))
      ctx.json(
        {
          error: 'Too Many Requests',
          code: 'RATE_LIMITED',
          retryAfter,
        },
        429,
      )
      return
    }

    return next()
  }
}
