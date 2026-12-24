import { AsyncLocalStorage } from 'node:async_hooks'
import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'
import type { IngeniumContext, ResponseBody } from '../context/context.ts'
import type { IngeniumMiddleware } from '../middleware/types.ts'
import type { HttpMethod } from '../router/types.ts'
import { IngeniumBadRequestError, IngeniumError, IngeniumPayloadTooLargeError } from '../errors.ts'
import { IdempotencyMemoryStore } from './store.ts'
import type {
  CachedResponse,
  IdempotencyOptions,
  ResolvedIdempotencyOptions,
} from './types.ts'

/**
 * Module-scope so V8 dead-code-eliminates the `if (IS_DEV)` diagnostic
 * bodies in production builds. Read once at load — never per request.
 */
const IS_DEV = process.env.NODE_ENV !== 'production'

const DEFAULT_METHODS: readonly HttpMethod[] = ['POST', 'PATCH', 'DELETE']

/**
 * Length-prefixed encoding of the cache-key components. Prefixing each part
 * with its byte length makes the boundaries unambiguous regardless of what
 * characters (including `:`) appear inside any component, so no two distinct
 * tuples can encode to the same string. Fed into a hash by the caller.
 */
function idempotencyKeyParts(...parts: string[]): string {
  let out = ''
  for (const p of parts) out += Buffer.byteLength(p) + ':' + p + '\n'
  return out
}

/**
 * Build the store key for a request. A naive `${scope}:${method}:${path}:${key}`
 * join is ambiguous — `scope`/`path` can contain `:`, so distinct tuples could
 * collide and let one client replay another's cached response. We hash a
 * length-prefixed encoding so component boundaries are unambiguous and the
 * stored key is a fixed-length digest rather than the raw (often secret-derived)
 * scope.
 *
 * @internal Exposed for tests that assert the scope→key mapping; not a public
 * API and may change without a SemVer bump.
 */
export function buildIdempotencyCacheKey(
  scope: string,
  method: string,
  path: string,
  key: string,
): string {
  return createHash('sha256').update(idempotencyKeyParts(scope, method, path, key)).digest('hex')
}

/**
 * The request path as the router reads it, so that every spelling of one route
 * shares a key: empty segments dropped (`//pay/`), and each segment
 * percent-decoded the way a route parameter is, an undecodable escape staying
 * as written. Keyed on the raw path, `/pay`, `/pay/` and `//pay` ran the
 * handler once each for a single `Idempotency-Key`.
 *
 * A `%` or `/` INSIDE a decoded segment is escaped again. Without that,
 * `/files/a%2Fb` (one segment) and `/files/a/b` (two) would be joined into the
 * same string, and two different routes would answer for each other.
 *
 * A path without escapes or doubled slashes comes out unchanged, so keys stored
 * by earlier versions stay valid.
 *
 * @internal Exposed for tests; not a public API.
 */
export function idempotencyRoutePath(path: string): string {
  let out = ''
  for (const raw of path.split('/')) {
    if (raw.length === 0) continue
    let segment = raw
    if (raw.indexOf('%') !== -1) {
      try {
        segment = decodeURIComponent(raw)
      } catch {
        // Not valid UTF-8 escapes: the router hands the text to the handler as is.
      }
      segment = segment.replace(/[%/]/g, (c) => (c === '%' ? '%25' : '%2F'))
    }
    out += '/' + segment
  }
  return out === '' ? '/' : out
}

/** RFC 9110 `token`: what a header name or a method may consist of. */
const TOKEN_RE = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/

/** `value` trimmed, or a TypeError: a name that can never match is a silent off switch. */
function tokenOption(option: string, value: unknown): string {
  const token = typeof value === 'string' ? value.trim() : ''
  if (!TOKEN_RE.test(token)) {
    throw new TypeError(
      `idempotency: \`${option}\` must be ${option === 'header' ? 'a header name' : 'a list of HTTP methods'}, got ${
        typeof value === 'string' ? JSON.stringify(value) : String(value)
      }`,
    )
  }
  return token
}

/**
 * Upper bound on the `Idempotency-Key` header length. The key is embedded
 * verbatim in the cache key and retained in the store for the full TTL, so an
 * unbounded value lets a client cache arbitrarily large keys → memory DoS.
 * Stripe-style keys are short (≤ 64 chars in practice); 256 is generous.
 */
