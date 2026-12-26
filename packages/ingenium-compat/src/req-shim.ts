import { EventEmitter } from 'node:events'
import { Readable } from 'node:stream'
import { Buffer } from 'node:buffer'
import type { IncomingHttpHeaders } from 'node:http'
import { IngeniumBadRequestError, type IngeniumContext } from 'ingenium'

/**
 * Read once at module load, so a production build sees `if (false)` in front of
 * every diagnostic below and drops it.
 */
const IS_DEV = process.env.NODE_ENV !== 'production'

/**
 * Where a shim keeps the state object of its request.
 *
 * The object is held directly, not read from `ctx`: a pooled context gets a new
 * one for its next request, so whatever a middleware writes after its own
 * request is over lands in an object that nobody else has.
 *
 * A symbol on the shim rather than an entry in `REQ_INTERNAL`, because the
 * accessors below must also work on an object that only stands in for the shim:
 * `Object.create(req)` and `new Proxy(req, {})` both resolve a property, and
 * neither is a key of that map. Symbols stay out of `Object.keys(req)`.
 */
const STATE = Symbol('ingenium-compat.state')

/** The query string of the request, kept unparsed until someone reads `req.query`. */
const RAW_QUERY = Symbol('ingenium-compat.rawQuery')
/** This shim's own `req.query`, once it was read or assigned. */
const QUERY = Symbol('ingenium-compat.query')
/**
 * The parsed query of a request, shared by every shim of that request, or
 * `null` when it has too many parameters. Keyed by the request's state object,
 * which every shim of the request already holds and which is not reused.
 */
const PARSED_QUERIES = new WeakMap<object, Query | null>()

/**
 * The most parameters `req.query` will hold. The same number as the core's
 * `MAX_QUERY_PARAMS` (it is not exported) and as the `parameterLimit` of `qs`,
 * which parses the query under Express.
 */
const MAX_QUERY_PARAMS = 1000

type Query = Record<string, string | string[]>

/**
 * A real `stream.Readable` that presents an Express/`IncomingMessage`-style
 * request surface over a `IngeniumContext`.
 *
 * Why a real Readable (vs the old plain-object shim): Express middleware that
 * reads the body — `body-parser` (`req.on('data')`/`req.on('end')`), `multer`
 * (`req.pipe(busboy)`) — needs an actual event-emitting, pipeable stream.
 * A plain object throws `req.on is not a function` / `req.pipe is not a
 * function`. By extending `Readable` we get the full surface for free.
 *
 * Lazy body (the performance contract): we do NOT touch the underlying request
 * stream until the middleware actually reads it. Header-only middleware
 * (`cors`, `helmet`) never trigger `_read`, so they pay nothing beyond the
 * object allocation — the body source is left untouched for `ctx.body.*` or a
 * downstream handler. The source is only claimed (and `ctx.body` marked
 * consumed) on the first `_read()`.
 *
 * State is shared, not copied: every `ctx.state` key is an accessor on the shim
 * that reads and writes `ctx.state` itself, so existing middleware sees
 * `req.user`, `req.session`, etc. Anything the middleware then adds is moved
 * into `ctx.state` by `syncReqStateBack` (see below) and linked the same way.
 * WHY not a copy: each `expressCompat()` call has its own `req`, but Express
 * middleware assumes there is one. `express-session` keeps the `req` it was
 * given and assigns `req.session` to it again on `session.regenerate()`, which
 * Passport calls at every login. With copies, the new session went to an
 * object nothing else could see, and the login was lost. State keys that
 * collide with the request surface itself (`on`, `pipe`, `headers`, `ip`, ...)
 * are left out: linking them would break the stream, or let a stray state
 * entry override what the middleware believes about the client.
 *
 * One way only for the request itself: `method`, `url`, `query`, `params` and
 * `headers` are copies. What a middleware changes on them stays on this object
 * and does not reach the context, see `warnAboutLostRewrites`.
 */
