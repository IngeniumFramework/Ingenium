import type { Buffer } from 'node:buffer'
import type { IngeniumContext } from '../context/context.ts'
import type { HttpMethod } from '../router/types.ts'

/**
 * A frozen snapshot of an outgoing response. Captured AFTER the handler
 * runs and stored in the idempotency cache for replay on retry.
 *
 * `body` is `null` only for empty responses (e.g. 204).
 */
export interface CachedResponse {
  /** HTTP status code from the original response. */
  statusCode: number
  /**
   * Plain header bag (lowercased keys): the headers the wrapped handler set.
   * Entries whose name starts with `:` are bookkeeping for the middleware (the
   * request fingerprint). They are never sent, but a store must keep them.
   */
  headers: Record<string, string | string[]>
  /** Serialized body. `null` when the original response had no body. */
  body: string | Buffer | null
}

/**
 * Pluggable storage for the idempotency cache. Default impl is in-memory;
 * swap for Redis/etc. when running multiple replicas.
 */
export interface IdempotencyStore {
  /** Returns the cached response for `key` or `null` if missing/expired. */
  get(key: string): Promise<CachedResponse | null>
  /** Persist `value` under `key` for `ttlMs` milliseconds. */
  set(key: string, value: CachedResponse, ttlMs: number): Promise<void>
  /** Remove `key`. Idempotent — does nothing if absent. */
  delete(key: string): Promise<void>
}

/** Options accepted by `ingenium.idempotency(...)`. */
export interface IdempotencyOptions {
  /**
   * Header name carrying the idempotency key. Comparison is
   * case-insensitive (Node lowercases header names automatically).
   * Default `'Idempotency-Key'`. Anything that is not a header name, such as
   * an empty string from an unset variable, throws a `TypeError`: it could
   * never match and would turn the middleware off unnoticed.
   */
  header?: string

  /** Backing cache. Default: an in-process `IdempotencyMemoryStore`. */
  store?: IdempotencyStore

  /**
   * Time-to-live for cached responses, in seconds. After this elapses, the
   * same key replays nothing and the handler runs again. Default `86400`
   * (24h), which matches Stripe's documented behavior. Must be positive and finite.
   */
  ttlSeconds?: number

  /**
   * Namespace function — distinguishes keys belonging to different callers
   * so two clients can independently use the same idempotency-key string.
   * Default uses the `Authorization` header; without one, caching is bypassed
   * because clients cannot be told apart. May be async.
   */
  scope?: (ctx: IngeniumContext) => string | Promise<string>

  /**
   * HTTP methods eligible for idempotency caching. Default: `['POST',
   * 'PATCH', 'DELETE']` — only mutating methods. Safe methods (GET/HEAD/
   * OPTIONS) and idempotent-by-spec PUT are skipped by default; opt in by
   * extending this list if you need PUT semantics cached too. Case does not
   * matter (`'post'` is `'POST'`); an empty list throws a `TypeError`.
   */
  methods?: readonly HttpMethod[]

  /**
   * Predicate deciding which response status codes are cacheable. Default:
   * 2xx/3xx/4xx except 408, 425 and 429, and never 5xx. The intent: a transient
   * failure (DB blip, deploy race, rate limit) must NOT be cached for the entire
   * TTL, or every retry would replay the same failure and the user would be
   * permanently broken until the cache expires. Validation errors (other 4xx)
   * are deterministic and worth caching. Override to opt in to 5xx caching or
   * tighten further.
   */
  cacheable?: (statusCode: number) => boolean

  /**
   * Reject a reused key whose request differs from the original with 422
   * `IDEMPOTENCY_KEY_REUSED` instead of replaying the original's response.
   * Default `true`.
   *
   * WHY: replaying silently tells a client that pays 100 and then, by mistake
   * with the same key, 999 that the second payment went through. The query
   * string is always compared. The body is compared when the handler buffered it
   * (`json`, `text`, `buffer`, `urlencoded`); a body it streamed, parsed as
   * multipart or never read is not. Set `false` if your clients re-serialize
   * retries differently.
   */
  verifyRequest?: boolean
}

/** Resolved options after defaults have been applied. Internal. */
export interface ResolvedIdempotencyOptions {
  header: string
  store: IdempotencyStore
  ttlMs: number
  methodSet: ReadonlySet<HttpMethod>
  cacheable: (statusCode: number) => boolean
  verifyRequest: boolean
}
