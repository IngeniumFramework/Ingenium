import { finished, type Readable } from 'node:stream'
import { Buffer } from 'node:buffer'
import { parseContentLength } from '../body/limit.ts'
import type { IngeniumContext, ResponseBody } from '../context/context.ts'
import { IngeniumHaltError } from '../errors.ts'
import type { IngeniumMiddleware } from '../middleware/types.ts'
import type { PluginTarget } from '../plugin/types.ts'
import { isBodyless } from '../transport/stream-pump.ts'
import { describeError, warnSafely } from '../util/warn.ts'

/**
 * How a request ended.
 *
 * - `ok`: answered, with any status below 500.
 * - `error`: answered with a 5xx, or a stream body failed part way.
 * - `timeout`: `requestTimeoutMs` ran out; the client got the 503 (or what
 *   `app.onError` made of it).
 * - `aborted`: the client was gone before the response was complete, so the
 *   status is what the app decided and not something anyone received.
 *
 * When several apply the first of `timeout`, `aborted`, `error` wins: a
 * handler that fails because its client left is not a server fault.
 */
export type RequestOutcome = 'ok' | 'error' | 'timeout' | 'aborted'

/** What {@link RequestObserver.end} is told about a finished request. */
export interface RequestSummary {
  /** HTTP method as received. */
  readonly method: string
  /** Request path as received, without the query string. Client-controlled text. */
  readonly path: string
  /**
   * Pattern of the route that matched, as registered (`/users/:id`). `null`
   * when no route matched: a 404, a 405, or a file served by middleware.
   * This, not `path`, is what belongs in a metric label or a span name.
   */
  readonly route: string | null
  /** Status the app answered with. */
  readonly status: number
  readonly outcome: RequestOutcome
  /**
   * What was thrown, when the request went through the error boundary, or what
   * a stream body failed with. `undefined` otherwise. `ctx.halt()` is a way to
   * answer and does not count. A thrown 4xx (`IngeniumNotFoundError`) is
   * reported here while `outcome` stays `ok`.
   */
  readonly error: unknown
  /** Milliseconds from arrival to the end of the response body. */
  readonly durationMs: number
  /**
   * Size of the response body. `null` for a stream body unless it declared a
   * `Content-Length` and reached its end, since the bytes of a stream are
   * counted by the transport and not here.
   */
  readonly bytes: number | null
}

/**
 * An observer of whole requests. `S` is whatever `start` returns, handed back
 * to the other three calls: a timer, a span, a flag that says "skip this one".
 */
export interface RequestObserver<S> {
  /**
   * The request has arrived. Runs before hooks, routing and middleware, so
   * `ctx.params` and anything middleware adds are not there yet.
   */
  start(ctx: IngeniumContext): S
  /**
   * Run the request inside something, such as an async context that makes
   * child spans nest. Call `next` once and return its promise.
   */
  around?(state: S, next: () => Promise<void>): Promise<void>
  /**
   * The response is decided and has not been sent. This is the last moment
   * `ctx` belongs to this request: copy what `end` will need, because by the
   * time a stream body has ended the context serves someone else.
   */
  settled?(state: S, ctx: IngeniumContext): void
  /**
   * The request is over. Called exactly once per `start`, whichever way it
   * ended, and for a stream body only when the stream has ended or was cut.
   */
  end(state: S, summary: RequestSummary): void
}

/** The part of `IngeniumApp` this module needs; a `ScopedApp` does not have it. */
interface ObservableApp {
  _wrapDispatch?: (wrapper: IngeniumMiddleware) => void
}

/** Per-request slot the `onError` hook writes to and the wrapper reads. */
interface InFlight {
  thrown: boolean
  error: unknown
}

/**
 * What a transport hands over as the request body, as far as it tells whether
 * the client is still there. Same fields the body reader goes by.
 */
interface RequestSource {
  /** `IncomingMessage` and `Http2Stream`: the peer went away early. */
  aborted?: boolean
  /** `Http2Stream`: set once the stream is closed, non-zero after a reset. */
  rstCode?: number
  /** `IncomingMessage`: the connection. */
  socket?: { destroyed?: boolean } | null
}

