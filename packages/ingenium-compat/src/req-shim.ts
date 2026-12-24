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
 * State mirroring: `ctx.state` keys are spread onto the shim so existing
 * middleware sees `req.user`, `req.session`, etc. Anything the middleware then
 * adds or mutates is mirrored back to `ctx.state` by `syncReqStateBack` (see
 * below) so downstream Ingenium middleware can read it. State keys that collide
 * with the request surface itself (`on`, `pipe`, `headers`, `ip`, ...) are left
 * out: copying them would break the stream, or let a stray state entry override
 * what the middleware believes about the client.
 *
 * One way only for the request itself: `method`, `url`, `query` and `headers`
 * are copies. What a middleware changes on them stays on this object and does
 * not reach the context, see `warnAboutLostRewrites`.
 */
export class IngeniumReqShim extends Readable {
  method: string
  url: string
  originalUrl: string
  baseUrl = ''
  path: string
  // Express middleware reads `req.query` as a parsed object, not URLSearchParams.
  query: Record<string, string | string[]>
  headers: IncomingHttpHeaders
  rawHeaders: string[]
  httpVersion = '1.1'
  httpVersionMajor = 1
  httpVersionMinor = 1
  complete = false
  socket: { remoteAddress: string; encrypted: boolean }
  // Trust-proxy-aware fields, lifted from ctx so `express-rate-limit` and
  // friends can read `req.ip` directly (no custom keyGenerator needed).
  ip: string
  ips: string[]
  protocol: string
  secure: boolean
  hostname: string

  constructor(ctx: IngeniumContext) {
    super()
    this.method = ctx.method
    this.url = ctx.url
    this.originalUrl = ctx.url
    this.path = ctx.path
    this.query = parseQuery(ctx.rawQuery)
    // ctx.headers is already lowercased per Node convention.
    this.headers = { ...ctx.headers } as IncomingHttpHeaders
    this.rawHeaders = buildRawHeaders(ctx.headers)
    this.socket = { remoteAddress: ctx.remoteAddress, encrypted: ctx.baseProtocol === 'https' }
    // Minimal Express `app` accessor: some middleware (express-rate-limit's
    // trust-proxy validation) probe `req.app.get('trust proxy')`. There is no
    // Express app, so every setting reads as undefined.
    this.app = { get: () => undefined }
    this.ip = ctx.ip
    this.ips = [...ctx.ips]
    this.protocol = ctx.protocol
    this.secure = ctx.secure
    this.hostname = ctx.hostname
    // Linked by `expressCompat`. Declared here so it counts as scaffolding.
    this.res = undefined

    // Snapshot the structural surface BEFORE spreading ctx.state. Everything
    // present now (these fields + the Readable's own internals) is scaffolding
    // we must NOT mirror back; everything added later (state keys, middleware
    // output like req.body/req.cookies/req._passport) IS mirrored back.
    const baseline = new Set(Object.keys(this))

    const copied: string[] = []
    for (const k of Object.keys(ctx.state)) {
      if (k in this) continue
      this[k] = ctx.state[k]
      copied.push(k)
    }

    REQ_INTERNAL.set(this, { ctx, epoch: ctx._epoch, release: null, wired: false, src: null, baseline, copied })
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
  /** State keys copied onto the shim, to notice when a middleware deletes one. */
  copied: string[]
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

function parseQuery(rawQuery: string): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = Object.create(null) as Record<string, string | string[]>
  if (!rawQuery) return out
  const params = new URLSearchParams(rawQuery)
  for (const key of new Set(params.keys())) {
    const all = params.getAll(key)
    out[key] = all.length > 1 ? all : (all[0] ?? '')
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
 * Mirror any fields the middleware added/changed on `req` back into
 * `ctx.state` so subsequent Ingenium middleware sees them. Skips the
 * structural request surface and the Readable's own internals (captured in the
 * per-shim `baseline` at construction time); state-derived keys and
 * middleware output (e.g. `req.body`, `req.cookies`, `req._passport`) flow
 * through.
 */
export function syncReqStateBack(req: IngeniumReqShim, ctx: IngeniumContext): void {
  const internal = REQ_INTERNAL.get(req)
  // A middleware that finishes after its request ended (a slow user lookup that
  // outlived the request timeout) must not hand `req.user` to the next request.
  if (internal && internal.ctx === ctx && ctx._epoch !== internal.epoch) return
  if (IS_DEV && warnedRewrites.size < REWRITABLE.length) warnAboutLostRewrites(req, ctx)
  for (const k of Object.keys(req)) {
    // `k in prototype`: a patched stream method, not state. `__onFinished`:
    // bookkeeping of the on-finished package, meaningful for this `req` only.
    if (internal?.baseline.has(k) || k in IngeniumReqShim.prototype || k === '__onFinished') continue
    ctx.state[k] = req[k]
  }
  // `delete req.user` is how some middleware log a user out.
  for (const k of internal?.copied ?? []) {
    if (!(k in req)) delete ctx.state[k]
  }
}

const REWRITABLE = ['method', 'url', 'query', 'headers'] as const
/** Fields already reported. Each is reported once per process. */
const warnedRewrites = new Set<string>()

/**
 * Development only: tell the developer that a middleware rewrote a part of the
 * request that the rest of the app will not see rewritten.
 *
 * WHY the rewrite is not carried over instead. Under Express the next handler
 * gets the same `req`, so a sanitizer that deletes `req.query.$where` or a
 * `method-override` that sets `req.method` protects everything behind it. Here
 * the handler reads the context, and writing these four back is neither small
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
 * So the limit is documented (COMPATIBILITY.md, "Limits"), and this warning is
 * there because a sanitizer that silently does nothing is worse than none.
 */
function warnAboutLostRewrites(req: IngeniumReqShim, ctx: IngeniumContext): void {
  for (const field of REWRITABLE) {
    if (warnedRewrites.has(field)) continue
    const changed =
      field === 'method' ? req.method !== ctx.method
      : field === 'url' ? req.url !== ctx.url
      : field === 'query' ? !sameValues(req.query, parseQuery(ctx.rawQuery))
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