export class IngeniumReqShim extends Readable {
  method: string
  url: string
  originalUrl: string
  baseUrl = ''
  path: string
  /** See `RAW_QUERY` and `QUERY`. */
  [RAW_QUERY]: string;
  [QUERY]: Query | undefined
  /**
   * Route parameters, for middleware in front of a route (`param('id')` of
   * `express-validator`, an ownership check). A copy, like `query`: the
   * context's own object is frozen when the route has none, and a sanitizer
   * that writes to it in strict mode would throw.
   */
  params: Record<string, string>
  headers: IncomingHttpHeaders
  rawHeaders: string[]
  httpVersion = '1.1'
  httpVersionMajor = 1
  httpVersionMinor = 1
  complete = false
  socket: ShimSocket
  /** See `STATE`. */
  [STATE]: Record<string, unknown>
  // Trust-proxy-aware fields, lifted from ctx so `express-rate-limit` and
  // friends can read `req.ip` directly (no custom keyGenerator needed).
  ip: string
  ips: string[]
  protocol: string
  secure: boolean
  hostname: string | undefined

  constructor(ctx: IngeniumContext) {
    super()
    this.method = ctx.method
    this.url = ctx.url
    this.originalUrl = ctx.url
    this.path = ctx.path
    this[RAW_QUERY] = ctx.rawQuery
    this[QUERY] = undefined
    this.params = { ...ctx.params }
    // ctx.headers is already lowercased per Node convention.
    this.headers = { ...ctx.headers } as IncomingHttpHeaders
    this.rawHeaders = buildRawHeaders(ctx.headers)
    this.socket = createShimSocket(ctx)
    // Minimal Express `app` accessor: some middleware (express-rate-limit's
    // trust-proxy validation) probe `req.app.get('trust proxy')`. There is no
    // Express app, so every setting reads as undefined.
    this.app = { get: () => undefined }
    this.ip = ctx.ip
    this.ips = [...ctx.ips]
    this.protocol = ctx.protocol
    this.secure = ctx.secure
    // Two places where ctx.hostname is not what Express reports, and code that
    // compares req.hostname with names written for Express would decide
    // otherwise: Express leaves the brackets on an IPv6 literal (`[::1]`), and
    // gives undefined, not `localhost`, when the request names no host at all
    // (HTTP/1.0 allows that).
    const host = ctx.hostname
    if (host === 'localhost' && ctx.headers['host'] === undefined) this.hostname = undefined
    else this.hostname = host.includes(':') && host[0] !== '[' ? `[${host}]` : host
    // Linked by `expressCompat`. Declared here so it counts as scaffolding.
    this.res = undefined

    // Snapshot the structural surface BEFORE linking ctx.state. Everything
    // present now (these fields + the Readable's own internals) is scaffolding
    // we must NOT mirror back; everything added later (state keys, middleware
    // output like req.body/req.cookies/req._passport) IS mirrored back.
    const baseline = new Set(Object.keys(this))

    const state = ctx.state
    const linked = new Set<string>()
    for (const k of Object.keys(state)) {
      if (k in this) continue
      Object.defineProperty(this, k, linkFor(k))
      linked.add(k)
    }

    this[STATE] = state
    REQ_INTERNAL.set(this, { ctx, epoch: ctx._epoch, release: null, wired: false, src: null, baseline, linked })
  }

