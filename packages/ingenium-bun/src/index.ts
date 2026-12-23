import type { IncomingHttpHeaders } from 'node:http'
import type { Readable } from 'node:stream'
import type {
  CloseOptions,
  HttpMethod,
  IngeniumContext,
  ListeningServer,
  Transport,
  TransportHooks,
} from 'ingenium'
import {
  ignoreError,
  nodeReadableToWebStream,
  waitForFirstByte,
  webStreamToNodeReadable,
} from './web-streams.ts'

/** The parts of Bun's `Server` this adapter uses. */
interface BunServer {
  port: number
  hostname: string
  stop(closeActiveConnections?: boolean): Promise<void> | void
  requestIP(req: Request): { address: string } | null
  timeout(req: Request, seconds: number): void
}

/**
 * Loose Bun global declaration. We avoid a hard `import type { Serve } from
 * 'bun'` so this file still type-checks under a vanilla Node toolchain
 * without `@types/bun` installed. When `@types/bun` is present, its global
 * `Bun` augmentation supersedes this declaration.
 */
declare const Bun:
  | {
      serve(opts: {
        port?: number
        hostname?: string
        idleTimeout?: number
        maxRequestBodySize?: number
        fetch: (req: Request, server: BunServer) => Promise<Response> | Response
        error?: (err: unknown) => Response
      }): BunServer
    }
  | undefined

/** Options for {@link BunAdapter}. */
export interface BunAdapterOptions {
  /**
   * Seconds a connection may go without traffic before Bun closes it, 0 to 255
   * (`0` disables). Default 120. Bun's own default is 10, which cuts off any
   * handler that takes longer than that to answer. Event streams are exempt.
   */
  idleTimeoutSeconds?: number
}

/** Bun's own default for `maxRequestBodySize`. */
const BUN_DEFAULT_MAX_BODY = 128 * 1024 * 1024

/**
 * Peer address when Bun cannot tell us who connected. Never a loopback address:
 * the context's default is `127.0.0.1`, which IP allowlists and
 * `trustProxy: 'loopback'` would take for a local client.
 */
const UNKNOWN_PEER = '0.0.0.0'

/**
 * `Bun.serve()` transport. Mirrors the contract of `NodeAdapter`: on each
 * request, populate a pooled `IngeniumContext` from the WinterCG `Request`,
 * await dispatch, then build a `Response` from the context's response state.
 */
export class BunAdapter implements Transport {
  private hooks: TransportHooks | null = null
  private readonly idleTimeoutSeconds: number

  constructor(options: BunAdapterOptions = {}) {
    const idle = options.idleTimeoutSeconds ?? 120
    if (!Number.isInteger(idle) || idle < 0 || idle > 255) {
      throw new RangeError(`BunAdapter: idleTimeoutSeconds must be an integer from 0 to 255, got ${String(idle)}`)
    }
    this.idleTimeoutSeconds = idle
  }

  attach(hooks: TransportHooks): void {
    this.hooks = hooks
  }

  async listen(port: number, host = '127.0.0.1'): Promise<ListeningServer> {
    if (!this.hooks) throw new Error('BunAdapter.listen() called before attach()')
    if (typeof Bun === 'undefined') {
      throw new Error('BunAdapter requires the Bun runtime — run with `bun` instead of `node`.')
    }
    const hooks = this.hooks
    const maxBytes = hooks.maxRequestBytes ?? Number.POSITIVE_INFINITY
    // Every check below is a comparison, and comparisons with NaN are false, so
    // NaN would disable the cap.
    if (!(maxBytes >= 0)) {
      throw new RangeError(`BunAdapter: maxRequestBytes must be a non-negative number, got ${String(maxBytes)}`)
    }

    const server = Bun.serve({
      port,
      hostname: host,
      idleTimeout: this.idleTimeoutSeconds,
      // Bun refuses bodies over 128 MiB by itself. Raise that when the app asks
      // for more, otherwise `maxRequestBytes` could not go above it.
      maxRequestBodySize: Math.min(Math.max(maxBytes, BUN_DEFAULT_MAX_BODY), Number.MAX_SAFE_INTEGER),
      fetch: (req, self) => handleRequest(req, self, hooks, maxBytes),
      // Bun's default error page prints the exception, stack and source.
      error: internalError,
    })

    return {
      port: server.port,
      host: server.hostname,
      close: (opts?: CloseOptions) => closeServer(server, opts),
    }
  }
}

/**
 * `stop(false)` refuses new connections and lets requests in flight finish;
 * `stop(true)` cuts them off. Same contract as the Node adapters: wait without
 * a limit, or force-close after `gracefulTimeoutMs`.
 */
async function closeServer(server: BunServer, opts?: CloseOptions): Promise<void> {
  const drained = Promise.resolve(server.stop(false))
  const timeoutMs = opts?.gracefulTimeoutMs
  if (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs)) {
    await drained
    return
  }
  let timer: ReturnType<typeof setTimeout> | undefined
  const deadline = new Promise<void>((resolve) => {
    timer = setTimeout(() => {
      // Not awaited: resolution of stop(true) is not needed once every
      // connection has been told to close.
      void server.stop(true)
      resolve()
    }, Math.min(Math.max(0, timeoutMs), 2 ** 31 - 1))
  })
  await Promise.race([drained, deadline])
  clearTimeout(timer)
}

function json(status: number, body: Record<string, unknown>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  })
}

/** Generic 500. The cause goes to the log, never to the client. */
function internalError(err: unknown): Response {
  try {
    const message = err instanceof Error ? err.message : String(err)
    process.emitWarning(`ingenium-bun: could not write response: ${message}`)
  } catch {
    /* reporting must not fail the request a second time */
  }
  return json(500, { error: 'Internal Server Error', code: 'INTERNAL_ERROR' })
}

