import { Writable, type Readable } from 'node:stream'
import { Buffer } from 'node:buffer'
import type { IngeniumContext, IngeniumMiddleware } from 'ingenium'
import { statusOfError, toIngeniumError } from './errors.ts'
import { createReqShim, refusalOf, releaseReqShim, syncReqStateBack, IngeniumReqShim } from './req-shim.ts'
import { abandon, currentDownstream, isOrphaned, runDownstream, type Downstream } from './orphan.ts'
import {
  configureResShim,
  createResShim,
  detachResShim,
  endWithHeadersOnly,
  finishForObservers,
  hasObservers,
  hintContentLength,
  isStreaming,
  keepResShimUnwritten,
  reportStatus,
  startStreaming,
  IngeniumResShim,
} from './res-shim.ts'

/**
 * Express-style middleware signature. We use loose `any` here on purpose:
 * Express's own type for `req`/`res` is `Request`/`Response`, but the shim
 * objects we pass do not implement the full surface. `any` lets cors/helmet/
 * morgan/compression/body-parser/etc. accept our shims at the call site
 * without `as never` gymnastics in user code.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type ExpressMiddleware = (req: any, res: any, next: (err?: unknown) => void) => unknown

/**
 * Options for `expressCompat`. None has an effect at the moment.
 */
export interface ExpressCompatOptions {
  /**
   * @deprecated No longer used. The shims are now real Node streams, so the
   * middleware that used to be "known broken" (body-parser, multer,
   * compression, express-session, …) work through `expressCompat`. This flag
   * is accepted but ignored, kept only so older call sites keep compiling.
   */
  allowKnownBroken?: boolean
}

/**
 * Read once at module load, so a production build sees `if (false)` in front of
 * the diagnostic below and drops it.
 */
const IS_DEV = process.env.NODE_ENV !== 'production'
let warnedNextAfterEnd = false

/** Development only, once per process: the middleware has a bug that Express hides. */
function warnAboutNextAfterEnd(): void {
  if (warnedNextAfterEnd) return
  warnedNextAfterEnd = true
  try {
    process.emitWarning(
      'ingenium-compat: an Express middleware called next() after it had ended the response ' +
        '(for example `res.status(401).json(...)` without a `return`). Its response is the one that is sent, ' +
        'and the rest of the chain is not run. Under Express the next handler would run and fail to answer. ' +
        'Add the missing `return`. (Reported once, and not in production.)',
      { type: 'IngeniumCompatWarning' },
    )
  } catch {
    /* worker contexts may throw on emitWarning */
  }
}

// The unpatched Writable methods. If a wrapped middleware reassigns either on
// the instance (the compression / express-session pattern), it is a
// response-transformer and the downstream response must be replayed THROUGH
// `res` so its patched write/end runs.
const PRISTINE_WRITE = Writable.prototype.write
const PRISTINE_END = Writable.prototype.end

/**
 * Wrap an Express-style `(req, res, next)` middleware so it can run inside a
 * Ingenium middleware chain.
 *
 * The `req`/`res` passed to the middleware are real Node streams
 * (`IngeniumReqShim extends Readable`, `IngeniumResShim extends Writable`)
 * wired to the `IngeniumContext`, so body-reading middleware (`body-parser`,
 * `multer`) and response-patching middleware (`compression`,
 * `express-session`, `morgan`) all behave as they do under Express.
 *
 * Control flow:
 *  - Middleware writes the response itself (`res.json/send/end`, no `next`):
 *    the chain is short-circuited; nothing downstream runs.
 *  - Middleware calls `next()`: the Ingenium downstream chain runs. If the
 *    middleware patched `res.write`/`res.end` (a response transformer), the
 *    downstream response is replayed through `res` so the patch takes effect;
 *    otherwise the downstream response is left untouched (fast path) and we
 *    just emit `'finish'` for observers like `morgan`.
 *  - Middleware calls `next(err)` / throws / returns a promise that rejects /
 *    streams error: the wrapper rejects so the error reaches the global onError
 *    boundary. `http-errors` style 4xx errors keep their status.
 *
 * Whatever the outcome, once it is decided the shims are cut loose from the
 * context, so a middleware that keeps running cannot touch a later request. If
 * the downstream chain is what keeps running, see `orphan.ts`.
 */