  /**
   * The query as an object, which is how Express middleware reads it.
   *
   * Parsed on first use, and once per request however many wrappers there
   * are. WHY: it used to be parsed in the constructor of every shim, with one
   * `getAll()` per distinct key, which is quadratic. One request with a 16 KB
   * query of 4,000 keys held the event loop for 40 ms per wrapped middleware,
   * whether or not any of them looked at the query.
   *
   * Each shim gets a copy of the parsed object, so that what one middleware
   * does to its `req.query` stays its own (see `warnAboutLostRewrites`).
   *
   * A query with more than `MAX_QUERY_PARAMS` parameters fails the request
   * with a 400. Express would hand the middleware the first thousand, but the
   * handler behind it reads all of them from `ctx.query`, and a guard that
   * looks for a forbidden parameter must not be shown fewer than the handler.
   */
  get query(): Query {
    const own = this[QUERY]
    if (own !== undefined) return own
    const parsed = parsedQueryOf(this)
    if (parsed !== null) return (this[QUERY] = copyQuery(parsed))
    const err = new IngeniumBadRequestError(`Too many query parameters (limit ${MAX_QUERY_PARAMS})`)
    // Not thrown where there is a listener: the caller may be a callback of the
    // middleware, where nothing would catch it. `expressCompat` listens.
    if (this.listenerCount('error') === 0) throw err
    // `destroy()` reports on a later tick. A guard that reads the (empty) query
    // and calls `next()` in the same tick would have the handler running by
    // then, so the refusal is also recorded here for `next()` to find.
    REFUSED.set(this, err)
    this.destroy(err)
    return (this[QUERY] = Object.create(null) as Query)
  }
  set query(value: Query) {
    this[QUERY] = value
  }

  /** Node's older name for `socket`. `http-proxy` and `cookies` still read it. */
  get connection(): ShimSocket {
    return this.socket
  }

  override _read(): void {
    const internal = REQ_INTERNAL.get(this)
    if (!internal) {
      this.push(null)
      return
    }

    if (!internal.wired) {
      internal.wired = true
      const src = openBody(internal)
      if (src === null || Buffer.isBuffer(src)) {
        this.complete = true
        if (src && src.length > 0) this.push(src)
        this.push(null)
        return
      }
      if (src instanceof Error) {
        this.destroy(src)
        return
      }
      internal.src = src
      const onData = (chunk: Buffer): void => {
        // Honor backpressure: if the consumer's buffer is full, pause the
        // source and resume on the next `_read`.
        if (!this.push(chunk)) src.pause()
      }
      const onEnd = (): void => {
        this.complete = true
        internal.release?.()
        this.push(null)
      }
      const onError = (err: Error): void => {
        internal.release?.()
        this.destroy(err)
      }
      // A client that disconnects mid-upload closes the source without 'end'.
      // Without this the middleware waits for the rest of the body forever.
      const onClose = (): void => onError(new IngeniumBadRequestError('Request aborted'))
      internal.release = () => {
        internal.release = null
        internal.src = null
        src.off('data', onData).off('end', onEnd).off('error', onError).off('close', onClose)
        src.on('error', () => {}) // we were its only guaranteed error listener
      }
      src.on('data', onData).on('end', onEnd).on('error', onError).on('close', onClose)
      return
    }

    if (internal.src && internal.src.isPaused()) internal.src.resume()
  }
}

/**
 * What middleware reads from `req.socket` and `res.socket`. Under Node the two
 * are the same object, and `expressCompat` links them the same way.
 */
export type ShimSocket = EventEmitter & {
  remoteAddress: string
  encrypted: boolean
  readable: boolean
  writable: boolean
}

/**
 * @internal A stand-in for the connection. An emitter, because `on-finished`
 * subscribes to its `'error'` and `'close'`: on a plain object that call throws
 * outside any middleware and takes the process down.
 */
export function createShimSocket(ctx: IngeniumContext): ShimSocket {
  return Object.assign(new EventEmitter(), {
    remoteAddress: ctx.remoteAddress,
    encrypted: ctx.baseProtocol === 'https',
    // `on-finished` reads a missing `readable` as "this request is over".
    // body-parser 2.x asks it first and would skip every body unparsed.
    readable: true,
    writable: true,
  })
}

// Free-form surface: state spread + middleware mutations (`req.user`,
// `req.body`, `req.cookies`, …) live here. Declaration-merged so callers stay
// typed without an in-class index signature (which esbuild rejects).
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export interface IngeniumReqShim { [key: string]: any }