const MAX_IDEMPOTENCY_KEY_LENGTH = 256

/**
 * Default cacheable predicate: cache 2xx/3xx/4xx, NOT 5xx. Stripe
 * convention: a transient 500 must not be replayed forever. The same goes for
 * the 4xx codes that mean "try again" (timeout, too early, rate limited): a
 * well-behaved client retries them with the SAME key and would be served the
 * stored 429 for a day.
 */
const DEFAULT_CACHEABLE = (status: number): boolean =>
  status >= 200 && status < 500 && status !== 408 && status !== 425 && status !== 429

/**
 * Sentinel returned by `defaultScope` for an unauthenticated request. A
 * unique symbol (not the string `'anon'`) so the middleware can reliably
 * distinguish "the framework couldn't isolate this client" from any string
 * a user-supplied scope function might legitimately return. We must NOT
 * cache across anonymous clients: the cache key is
 * `<scope>:<method>:<path>:<key>`, so collapsing every anonymous caller to
 * one constant lets client B reuse client A's idempotency key on the same
 * route and be served A's full cached response — body AND Set-Cookie. IP
 * is not a safe discriminator (shared NAT / spoofable), so we bypass.
 */
const ANON_SCOPE = Symbol('ingenium.idempotency.anon')

/**
 * Authorization-header-derived scope. Returns the `ANON_SCOPE` sentinel
 * (not a string) when there is no Authorization header so the caller can
 * detect the un-isolatable case and skip caching entirely.
 */
function defaultScope(ctx: IngeniumContext): string | typeof ANON_SCOPE {
  const auth = ctx.headers['authorization']
  if (typeof auth === 'string' && auth.length > 0) return auth
  if (Array.isArray(auth) && auth.length > 0 && typeof auth[0] === 'string') return auth[0]
  return ANON_SCOPE
}

/**
 * Response headers that carry per-client secrets/session state and must
 * NEVER be replayed from a cached entry onto a different request. Even with
 * correct scoping these are dangerous to copy verbatim; stripping them is
 * defense-in-depth so a misconfigured scope can't leak another client's
 * session cookie or bearer credential.
 */
const SENSITIVE_REPLAY_HEADERS: readonly string[] = [
  'set-cookie',
  'authorization',
  'proxy-authorization',
  'www-authenticate',
  'proxy-authenticate',
]

/** Pull a header value as a single string (first element if it came as an array). */
function readHeader(ctx: IngeniumContext, lowerName: string): string | undefined {
  const v = ctx.headers[lowerName]
  if (typeof v === 'string') return v
  if (Array.isArray(v)) return typeof v[0] === 'string' ? v[0] : undefined
  return undefined
}

/**
 * Bookkeeping entries stored among the cached headers. `:` cannot appear in a
 * real header name, so they cannot collide with one. They live there, rather
 * than in new `CachedResponse` fields, so that existing stores persist them
 * without changes: a store that rebuilt the object from the fields it knows
 * would drop a new one and silently disable the check.
 */
const META_QUERY = ':request-query'
const META_BODY = ':request-body'
/** Present on the marker stored for a request that finished after its timeout. */
const META_UNKNOWN = ':outcome-unknown'

/** `<byte length>:<sha256>`; the length bounds how much of a retry we read. */
function digest(data: Buffer): string {
  return `${data.length}:${createHash('sha256').update(data).digest('base64url')}`
}

/**
 * Whether an unwritten response came from a real route. A handler that returns
 * nothing answers 204 without marking the context written, and so does a chain
 * that ran for a path no route serves. Only the first is an outcome to replay:
 * remembering the second would answer 204 to a retry that arrives after a
 * deploy added the route, without ever running it.
 */
function matchedRoute(ctx: IngeniumContext): boolean {
  const app = ctx.state['_ingeniumApp'] as
    | { trie?: { find(method: string, path: string): object } }
    | undefined
  if (!app?.trie) return true
  return 'handler' in app.trie.find(ctx.method, ctx.path)
}

