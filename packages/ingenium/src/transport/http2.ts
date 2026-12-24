import {
  createServer as createH2cServer,
  createSecureServer as createH2Server,
  constants as h2,
  type Http2SecureServer,
  type Http2Server,
  type Http2Session,
  type ServerHttp2Session,
  type ServerHttp2Stream,
  type IncomingHttpHeaders as Http2IncomingHeaders,
} from 'node:http2'
import type { IncomingMessage, Server as HttpServer, ServerResponse } from 'node:http'
import type { ListeningServer, Transport, TransportHooks } from './types.ts'
import {
  populateFromH2,
  reapOnceClosed,
  rejectH2IfContentLengthTooBig,
  rememberPeer,
  sendH2InternalError,
  writeH2Response,
} from './http2-helpers.ts'
import { bindServer, releaseKeepAlive } from './bind.ts'
import { createNodeListeners } from './node-http.ts'
import { isTakingData, resolveDuration, resolveStallTimeout } from './stall.ts'
import { ignoreError, resolveMaxRequestBytes } from '../body/limit.ts'
import { describeError, warnSafely } from '../util/warn.ts'

/**
 * Resource limits for the HTTP/2 adapters.
 *
 * `node:http` protects against slow and stalled clients by default; `node:http2`
 * does not. Out of the box it allows 2^32-1 concurrent streams per connection
 * and never times out an idle session or an unfinished request, so one client
 * could start unlimited handlers or hold connections open for free.
 *
 * One limit has no option. A connection is refused further requests
 * (`RST_STREAM` with `ENHANCE_YOUR_CALM`) while too much response data is
 * waiting on it: more than 10 MiB that the client is not taking (no 64 KB of
 * the response in question received within the last 5 s), or more than 64 MiB
 * in total. Bodies passed to `ctx.send`/`json`/`text` wait in full, so a client
 * that downloads several large ones at once can reach the second number and
 * a slow one the first. Bodies passed to `ctx.stream` wait a chunk at a time and
 * do not: stream what is large.
 */
export interface Http2LimitOptions {
  /**
   * Concurrent requests one connection may have open. Default 100, the minimum
   * RFC 9113 recommends and what nginx and Apache use.
   */
  maxConcurrentStreams?: number
  /**
   * Close a connection that has no open requests after this long without
   * traffic (ms). Default 120_000. `0` disables. Connections with a request in
   * progress, including event streams, are never closed by this.
   */
  sessionIdleTimeoutMs?: number
  /**
   * Time a client may take to finish sending a request body (ms). Default
   * 300_000, matching `node:http`'s `requestTimeout`. `0` disables.
   */
  requestTimeoutMs?: number
  /**
   * Reset a stream whose client has stopped reading the response for this long
   * (ms). Default 120_000. `0` disables. Only counts while data is waiting to be
   * sent, so slow handlers and quiet event streams are unaffected. A slow client
   * is fine as long as it takes 64 KB per timeout.
   */
  responseStallTimeoutMs?: number
}

/** TLS options accepted by the h2 (secure) adapter. */
export interface Http2AdapterOptions extends Http2LimitOptions {
  /** TLS certificate (PEM). */
  cert: Buffer | string
  /** TLS private key (PEM). */
  key: Buffer | string
  /**
   * If true, the secure server also accepts HTTP/1.1 connections via ALPN
   * fallback. Inbound HTTP/1 requests are dispatched through the same path
   * used by `NodeAdapter`. Default: false (HTTP/2 only).
   */
  allowHttp1?: boolean
}

interface ResolvedLimits {
  maxConcurrentStreams: number
  sessionIdleTimeoutMs: number
  requestTimeoutMs: number
  responseStallTimeoutMs: number
}

function resolveLimits(options: Http2LimitOptions): ResolvedLimits {
  const maxConcurrentStreams = options.maxConcurrentStreams ?? 100
  if (!Number.isInteger(maxConcurrentStreams) || maxConcurrentStreams < 1 || maxConcurrentStreams > 2 ** 32 - 1) {
    throw new RangeError(
      `ingenium: maxConcurrentStreams must be a positive integer, got ${String(maxConcurrentStreams)}`,
    )
  }
  return {
    maxConcurrentStreams,
    sessionIdleTimeoutMs: resolveDuration('sessionIdleTimeoutMs', options.sessionIdleTimeoutMs ?? 120_000),
    requestTimeoutMs: resolveDuration('requestTimeoutMs', options.requestTimeoutMs ?? 300_000),
    responseStallTimeoutMs: resolveStallTimeout(options.responseStallTimeoutMs),
  }
}

/**
 * HTTP/2-over-TLS (`h2`) transport. Uses Node's built-in `http2.createSecureServer`.
 * Browsers REQUIRE TLS for HTTP/2 — there is no cleartext HTTP/2 negotiation
 * over the open web. For local testing without certs, use {@link Http2cAdapter}.
 *
 * Per-request: on `'stream'`, populates a pooled `IngeniumContext` from pseudo-headers,
 * awaits dispatch, then writes the response via `stream.respond()` + `stream.end()`
 * (or pumps `Readable` bodies).
 */