interface ReqInternal {
  ctx: IngeniumContext
  /** `ctx._epoch` at creation. A different value means the context was recycled. */
  epoch: number
  src: Readable | null
  wired: boolean
  /** Detach from the body source. Null when not attached. */
  release: (() => void) | null
  baseline: Set<string>
  /** Keys that are accessors over `state`, to notice when a middleware deletes one. */
  linked: Set<string>
}

/**
 * One accessor pair per key for the whole process. They find their state
 * through `this`, so linking a key costs a `defineProperty` and no closure.
 *
 * Bench: an accessor is slower than the plain property it replaces. With six
 * wrapped middleware and 16 state keys (cors, helmet, cookie-parser,
 * express-session, passport) a request went from 34 to 41 microseconds; with
 * cors and helmet alone, where there is no state, nothing changed.
 */
const LINKS = new Map<string, PropertyDescriptor>()
/** Getters of our own accessors, to tell them from one a middleware defined. */
const LINK_GETTERS = new WeakSet<() => unknown>()
/** Past this many distinct keys something is generating names; stop remembering them. */
const MAX_REMEMBERED_LINKS = 1024

function linkFor(key: string): PropertyDescriptor {
  let link = LINKS.get(key)
  if (link) return link
  link = {
    configurable: true,
    enumerable: true,
    get(this: IngeniumReqShim): unknown {
      return this[STATE]?.[key]
    },
    set(this: IngeniumReqShim, value: unknown): void {
      const state = this[STATE]
      if (state) state[key] = value
    },
  }
  LINK_GETTERS.add(link.get!)
  if (LINKS.size < MAX_REMEMBERED_LINKS) LINKS.set(key, link)
  return link
}

// Internal state held off-instance so it never shows up in `Object.keys(req)`
// (which would pollute the state mirror-back below).
const REQ_INTERNAL = new WeakMap<IngeniumReqShim, ReqInternal>()

/**
 * Claim the request body.
 *
 * Goes through `ctx.body.stream()` because that is where the transport's size
 * limit is enforced; reading the raw source would let every wrapped middleware
 * accept unlimited uploads. A body that native code already buffered is served
 * from that buffer, so `body-parser` after `ctx.body.json()` sees the same
 * bytes instead of an empty stream.
 */
function openBody({ ctx, epoch }: ReqInternal): Readable | Buffer | Error | null {
  // Recycled context: the body in there is somebody else's request.
  if (ctx._epoch !== epoch) return null
  const body = ctx.body
  if (body._cached !== null) return body._cached
  if (body._consumed || !body._source) return null
  try {
    return body.stream()
  } catch (err) {
    return err as Error
  }
}

/**
 * @internal The middleware is done with the request. Stop feeding the shim, and
 * let what is left of the upload drain so the connection stays usable.
 */
export function releaseReqShim(req: IngeniumReqShim): void {
  const internal = REQ_INTERNAL.get(req)
  const src = internal?.src
  if (!internal?.release || !src) return
  internal.release()
  src.resume()
}

/**
 * One pass over the parameters. `null` once there are more than the limit: the
 * walk stops there, so the work is bounded by the limit and not by the request.
 */
function parseQuery(rawQuery: string): Query | null {
  const out = Object.create(null) as Query
  if (!rawQuery) return out
  let count = 0
  for (const [key, value] of new URLSearchParams(rawQuery)) {
    if (++count > MAX_QUERY_PARAMS) return null
    const existing = out[key]
    if (existing === undefined) out[key] = value
    else if (Array.isArray(existing)) existing.push(value)
    else out[key] = [existing, value]
  }
  return out
}

/** Requests this shim has refused, with the error they are to be answered with. */
const REFUSED = new WeakMap<IngeniumReqShim, Error>()