/**
 * Snapshot whatever the handler wrote to `ctx`. Streams are NOT cached —
 * we cannot rewind a `Readable`, so a streamed response makes the request
 * non-idempotent (the second call will run the handler again).
 *
 * `inherited` is the header bag as it was before the handler ran. Headers that
 * outer middleware set for THIS request (CORS origin, request id, rate-limit
 * counters) are left out: a replay carries the retry's own values for those.
 *
 * Returns `null` to signal "do not cache" (stream or nothing to replay).
 */
function snapshot(
  ctx: IngeniumContext,
  inherited: Readonly<Record<string, string | string[]>>,
): CachedResponse | null {
  if (!ctx._written && !matchedRoute(ctx)) return null
  const body = ctx._body
  let serialized: string | Buffer | null
  switch (body.kind) {
    case 'none':
      serialized = null
      break
    case 'string':
      serialized = body.data
      break
    case 'buffer':
      // Copy the buffer — caller may reuse the underlying memory.
      serialized = Buffer.from(body.data)
      break
    case 'stream':
      return null
  }
  // Shallow-copy headers; values are strings or string[] (immutable in practice).
  const headersCopy: Record<string, string | string[]> = Object.create(null)
  for (const k of Object.keys(ctx._headers)) {
    const v = ctx._headers[k]
    if (v === undefined || v === inherited[k]) continue
    // Not replayed (see below), so do not retain them in the store either.
    if (SENSITIVE_REPLAY_HEADERS.includes(k.toLowerCase())) continue
    headersCopy[k] = Array.isArray(v) ? [...v] : v
  }
  fingerprint(ctx, headersCopy)
  return { statusCode: ctx._statusCode, headers: headersCopy, body: serialized }
}

/** Record what `assertSameRequest` compares a retry against. */
function fingerprint(ctx: IngeniumContext, headers: Record<string, string | string[]>): void {
  headers[META_QUERY] = digest(Buffer.from(ctx.rawQuery))
  if (ctx.body._cached !== null) headers[META_BODY] = digest(ctx.body._cached)
}

/** The last response a handler tried to write, seen even when it came too late. */
interface Attempt {
  wrote: boolean
  streamed: boolean
  /** Only a status passed to the call itself; see `watchWrites`. */
  status: number | undefined
}

/** Tells the handler's own writes from the error boundary's 503 on the same ctx. */
const attempts: AsyncLocalStorage<Attempt> = new AsyncLocalStorage()

/**
 * Observe the response helpers while `requestTimeoutMs` is in effect, i.e. while
 * `withEpochGuard` has shadowed them. Its wrappers are called through, so they
 * still decide what is discarded, and it restores the originals on success; a
 * context that timed out is never reused.
 *
 * `ctx.status()` is not observed: by the time a late `ctx.json(x)` reads the
 * status, the error boundary has overwritten it with 503, which would make a
 * completed payment look like a failure.
 */
function watchWrites(ctx: IngeniumContext, attempt: Attempt): void {
  const proto = Object.getPrototypeOf(ctx) as IngeniumContext
  if (ctx.json === proto.json) return
  const watch = <A extends unknown[]>(
    orig: (...args: A) => void,
    statusOf: (args: A) => number | undefined,
    streamed = false,
  ) => (...args: A): void => {
    if (attempts.getStore() === attempt) {
      attempt.wrote = true
      attempt.streamed = streamed
      attempt.status = statusOf(args)
    }
    return orig.apply(ctx, args)
  }
  ctx.json = watch(ctx.json, (a) => a[1])
  ctx.text = watch(ctx.text, (a) => a[1])
  ctx.html = watch(ctx.html, (a) => a[1])
  ctx.send = watch(ctx.send, (a) => a[1])
  ctx.redirect = watch(ctx.redirect, (a) => a[1])
  ctx.jsonWithEtag = watch(ctx.jsonWithEtag, (a) => a[1]?.status)
  ctx.stream = watch(ctx.stream, () => undefined, true)
}

/**
 * What to remember for a handler that completed after its request timed out.
 *
 * The client got a 503 and will retry, but the operation has happened, so it
 * must not run again. The response itself cannot be recovered: the epoch guard
 * discards late writes, and the status and headers set so far were reset for the
 * 503. A guess (200 for what was a 201, a missing Location) would be worse than
 * saying so, hence a marker that answers 409.
 *
 * Returns `null`, leaving the key free, when the handler says it failed or the
 * outcome would not have been stored anyway. A handler that threw never gets here.
 */