export class Http2Adapter implements Transport {
  private hooks: TransportHooks | null = null
  private readonly limits: ResolvedLimits

  constructor(private readonly options: Http2AdapterOptions) {
    this.limits = resolveLimits(options)
  }

  attach(hooks: TransportHooks): void {
    this.hooks = hooks
  }

  async listen(port: number, host = '127.0.0.1'): Promise<ListeningServer> {
    if (!this.hooks) throw new Error('Http2Adapter.listen() called before attach()')
    const hooks = this.hooks
    const allowHttp1 = this.options.allowHttp1 === true

    const server: Http2SecureServer = createH2Server({
      cert: this.options.cert,
      key: this.options.key,
      allowHTTP1: allowHttp1,
      settings: { maxConcurrentStreams: this.limits.maxConcurrentStreams },
    })

    if (allowHttp1) {
      const { onRequest, onCheckContinue } = createNodeListeners(
        hooks,
        this.limits.responseStallTimeoutMs,
      )
      // Node declares the compat request/response types here, but HTTP/1.1
      // connections get the real `http.IncomingMessage` and `ServerResponse`.
      const asHttp1 =
        (listener: (req: IncomingMessage, res: ServerResponse) => void) =>
        (req: unknown, res: unknown): void =>
          listener(req as IncomingMessage, res as ServerResponse)
      server.on('request', asHttp1(onRequest))
      server.on('checkContinue', asHttp1(onCheckContinue))
      // Adding a 'request' listener makes Node install its own 'stream' listener
      // that re-emits every HTTP/2 stream as a 'request'. Together with the
      // listener below that ran each HTTP/2 request through the app twice, so
      // every POST was processed twice.
      server.removeAllListeners('stream')
    }

    return serveHttp2(server, hooks, this.limits, port, host, allowHttp1)
  }
}

/**
 * HTTP/2 cleartext (`h2c`) transport. Uses Node's `http2.createServer` — no TLS,
 * so this is intended for local development, internal service-to-service calls
 * behind an L7 proxy that handles TLS termination, or test suites. Browsers do
 * not speak h2c; use {@link Http2Adapter} for browser traffic.
 *
 * Constructor takes no required arguments.
 */
export class Http2cAdapter implements Transport {
  private hooks: TransportHooks | null = null
  private readonly limits: ResolvedLimits

  constructor(options: Http2LimitOptions = {}) {
    this.limits = resolveLimits(options)
  }

  attach(hooks: TransportHooks): void {
    this.hooks = hooks
  }

  async listen(port: number, host = '127.0.0.1'): Promise<ListeningServer> {
    if (!this.hooks) throw new Error('Http2cAdapter.listen() called before attach()')
    const server: Http2Server = createH2cServer({
      settings: { maxConcurrentStreams: this.limits.maxConcurrentStreams },
    })
    return serveHttp2(server, this.hooks, this.limits, port, host)
  }
}

/**
 * Response data one connection may have waiting, on streams whose client is not
 * taking it, before new requests on it are refused. The value of Node's own
 * `maxSessionMemory`, which does not see data that `createStreamWriter` has not
 * handed over yet. Without it, 100 requests for a large response on a connection
 * that reads nothing pin 100 copies of it.
 */
const MAX_STUCK_PER_SESSION = 10 * 1024 * 1024

/**
 * The same including streams that are moving. Counting those against the limit
 * above refused every other request of a client that was busy downloading one
 * 16 MiB response. Not counting them at all would undo the limit: taking one
 * slice of each response is enough to look busy for a while, and 100 streams
 * could again hold 100 large bodies. So they get a ceiling of their own.
 */
const MAX_QUEUED_PER_SESSION = 64 * 1024 * 1024

/**
 * A stream is moving if its client took a slice (64 KB) this recently. Long
 * enough for a phone on a bad network, far too short to be worth keeping up
 * across 100 streams without really downloading them.
 */
const MOVING_WINDOW_MS = 5_000

// ───── shared internals ─────────────────────────────────────────────────────