/**
 * Whether the client disconnected while the app was still working on the
 * answer. Known for the Node HTTP/1 and HTTP/2 transports; a transport whose
 * request stream shows none of these signs reports `false`.
 */
function clientGone(ctx: IngeniumContext): boolean {
  // `_ownBody`, not `body`: a handler may have assigned over the latter.
  const source = ctx._ownBody._source as RequestSource | null
  if (source === null) return false
  if (source.aborted === true) return true
  if (typeof source.rstCode === 'number' && source.rstCode !== 0) return true
  // A request that was received in full is not marked aborted when the
  // connection drops afterwards, but its socket is gone all the same.
  return source.socket?.destroyed === true
}

function knownBytes(body: ResponseBody): number | null {
  switch (body.kind) {
    case 'none':
      return 0
    case 'string':
      return Buffer.byteLength(body.data)
    case 'buffer':
      return body.data.length
    case 'stream':
      return null
  }
}

/**
 * Watch every request of an app from arrival to the true end of its response.
 *
 * This is what `accessLog()` and `ingenium-otel` are built on, and the way to
 * write a metrics or error-reporting integration. It exists because middleware
 * cannot see how a request ends: the status of an error response is chosen by
 * the error boundary after the chain has unwound, a request that hits
 * `requestTimeoutMs` leaves its middleware waiting on a handler that may never
 * return, and a stream body is still being sent long after the handler is done.
 *
 * `observer.end` is called exactly once per request in each of those cases,
 * and also for a 404, a thrown error and a client that hung up.
 *
 * Not observed: requests the transport refuses before dispatch (a declared
 * `Content-Length` over `maxRequestBytes`, malformed HTTP) and WebSocket
 * upgrades. The status of a stream body that fails before its first byte is
 * reported as the app set it, while the client receives a 500.
 *
 * An app with an observer leaves the dispatch fast path. Observers nest in
 * registration order, the first one outermost. An observer that throws never
 * fails a request: the first failure is reported as a warning and the request
 * goes on unobserved.
 *
 * @throws TypeError inside `app.scope()`: an observer sees every request, and
 *   registering one through a scope would suggest otherwise.
 */