function unknownOutcome(
  ctx: IngeniumContext,
  attempt: Attempt,
  cacheable: (status: number) => boolean,
): CachedResponse | null {
  if (attempt.streamed) return null
  if (attempt.status !== undefined && (attempt.status >= 400 || !cacheable(attempt.status))) return null
  if (!attempt.wrote && !matchedRoute(ctx)) return null
  const headers: Record<string, string | string[]> = Object.create(null)
  headers[META_UNKNOWN] = '1'
  fingerprint(ctx, headers)
  return { statusCode: 409, headers, body: null }
}

/**
 * Refuse to replay `cached` for a request that is not the one it answered.
 * Reading the body here is safe: on a replay the handler never runs, so nobody
 * else needs it. Entries written before these fields existed are not checked.
 */
async function assertSameRequest(ctx: IngeniumContext, cached: CachedResponse): Promise<void> {
  const query = cached.headers[META_QUERY]
  const body = cached.headers[META_BODY]
  let same = query === undefined || query === digest(Buffer.from(ctx.rawQuery))
  // A body someone upstream already streamed away cannot be compared.
  const readable = ctx.body._cached !== null || !ctx.body._consumed
  if (same && typeof body === 'string' && readable) {
    try {
      same = digest(await ctx.body.buffer(parseInt(body, 10))) === body
    } catch (err) {
      // Longer than the original is a mismatch, not an oversized upload.
      if (!(err instanceof IngeniumPayloadTooLargeError)) throw err
      same = false
    }
  }
  if (!same) {
    throw new IngeniumError(
      422,
      'IDEMPOTENCY_KEY_REUSED',
      'Idempotency-Key was already used with a different request',
    )
  }
}

/**
 * Replay a cached response onto a fresh `ctx`.
 *
 * Writes the fields directly, so the late-write guard on `ctx.json()` and the
 * others does not see it. A retry that timed out while it waited for the
 * original, or for the store, has been answered 503 by now; replaying onto it
 * would put this status and these headers on that answer, or replace it if the
 * app's `onError` is still running.
 */
function replay(ctx: IngeniumContext, cached: CachedResponse): void {
  if (ctx._timedOut) return
  ctx._statusCode = cached.statusCode
  // Overlay, not replace: what outer middleware already set (CORS, a refreshed
  // cookie) belongs to this request and would otherwise be lost.
  for (const k of Object.keys(cached.headers)) {
    const v = cached.headers[k]
    if (v === undefined || k.startsWith(':')) continue
    // Never replay per-client secrets onto a different request — a cached
    // Set-Cookie / Authorization would hand one client another's session.
    if (SENSITIVE_REPLAY_HEADERS.includes(k.toLowerCase())) continue
    ctx._headers[k] = Array.isArray(v) ? [...v] : v
  }
  ctx._headers['idempotent-replayed'] = 'true'
  let nextBody: ResponseBody
  if (cached.body === null) {
    nextBody = { kind: 'none' }
  } else if (typeof cached.body === 'string') {
    nextBody = { kind: 'string', data: cached.body }
  } else {
    nextBody = { kind: 'buffer', data: Buffer.from(cached.body) }
  }
  ctx._body = nextBody
  ctx._written = true
}

/**
 * Idempotency-Key middleware (per Stripe / IETF idempotency-key draft).
 *
 * Behavior:
 * - Non-mutating method or missing header → pass through.
 * - Mutating method WITH header:
 *   1. Build cache key: `<scope>:<method>:<path>:<idempotency-key>`, with the
 *      path as the router reads it, so `/pay`, `/pay/` and `//pay` share one.
 *   2. Cache hit → replay the cached (status, headers, body) and set
 *      `Idempotent-Replayed: true`. Handler does NOT run.
 *   3. Cache miss → run handler. If the response is cacheable (i.e. not a
 *      stream and something was written), persist it under the key with
 *      the configured TTL.
 *   4. Concurrent in-flight requests for the same key are coordinated via
 *      an in-process Promise map: the second request awaits the first and
 *      replays its result. If that result was not cacheable, the waiters run
 *      one at a time until one is. Across replicas there is no such lock.
 *   5. A handler that completes after `requestTimeoutMs` has done its work, but
 *      its response is lost. Retries get 409 `IDEMPOTENCY_OUTCOME_UNKNOWN`
 *      until the TTL ends instead of running it again. If it threw, or passed an
 *      error status to `ctx.json` and the like, a retry runs normally.
 *   6. A key reused for a different request gets 422 (see `verifyRequest`).
 *
 * Note: the body is never read before the handler asks for it, which would
 * defeat lazy parsing and break streaming uploads. Its digest is taken from the
 * bytes the handler buffered, and a retry's body is read only when replaying.
 *
 * @example
 *   app.use(ingenium.idempotency({
 *     store: new IdempotencyMemoryStore(),
 *     ttlSeconds: 86_400,
 *   }))
 */