/** Wire the framework and the resource limits to a server, then bind it. */
function serveHttp2(
  server: Http2Server | Http2SecureServer,
  hooks: TransportHooks,
  limits: ResolvedLimits,
  port: number,
  host: string,
  http1Fallback = false,
): Promise<ListeningServer> {
  const maxBytes = resolveMaxRequestBytes(hooks.maxRequestBytes)

  // Annotated listener types: the two server classes have separate `on()`
  // overload sets, which TypeScript cannot call through their union.
  const onStream = (stream: ServerHttp2Stream, headers: Http2IncomingHeaders): void => {
    let queued = 0
    let stuck = 0
    let now = 0
    const session = stream.session
    // At most `maxConcurrentStreams` entries, and nothing but the field read for
    // the ones that have nothing waiting, which is nearly all of them.
    if (session) {
      for (const other of sessions.get(session) ?? []) {
        const waiting = other.writableLength
        if (waiting === 0) continue
        queued += waiting
        if (now === 0) now = Date.now()
        if (!isTakingData(other, now, MOVING_WINDOW_MS)) stuck += waiting
      }
    }
    if (stuck > MAX_STUCK_PER_SESSION || queued > MAX_QUEUED_PER_SESSION) {
      stream.on('error', ignoreError)
      stream.close(h2.NGHTTP2_ENHANCE_YOUR_CALM)
      return
    }
    handleStream(stream, headers, hooks, maxBytes, limits).catch((err: unknown) => {
      // Last-resort safety net: a response that could not be written.
      sendH2InternalError(stream, limits.responseStallTimeoutMs)
      warnSafely(`ingenium(h2): could not write response: ${describeError(err)}`)
    })
  }

  // Open streams are tracked here because the session does not expose them.
  const sessions = new Map<Http2Session, Set<ServerHttp2Stream>>()
  const onSession = (session: ServerHttp2Session): void => {
    rememberPeer(session)
    const open = new Set<ServerHttp2Stream>()
    sessions.set(session, open)
    session.on('stream', (stream: ServerHttp2Stream) => {
      open.add(stream)
      stream.once('close', () => {
        open.delete(stream)
        // The timer runs out once. If that happened while a slow request was
        // open, it has to be armed again or the connection never expires.
        if (open.size === 0 && limits.sessionIdleTimeoutMs > 0 && !session.destroyed) {
          session.setTimeout(limits.sessionIdleTimeoutMs)
        }
      })
    })
    session.once('close', () => sessions.delete(session))
    if (limits.sessionIdleTimeoutMs > 0) {
      session.setTimeout(limits.sessionIdleTimeoutMs)
      // Not passed to `setTimeout()`: that registers it for one expiry only.
      session.on('timeout', () => {
        // Quiet with a request in progress means a slow handler or an event
        // stream, which is not idle.
        if (open.size === 0 && !session.destroyed) session.destroy()
      })
    }
  }

  const emitter = server as unknown as NodeJS.EventEmitter
  emitter.on('stream', onStream)
  emitter.on('session', onSession)

  return bindServer(server, port, host, () => {
    if (http1Fallback) releaseKeepAlive(server as unknown as HttpServer)
    // GOAWAY: finish the requests in progress, accept no new ones. Before Node
    // 24 `server.close()` does not do this, and an idle but connected client
    // kept shutdown waiting until the force-close deadline.
    for (const session of sessions.keys()) if (!session.closed) session.close()
  })
}

async function handleStream(
  stream: ServerHttp2Stream,
  headers: Http2IncomingHeaders,
  hooks: TransportHooks,
  maxBytes: number,
  { requestTimeoutMs, responseStallTimeoutMs }: ResolvedLimits,
): Promise<void> {
  // A client can reset its stream with any error code at any time, and Node
  // reports that as an 'error' on the stream. With no listener, one RST_STREAM
  // frame takes the whole process down. Cleanup hangs off 'close'.
  stream.on('error', ignoreError)

  // Reject oversized Content-Length BEFORE we acquire a context: the request
  // is dead on arrival. Unknown-length bodies are capped as they are read.
  if (rejectH2IfContentLengthTooBig(stream, headers, maxBytes, responseStallTimeoutMs)) return

  if (!stream.endAfterHeaders) {
    if (requestTimeoutMs > 0) {
      const timer = setTimeout(() => {
        // A fully received body that the handler has not read yet is the
        // handler being slow, not the client.
        if (stream.destroyed || stream.state.state === h2.NGHTTP2_STREAM_STATE_HALF_CLOSED_REMOTE) return
        stream.destroy(new Error('request timed out'))
      }, requestTimeoutMs)
      timer.unref()
      const disarm = (): void => clearTimeout(timer)
      stream.once('end', disarm)
      stream.once('close', disarm)
    }
    // Only Node's compat layer, which we bypass, answers this for us.
    if (headers['expect'] === '100-continue' && !stream.destroyed) {
      stream.additionalHeaders({ ':status': 100 })
    }
  }

  const ctx = hooks.acquire()
  try {
    populateFromH2(ctx, stream, headers, maxBytes)
    await hooks.dispatch(ctx)
    writeH2Response(ctx, stream, responseStallTimeoutMs)
  } finally {
    hooks.release(ctx)
    // Only a request that announced a body can end up in that state, so the
    // others (every GET) do not pay for the listener (measured: 50 ns).
    if (!stream.endAfterHeaders) reapOnceClosed(stream)
  }
}

// Re-export types for downstream consumers who need to type adapter options.
export type { Http2AdapterOptions as Http2Options }