/**
 * The error a request was refused with while the middleware was reading it,
 * if any. `expressCompat` asks before it runs the rest of the chain: the
 * stream's own 'error' event comes a tick too late to stop a synchronous
 * `next()`.
 *
 * @internal
 */
export function refusalOf(req: IngeniumReqShim): Error | undefined {
  return REFUSED.get(req)
}

/** The request's parsed query, parsed at most once for all of its shims. */
function parsedQueryOf(req: IngeniumReqShim): Query | null {
  const state = req[STATE]
  let parsed = PARSED_QUERIES.get(state)
  if (parsed === undefined) {
    parsed = parseQuery(req[RAW_QUERY])
    PARSED_QUERIES.set(state, parsed)
  }
  return parsed
}

function copyQuery(parsed: Query): Query {
  const out = Object.create(null) as Query
  for (const key in parsed) {
    const value = parsed[key]!
    out[key] = typeof value === 'string' ? value : value.slice()
  }
  return out
}

/** Build a flat `[name, value, name, value, …]` rawHeaders array (Node shape). */
function buildRawHeaders(headers: IncomingHttpHeaders): string[] {
  const raw: string[] = []
  for (const [k, v] of Object.entries(headers)) {
    if (Array.isArray(v)) {
      for (const item of v) raw.push(k, item)
    } else if (v !== undefined) {
      raw.push(k, v)
    }
  }
  return raw
}

export function createReqShim(ctx: IngeniumContext): IngeniumReqShim {
  return new IngeniumReqShim(ctx)
}

/**
 * Move the fields the middleware added to `req` into `ctx.state`, so that
 * subsequent Ingenium middleware sees them, and leave an accessor behind (see
 * the class comment). Skips the structural request surface and the Readable's
 * own internals (captured in the per-shim `baseline` at construction time);
 * middleware output (e.g. `req.body`, `req.cookies`, `req._passport`) flows
 * through.
 */
export function syncReqStateBack(req: IngeniumReqShim, ctx: IngeniumContext): void {
  const internal = REQ_INTERNAL.get(req)
  if (!internal || internal.ctx !== ctx) {
    // Not the context this `req` was built from, so there is nothing to link.
    for (const k of Object.keys(req)) {
      if (internal?.baseline.has(k) || k in IngeniumReqShim.prototype || k === '__onFinished') continue
      ctx.state[k] = req[k]
    }
    return
  }
  // A middleware that finishes after its request ended (a slow user lookup that
  // outlived the request timeout) must not hand `req.user` to the next request.
  if (ctx._epoch !== internal.epoch) return
  // Native code replaced `ctx.state` as a whole: follow it.
  if (ctx.state !== req[STATE]) req[STATE] = ctx.state
  if (IS_DEV && warnedRewrites.size < REWRITABLE.length) warnAboutLostRewrites(req, ctx)
  const { linked, baseline } = internal
  const state = req[STATE]
  for (const k of Object.keys(req)) {
    // `k in prototype`: a patched stream method, not state. `__onFinished`:
    // bookkeeping of the on-finished package, meaningful for this `req` only.
    if (baseline.has(k) || k in IngeniumReqShim.prototype || k === '__onFinished') continue
    if (linked.has(k)) {
      // Still our accessor, or one that answers the same: nothing to move. The
      // comparison is two reads; asking for the descriptor would allocate one
      // per key on every request.
      if (req[k] === state[k]) continue
    }
    const own = Object.getOwnPropertyDescriptor(req, k)!
    if ('value' in own) {
      state[k] = own.value
      // A property the middleware locked stays a copy: redefining it throws.
      if (own.configurable) Object.defineProperty(req, k, linkFor(k))
    } else if (!own.get || !LINK_GETTERS.has(own.get)) {
      // The middleware's own accessor (`cookie-session` defines `req.session`
      // this way). It stays where it is; state forwards to it, so that
      // `ctx.state.session = null` in a handler reaches the setter.
      Object.defineProperty(state, k, {
        configurable: true,
        enumerable: true,
        get: () => req[k] as unknown,
        set: (value: unknown) => {
          req[k] = value
        },
      })
    }
    linked.add(k)
  }
  // `delete req.user` is how some middleware log a user out.
  for (const k of linked) {
    if (!(k in req)) {
      delete state[k]
      linked.delete(k)
    }
  }
}