/** Only `1*DIGIT` is a length; `Number()` would also accept `-1`, `1e3` and `0x10`. */
function parseContentLength(raw: string | undefined | null): number | undefined {
  if (typeof raw !== 'string' || !/^\d+$/.test(raw)) return undefined
  return Math.min(Number(raw), Number.MAX_SAFE_INTEGER)
}

async function handleRequest(
  req: Request,
  server: BunServer,
  hooks: TransportHooks,
  maxBytes: number,
): Promise<Response> {
  // Reject a declared length over the ceiling BEFORE acquiring a context or
  // bridging the WinterCG body. Bodies of unknown length are capped by
  // `ctx.body` as they are read.
  const contentLength = parseContentLength(req.headers.get('content-length'))
  if (contentLength !== undefined && contentLength > maxBytes) {
    return json(413, { error: `Request body exceeded ${maxBytes} bytes`, code: 'PAYLOAD_TOO_LARGE' })
  }

  const ctx = hooks.acquire()
  try {
    populateContext(ctx, req, server, contentLength, maxBytes)
    await hooks.dispatch(ctx)
    return await buildResponse(ctx, req, server)
  } catch (err) {
    return internalError(err)
  } finally {
    hooks.release(ctx)
  }
}

function populateContext(
  ctx: IngeniumContext,
  req: Request,
  server: BunServer,
  contentLength: number | undefined,
  maxBytes: number,
): void {
  ctx.method = req.method.toUpperCase() as HttpMethod

  // Parse path + raw query straight from the URL string — avoid building a
  // full `URL` object when we only need two slices. `req.url` is absolute.
  const fullUrl = req.url
  const schemeEnd = fullUrl.indexOf('://')
  const pathStart = schemeEnd >= 0 ? fullUrl.indexOf('/', schemeEnd + 3) : 0
  const urlNoOrigin = pathStart >= 0 ? fullUrl.slice(pathStart) : '/'
  ctx.url = urlNoOrigin
  const qIdx = urlNoOrigin.indexOf('?')
  if (qIdx >= 0) {
    ctx.path = urlNoOrigin.slice(0, qIdx)
    ctx.rawQuery = urlNoOrigin.slice(qIdx + 1)
  } else {
    ctx.path = urlNoOrigin
    ctx.rawQuery = ''
  }

  // Materialize WinterCG headers into Node's lowercased-key shape.
  const headers: IncomingHttpHeaders = {}
  for (const [k, v] of req.headers.entries()) {
    headers[k.toLowerCase()] = v
  }
  ctx.headers = headers
  ctx.remoteAddress = server.requestIP(req)?.address ?? UNKNOWN_PEER
  ctx.baseProtocol = fullUrl.startsWith('https:') ? 'https' : 'http'

  // Bridge the body LAZILY: wrap the WinterCG ReadableStream in a Node
  // Readable, but do not read from it until something downstream pulls. Skipped
  // entirely for requests without a body, the dominant case on read-heavy APIs.
  const source = contentLength === 0 || !req.body ? null : webStreamToNodeReadable(req.body)
  ctx.body._attach(source, headers['content-type'], contentLength, maxBytes)
}

async function buildResponse(ctx: IngeniumContext, req: Request, server: BunServer): Promise<Response> {
  const headers = new Headers()
  for (const name in ctx._headers) {
    const value = ctx._headers[name]
    if (value === undefined) continue
    if (Array.isArray(value)) {
      for (const v of value) headers.append(name, v)
    } else {
      headers.set(name, value)
    }
  }
  // Framing belongs to the transport; a handler that copies upstream headers
  // must not be able to send both framings.
  headers.delete('transfer-encoding')

  const body = ctx._body
  const status = ctx._statusCode

  // These must not carry a body: `new Response('x', { status: 204 })` throws.
  if (ctx.method === 'HEAD' || status === 204 || status === 205 || status === 304) {
    if (status === 204 || status === 205) headers.delete('content-length')
    else if (status !== 304 && !headers.has('content-length')) {
      // HEAD: report the length the same GET would have had.
      if (body.kind === 'string') headers.set('content-length', String(Buffer.byteLength(body.data)))
      else if (body.kind === 'buffer') headers.set('content-length', String(body.data.length))
    }
    if (body.kind === 'stream') discard(body.data)
    return new Response(null, { status, headers })
  }

  switch (body.kind) {
    case 'none':
      headers.delete('content-length')
      return new Response(null, { status, headers })
    case 'string':
    case 'buffer':
      // Bun derives the length from the body. A stale header left over from a
      // replaced body must not contradict it.
      headers.delete('content-length')
      // `Buffer` is a `Uint8Array` subclass; hand over a plain view of the same bytes.
      return new Response(
        body.kind === 'string'
          ? body.data
          : new Uint8Array(body.data.buffer as ArrayBuffer, body.data.byteOffset, body.data.byteLength),
        { status, headers },
      )
    case 'stream': {
      if ((headers.get('content-type') ?? '').toLowerCase().startsWith('text/event-stream')) {
        // Quiet is normal for an event stream; the idle timeout would cut it.
        server.timeout(req, 0)
      } else {
        await waitForFirstByte(body.data, req.signal)
      }
      if (req.signal.aborted) {
        // The client is gone; this response goes nowhere.
        discard(body.data)
        return new Response(null, { status: 499 })
      }
      return new Response(
        nodeReadableToWebStream(body.data, {
          signal: req.signal,
          onError: (err) => {
            void internalError(err)
          },
        }),
        { status, headers },
      )
    }
  }
}

/** Dispose of a stream body that will not be sent. */
function discard(source: Readable): void {
  source.on('error', ignoreError)
  if (!source.destroyed) source.destroy()
}