export function expressCompat(
  middleware: ExpressMiddleware,
  _options: ExpressCompatOptions = {},
): IngeniumMiddleware {
  if (typeof middleware !== 'function') {
    // `swaggerUi.serve` and `[validatorA, validatorB]` are arrays: at request
    // time the failure would name a line inside this file, not the caller's.
    const got = Array.isArray(middleware) ? 'an array' : typeof middleware
    throw new TypeError(`expressCompat() takes one middleware function, got ${got}. Wrap each middleware separately.`)
  }
  if (middleware.length > 3) {
    // Express's own rule for telling the two kinds apart. Called as
    // `(req, res, next)`, an error handler takes `req` for the error and
    // answers every request with a 500.
    throw new TypeError(
      'expressCompat() got an Express error-handling middleware (err, req, res, next). ' +
        'These are not supported: handle errors with app.onError((err, ctx) => ...) instead.',
    )
  }
  return async (ctx: IngeniumContext, next: () => Promise<void>): Promise<void> => {
    const epoch = ctx._epoch
    const enclosing = currentDownstream()
    const downstream: Downstream = { parent: enclosing, orphaned: false }
    let pendingNexts = 0
    /** The request ended without this wrapper; the context is not ours to touch. */
    const isOver = (): boolean => ctx._epoch !== epoch || isOrphaned(enclosing)
    const req: IngeniumReqShim = createReqShim(ctx)
    // One connection for both, as under Node, so a `'close'` reaches listeners on either.
    const res: IngeniumResShim = createResShim(ctx, req.socket)
    // Cross-link like Express does (some middleware read res.req / req.res).
    res.req = req
    req.res = res

    await new Promise<void>((resolve, reject) => {
      let settled = false
      const settle = (): void => {
        settled = true
        if (pendingNexts > 0) abandon(ctx, downstream)
      }
      const ok = (): void => {
        if (settled) return
        settle()
        detachResShim(res)
        // A streaming middleware may still be reading the upload (a proxy).
        if (isStreaming(res)) res.once('close', () => releaseReqShim(req))
        else releaseReqShim(req)
        resolve()
      }
      const fail = (err: unknown): void => {
        if (settled) {
          // Headers are gone, so truncating the body is the only signal left.
          if (isStreaming(res)) res.destroy()
          return
        }
        settle()
        detachResShim(res)
        releaseReqShim(req)
        // No 'finish' will come. Loggers built on `on-finished` also listen for
        // the socket closing; without it, failed requests are never logged.
        res.socket.emit('close')
        res.destroy()
        reject(toIngeniumError(err))
      }

      /** What the downstream chain threw, while a transformer finishes up. */
      let thrown: { err: unknown } | undefined
      const finished = (): void => {
        if (thrown) fail(thrown.err)
        else ok()
      }
      /**
       * A middleware may destroy `res` instead of ending it, and a destroyed
       * stream never emits 'finish'. Once the downstream chain is done, its
       * 'close' has to settle the request as well, or it would never be answered.
       */
      const orClosed = (): void => {
        res.once('close', finished)
      }

      // Resolve once the response is fully written, either by the middleware
      // itself or by the downstream replay below. Fires after `_final`. A
      // response too large to collect resolves as soon as it starts streaming.
      res.once('finish', finished)
      configureResShim(res, ok)
      // `on`, not `once`: an error event without a listener kills the process.
      res.on('error', fail)
      req.on('error', fail)

      const afterDownstream = (): void => {
        if (settled) return
        // `destroyed`: the middleware gave up on `res` and went on. Nothing
        // can be replayed through it; what native code wrote stands.
        if (isOver() || res.destroyed) {
          ok()
          return
        }
        const isTransformer = res.write !== PRISTINE_WRITE || res.end !== PRISTINE_END
        if (isTransformer && !res.writableEnded) {
          // Replay the context response through `res` so the middleware's
          // patched write/end (gzip, session save-on-end, …) runs.
          orClosed()
          replayResponseThroughRes(ctx, res)
          // 'finish' (registered above) resolves once `_final` lands.
          return
        }
        // Fast path: downstream already wrote ctx directly. `on-headers` users
        // that patch only `writeHead` (response-time, cookie-session) still
        // need their commit point, or their headers are silently missing.
        if (!res.headersSent && res.writeHead !== IngeniumResShim.prototype.writeHead) {
          res.writeHead(res.statusCode)
        }
        if (res.writableEnded || !hasObservers(res)) {
          res.headersSent = true
          ok()
          return
        }
        if (!ctx._written && ctx._statusCode === 200) {
          // Nothing has answered yet: no route matched, and the 404 or 405 is
          // written once every middleware has returned. A logger must not
          // record a 200 that is never sent, so it gets what it gets for a
          // failed request: a closed connection and no status. (`writeHead`
          // above ran the header listeners; it did not send anything.)
          res.headersSent = false
          ok()
          res.socket.emit('close')
          res.destroy()
          return
        }
        // 'finish' (registered above) resolves, without round-tripping the
        // body through `res`.
        orClosed()
        finishForObservers(res)
      }

      const onNext = (err?: unknown): void => {
        // Truthiness, like Express: `next(null)`, `next(0)`, `next('')` go on.
        if (err) {
          fail(err)
          return
        }
        // The shim refused the request while the middleware read it (a query
        // over the parameter limit, which the middleware saw as empty). The
        // handler must not run on a request a guard could not inspect.
        const refused = refusalOf(req)
        if (refused !== undefined) {
          fail(refused)
          return
        }
        // The request is already answered, or its context belongs to another
        // one by now. Running the chain would act on the wrong request.
        if (settled || isOver()) {
          ok()
          return
        }
        // The middleware has ended the response and calls `next()` all the same:
        // a guard with `res.status(401).json(...)` and no `return`. Under Express
        // the client gets the 401, because the handler cannot send a second
        // response. Here the handler writes to the context, and its body went
        // out in place of the 401. 'finish' (registered above) settles.
        if (res.writableEnded) {
          if (IS_DEV) warnAboutNextAfterEnd()
          return
        }
        // Mirror req.* mutations (req.body from body-parser, req.session, …)
        // into ctx.state BEFORE the downstream chain reads them.
        syncReqStateBack(req, ctx)
        pendingNexts++
        runDownstream(downstream, next)
          .finally(() => pendingNexts--)
          // Once settled, a rejection is the orphan's own. Passing it to `fail`
          // would cut off a response the middleware is still streaming.
          .then(afterDownstream, (err: unknown) => {
            if (settled) return
            if (isOver() || res.writableEnded || res.destroyed) {
              fail(err)
              return
            }
            // Under Express the error page goes out through this `res`, so the
            // middleware still gets to finish: express-session saves and sets
            // its cookie, response-time adds its header. Give it that, then
            // pass the error on. What it reads as the status is the one the
            // error will be answered with, not the 200 of a response that is
            // never sent.
            try {
              reportStatus(res, statusOfError(err))
              if (res.write !== PRISTINE_WRITE || res.end !== PRISTINE_END) {
                // 'finish' (registered above) rejects with the error.
                thrown = { err }
                orClosed()
                endWithHeadersOnly(res)
                return
              }
              if (!res.headersSent && res.writeHead !== IngeniumResShim.prototype.writeHead) {
                res.writeHead(res.statusCode)
                // The listeners ran; nothing was sent. A logger prints no status.
                res.headersSent = false
              }
            } catch {
              // The original error is the one to report.
            }
            fail(err)
          })
          .catch(fail)
      }

      try {
        const returned = middleware(req, res, onNext) as Promise<unknown> | undefined
        // An async middleware reports failure through its promise. Unobserved,
        // it would hang the request and crash the process.
        if (typeof returned?.then === 'function') returned.then(undefined, fail)
      } catch (err) {
        fail(err)
      }
    })
  }
}