export function observeRequests<S>(target: PluginTarget, observer: RequestObserver<S>): void {
  const app = target as unknown as ObservableApp
  if (typeof app._wrapDispatch !== 'function') {
    throw new TypeError(
      'ingenium: a request observer watches the whole app and must be registered on the app itself: ' +
        'app.register(accessLog()) or observeRequests(app, observer). ' +
        'It cannot be passed to app.use() or registered inside app.scope().',
    )
  }
  if (observer === null || typeof observer !== 'object' || typeof observer.start !== 'function' || typeof observer.end !== 'function') {
    throw new TypeError('ingenium: observeRequests(app, observer) needs an observer with start() and end()')
  }

  let warned = false
  const report = (stage: string, err: unknown): void => {
    // Once: an observer that fails on every request would otherwise turn each
    // of them into a warning.
    if (warned) return
    warned = true
    warnSafely(`ingenium: request observer ${stage}() threw: ${describeError(err)}`, 'IngeniumObserverWarning')
  }

  // The boundary runs inside `next()` and leaves no trace of what it caught,
  // so the hook notes it down for the wrapper around the same request.
  const inFlight = new WeakMap<IngeniumContext, InFlight>()
  target.hooks.onError((err, ctx) => {
    const request = inFlight.get(ctx)
    if (request === undefined || err instanceof IngeniumHaltError) return
    request.thrown = true
    request.error = err
  })

  const conclude = (ctx: IngeniumContext, state: S, request: InFlight, startedAt: number, crashed: boolean): void => {
    // Everything is read now. After this function returns the transport sends
    // the response and recycles the context, while a stream is still flowing.
    const method = ctx.method
    const path = ctx.path
    const route = ctx._route
    // A dispatch that rejected left no response; the transport answers 500.
    const status = crashed ? 500 : ctx._statusCode
    const body = ctx._body
    const timedOut = ctx._timedOut
    const bodyless = isBodyless(method, status)

    if (observer.settled !== undefined) {
      try {
        observer.settled(state, ctx)
      } catch (err) {
        report('settled', err)
      }
    }

    const end = (outcome: RequestOutcome, bytes: number | null, error: unknown): void => {
      try {
        observer.end(state, {
          method,
          path,
          route,
          status,
          outcome,
          error,
          durationMs: performance.now() - startedAt,
          bytes,
        })
      } catch (err) {
        report('end', err)
      }
    }

    // A stream that will not be sent (HEAD, 204, 304) is destroyed by the
    // transport, which is not the client hanging up.
    if (body.kind === 'stream' && !crashed && !timedOut && !bodyless) {
      const declared = parseContentLength(ctx._headers['content-length'])
      // Closed before any transport has seen it: the app did that, not a
      // client, and the transport will answer 500 for it.
      const deadOnArrival = body.data.destroyed
      try {
        watchStream(body.data, (failure) => {
          if (failure === null) end(status >= 500 ? 'error' : 'ok', declared ?? null, request.error)
          else if (failure === PREMATURE_CLOSE) end(deadOnArrival ? 'error' : 'aborted', null, request.error)
          else end('error', null, request.thrown ? request.error : failure)
        })
      } catch (err) {
        // `ctx._body` was assigned something that is not a stream. The
        // transport will fail on it; watching it must not be what breaks first.
        end('error', null, request.thrown ? request.error : err)
      }
      return
    }

    const outcome: RequestOutcome = timedOut
      ? 'timeout'
      : !crashed && clientGone(ctx)
        ? 'aborted'
        : status >= 500
          ? 'error'
          : 'ok'
    end(outcome, bodyless ? 0 : knownBytes(body), request.error)
  }

  app._wrapDispatch(async (ctx, next) => {
    const startedAt = performance.now()
    let state: S
    try {
      state = observer.start(ctx)
    } catch (err) {
      report('start', err)
      await next()
      return
    }
    const request: InFlight = { thrown: false, error: undefined }
    inFlight.set(ctx, request)
    let crashed = false
    try {
      if (observer.around === undefined) {
        await next()
      } else {
        // The request runs once whatever the observer does with `next`:
        // twice would answer twice, never would leave the client waiting.
        let dispatch: Promise<void> | undefined
        const run = (): Promise<void> => (dispatch ??= next())
        let failure: unknown
        let failed = false
        try {
          await observer.around(state, run)
        } catch (err) {
          failed = true
          failure = err
        }
        await (dispatch ?? next())
        if (failed) report('around', failure)
      }
    } catch (err) {
      crashed = true
      request.thrown = true
      request.error = err
      throw err
    } finally {
      inFlight.delete(ctx)
      conclude(ctx, state, request, startedAt, crashed)
    }
  })
}

/** Marks a stream that was closed before it ended, with no error of its own. */
const PREMATURE_CLOSE = Symbol('premature close')

/**
 * Report, once, how a response stream ended: `null` when it reached its end,
 * {@link PREMATURE_CLOSE} when it was destroyed first (the transport does that
 * when the client disconnects), or the error it failed with.
 *
 * Listens only. A `'data'` listener would start the stream flowing before the
 * transport is ready to send it.
 */
function watchStream(stream: Readable, done: (failure: unknown) => void): void {
  let called = false
  // Declared first: nothing promises that the callback is never synchronous.
  let cleanup: (() => void) | undefined
  cleanup = finished(stream, { writable: false }, (err) => {
    if (called) return
    called = true
    // Without this the listeners of `finished` stay on the stream for good.
    cleanup?.()
    if (err === null || err === undefined) done(null)
    else if ((err as NodeJS.ErrnoException).code === 'ERR_STREAM_PREMATURE_CLOSE') done(PREMATURE_CLOSE)
    else done(err)
  })
}