export function idempotencyMiddleware(opts: IdempotencyOptions = {}): IngeniumMiddleware {
  // When the user supplies their own scope function we trust it to isolate
  // clients and never bypass. Only the built-in `defaultScope` can yield the
  // un-isolatable anonymous sentinel, so we capture whether it's in play.
  const usingDefaultScope = opts.scope === undefined
  const scopeFn: (ctx: IngeniumContext) => string | typeof ANON_SCOPE | Promise<string> =
    opts.scope ?? defaultScope

  // Both are matched against values Node has already normalized (`ctx.method`
  // is upper case, header names lower case). `methods: ['post']` or
  // `header: ''` would otherwise never match, and the middleware would let
  // every request through without a word.
  const methods: unknown = opts.methods ?? DEFAULT_METHODS
  if (!Array.isArray(methods) || methods.length === 0) {
    throw new TypeError(
      `idempotency: \`methods\` must be a non-empty list of HTTP methods, got ${
        Array.isArray(methods) ? '[]' : String(methods)
      }`,
    )
  }
  const resolved: ResolvedIdempotencyOptions = {
    header: tokenOption('header', opts.header ?? 'Idempotency-Key').toLowerCase(),
    store: opts.store ?? new IdempotencyMemoryStore(),
    ttlMs: (opts.ttlSeconds ?? 86_400) * 1000,
    methodSet: new Set(methods.map((m) => tokenOption('methods', m).toUpperCase() as HttpMethod)),
    cacheable: opts.cacheable ?? DEFAULT_CACHEABLE,
    verifyRequest: opts.verifyRequest ?? true,
  }

  // `now >= NaN` is false, so a NaN ttl would keep every response forever.
  if (!Number.isFinite(resolved.ttlMs) || resolved.ttlMs <= 0) {
    throw new Error('idempotency: ttlSeconds must be > 0 and finite')
  }

  // Warn at most once per process — the bypass is correct but the developer
  // almost certainly wants an explicit `scope` for unauthenticated routes.
  let anonBypassWarned = false
  let storeFailureWarned = false

  // Per-key in-flight map. The promise resolves once the first handler
  // finishes and its response has been snapshotted (or with `null` if the
  // response wasn't cacheable — second request then runs the handler).
  const inflight: Map<string, Promise<CachedResponse | null>> = new Map()

  return async (ctx, next) => {
    if (!resolved.methodSet.has(ctx.method)) {
      return next()
    }

    const headerValue = readHeader(ctx, resolved.header)
    if (!headerValue || headerValue.length === 0) {
      return next()
    }

    // Reject an over-long key BEFORE it reaches the cache key / store. An
    // unbounded Idempotency-Key would be retained verbatim for the whole TTL,
    // turning a single header into a memory-DoS lever.
    if (headerValue.length > MAX_IDEMPOTENCY_KEY_LENGTH) {
      throw new IngeniumBadRequestError(
        `Idempotency-Key exceeds the maximum length of ${MAX_IDEMPOTENCY_KEY_LENGTH} characters`,
      )
    }

    const scope = await scopeFn(ctx)

    // Anonymous + default scope: there is no per-client discriminator, so
    // caching here would serve one client's response (body + Set-Cookie) to
    // another that happens to reuse the same Idempotency-Key on this route.
    // Bypass entirely — run the handler without replay/store. (Only the
    // built-in defaultScope can produce ANON_SCOPE; an explicit user scope
    // never reaches this branch and keeps its prior behavior.)
    if (scope === ANON_SCOPE) {
      if (IS_DEV && usingDefaultScope && !anonBypassWarned) {
        anonBypassWarned = true
        try {
          process.emitWarning(
            'idempotency: request to a cacheable route has no Authorization header, so the default scope cannot isolate clients. Idempotency caching was bypassed for this request to avoid serving one client the cached response of another. Supply an explicit `scope` function for unauthenticated endpoints.',
            { type: 'IngeniumIdempotencyWarning' },
          )
        } catch {
          // process.emitWarning can throw in unusual runtimes (workers); swallow.
        }
      }
      return next()
    }

    // Collision-safe composite key (see buildIdempotencyCacheKey), on the path
    // as the router reads it rather than as the client happened to spell it.
    const cacheKey = buildIdempotencyCacheKey(scope, ctx.method, idempotencyRoutePath(ctx.path), headerValue)

    const serve = async (cached: CachedResponse): Promise<void> => {
      // Timed out while waiting for the original or for the store: the client
      // has its 503. Do not read its body or throw into a finished request.
      if (ctx._timedOut) return
      if (resolved.verifyRequest) await assertSameRequest(ctx, cached)
      if (ctx._timedOut) return
      if (cached.headers[META_UNKNOWN] !== undefined) {
        throw new IngeniumError(
          409,
          'IDEMPOTENCY_OUTCOME_UNKNOWN',
          'The original request timed out but was completed afterwards; its response is not available',
        )
      }
      replay(ctx, cached)
    }

    // 1. Wait out any concurrent request that owns this key. Looped, because
    //    when an owner ends without a cacheable response its waiters all wake
    //    up together: the first takes ownership and the rest must wait again,
    //    or a failing endpoint would see every queued retry at once.
    for (;;) {
      const pending = inflight.get(cacheKey)
      if (!pending) break
      const result = await pending
      if (result) return serve(result)
      // Our own client was told 503 while we queued. Running the operation now,
      // unseen, is the surprise this middleware exists to prevent.
      if (ctx._timedOut) return
    }

    // 2. Take ownership BEFORE consulting the store, with no await since the
    //    check above. Looking in the store first leaves a gap: a slow lookup
    //    can answer "missing" after the original request has already finished
    //    and released the key, and the handler would run twice.
    let resolveInflight!: (value: CachedResponse | null) => void
    inflight.set(cacheKey, new Promise((res) => { resolveInflight = res }))
    let outcome: CachedResponse | null = null

    try {
      // 3. Persisted cache hit? A failing store propagates: running the handler
      //    without knowing whether it already ran is what this guards against.
      outcome = await resolved.store.get(cacheKey)
      if (!outcome) {
        if (ctx._timedOut) return // during the lookup; see above
        const inherited = { ...ctx._headers }
        const attempt: Attempt = { wrote: false, streamed: false, status: undefined }
        watchWrites(ctx, attempt)
        await attempts.run(attempt, next)
        const late = ctx._timedOut
        const captured = late
          ? unknownOutcome(ctx, attempt, resolved.cacheable)
          : snapshot(ctx, inherited)
        // Honor the `cacheable` predicate: by default 5xx is NOT cached so a
        // transient failure can't poison the key for the entire TTL.
        if (captured && (late || resolved.cacheable(captured.statusCode))) {
          outcome = captured
          try {
            await resolved.store.set(cacheKey, captured, resolved.ttlMs)
          } catch (err) {
            // The operation HAS happened. Failing the response now would make
            // the client retry it, with nothing stored to stop the repeat.
            if (!storeFailureWarned) {
              storeFailureWarned = true
              try {
                process.emitWarning(
                  `idempotency: could not store a response, so a retry of it will run again: ${String(err)}`,
                  { type: 'IngeniumIdempotencyWarning' },
                )
              } catch {
                // process.emitWarning can throw in unusual runtimes (workers); swallow.
              }
            }
          }
        }
        return
      }
    } finally {
      // Delete and resolve in the same tick, on every path: `null` (failure or
      // uncacheable) sends the next waiter round the loop to run the handler.
      inflight.delete(cacheKey)
      resolveInflight(outcome)
    }
    return serve(outcome)
  }
}