const REWRITABLE = ['method', 'url', 'query', 'params', 'headers'] as const
/** Fields already reported. Each is reported once per process. */
const warnedRewrites = new Set<string>()

/**
 * Development only: tell the developer that a middleware rewrote a part of the
 * request that the rest of the app will not see rewritten.
 *
 * WHY the rewrite is not carried over instead. Under Express the next handler
 * gets the same `req`, so a sanitizer that deletes `req.query.$where` or a
 * `method-override` that sets `req.method` protects everything behind it. Here
 * the handler reads the context, and writing these back is neither small
 * nor safe:
 * - `ctx.query` is parsed from the raw query string. A `req.query` object,
 *   which `qs`-style code may have nested, has no faithful way back into one.
 * - The route was chosen before any middleware ran. A changed `method` or `url`
 *   would then disagree with the handler that is about to run.
 * - `ctx.ip`, `ctx.hostname` and `ctx.protocol` are worked out from the headers
 *   under the app's `trustProxy` rule. Letting a wrapped middleware replace the
 *   headers would let it replace those too.
 * - Noticing an in-place change takes a comparison of every header and query
 *   value on every request, which is why this runs outside production only.
 * `params` is the fifth: `ctx.params` is typed from the route's path, as
 * strings, and a sanitizer that turns `req.params.id` into a number would
 * break that promise for the handler.
 * So the limit is documented (COMPATIBILITY.md, "Limits"), and this warning is
 * there because a sanitizer that silently does nothing is worse than none.
 */
function warnAboutLostRewrites(req: IngeniumReqShim, ctx: IngeniumContext): void {
  for (const field of REWRITABLE) {
    if (warnedRewrites.has(field)) continue
    const changed =
      field === 'method' ? req.method !== ctx.method
      : field === 'url' ? req.url !== ctx.url
      : field === 'query' ? queryChanged(req)
      : field === 'params' ? !sameValues(req.params, ctx.params)
      : !sameValues(req.headers, ctx.headers)
    if (!changed) continue
    warnedRewrites.add(field)
    try {
      process.emitWarning(
        `ingenium-compat: an Express middleware changed \`req.${field}\`. The change is lost: Ingenium ` +
          `handlers read the context, and every expressCompat() call builds its own \`req\` from it. ` +
          'Only new properties such as `req.user` or `req.body` are carried over, into `ctx.state`. ' +
          'Do this rewrite in an Ingenium middleware instead. See "Limits" in COMPATIBILITY.md. ' +
          '(Reported once per field, and not in production.)',
        { type: 'IngeniumCompatWarning' },
      )
    } catch {
      /* worker contexts may throw on emitWarning */
    }
  }
}

/** A `req.query` that was never read or assigned cannot have been changed. */
function queryChanged(req: IngeniumReqShim): boolean {
  const own = req[QUERY]
  if (own === undefined) return false
  const parsed = parsedQueryOf(req)
  return parsed !== null && !sameValues(own, parsed)
}

/** Do two header or query bags hold the same strings and string lists? */
function sameValues(a: unknown, b: Record<string, unknown>): boolean {
  if (a === null || typeof a !== 'object') return false
  const bag = a as Record<string, unknown>
  const keys = Object.keys(bag).filter((k) => bag[k] !== undefined)
  if (keys.length !== Object.keys(b).filter((k) => b[k] !== undefined).length) return false
  return keys.every((k) => {
    const [x, y] = [bag[k], b[k]]
    if (Array.isArray(x) && Array.isArray(y)) return x.length === y.length && x.every((v, i) => v === y[i])
    return x === y
  })
}