/**
 * Drive the context's already-produced response back through the Express
 * `res` so a response-transforming middleware can act on it. Headers are
 * committed first so `on-headers` listeners (e.g. express-session's
 * Set-Cookie, compression's Content-Encoding negotiation) fire before any
 * bytes flow; then the body is written via the (patched) `res.write`/`res.end`.
 */
function replayResponseThroughRes(ctx: IngeniumContext, res: IngeniumResShim): void {
  const body = ctx._body
  if (body.kind === 'stream') {
    replayStream(ctx, body.data, res)
    return
  }
  const data = body.kind === 'string' ? Buffer.from(body.data) : body.kind === 'buffer' ? body.data : null
  if (data && ctx._statusCode !== 204 && ctx._statusCode !== 304) hintContentLength(res, data.length)
  if (!res.headersSent) res.writeHead(ctx._statusCode)
  if (data) {
    res.end(data)
    return
  }
  // Session middleware still needs its save-on-end, but an unmatched route
  // must stay a 404.
  if (!ctx._written) keepResShimUnwritten(res)
  res.end()
}

/**
 * Stream bodies are passed through as they arrive. Collecting them first means
 * unbounded memory, and an event stream that never ends would never be sent.
 */
function replayStream(ctx: IngeniumContext, source: Readable, res: IngeniumResShim): void {
  // `pipe()` forwards neither errors nor closes, in either direction.
  const abort = (): void => {
    res.destroy()
  }
  source.on('error', abort)
  source.once('close', () => {
    if (!source.readableEnded) abort()
  })
  res.once('close', () => source.destroy())

  if (source.destroyed && !source.readableEnded) {
    // Failed before anything was sent: a clean error is still possible.
    throw source.errored ?? new Error('Response stream closed before it was sent')
  }
  const isEventStream = String(ctx._headers['content-type'] ?? '').startsWith('text/event-stream')
  startStreaming(res)
  source.pipe(res)
  // gzip holds on to small writes. Express apps call `res.flush()` after each
  // event; native handlers cannot reach it, so do it for them.
  if (isEventStream) source.on('data', () => res.flush?.())
}

export { createReqShim, IngeniumReqShim, syncReqStateBack } from './req-shim.ts'
export { createResShim, IngeniumResShim } from './res-shim.ts'
