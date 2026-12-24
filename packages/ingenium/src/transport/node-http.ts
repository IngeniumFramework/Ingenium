import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Readable } from 'node:stream'
import { Buffer } from 'node:buffer'
import type { IngeniumContext, ResponseBody } from '../context/context.ts'
import type { HttpMethod } from '../router/types.ts'
import { ignoreError, parseContentLength, resolveMaxRequestBytes } from '../body/limit.ts'
import { describeError, warnSafely } from '../util/warn.ts'
import { discardResponseStream, isBodyless, isEventStream, pumpBody } from './stream-pump.ts'
import { applyRequestTarget, UNKNOWN_PEER } from './request-target.ts'
import { createHttp1Writer, endHttp1Response, guardHttp1Response } from './stall.ts'
import type { TransportHooks } from './types.ts'

/**
 * The HTTP/1.x request cycle for every Node-family server: `NodeAdapter`,
 * `WsNodeAdapter` and the HTTP/1.1 fallback of `Http2Adapter`. There used to be
 * three copies of this and they drifted, each with its own subset of the limits
 * and fixes, so protection depended on which adapter an app happened to use.
 */

/** How long a rejected upload may keep sending before its socket is destroyed. */
const LINGER_MS = 5_000

const INTERNAL_ERROR_BODY = JSON.stringify({ error: 'Internal Server Error', code: 'INTERNAL_ERROR' })

/** An HTTP/1.x `'request'` listener bound to the framework. */
export type NodeRequestListener = (req: IncomingMessage, res: ServerResponse) => void

/** Build the listeners an HTTP/1.x server needs. */
export function createNodeListeners(
  hooks: TransportHooks,
  stallTimeoutMs: number,
): {
  onRequest: NodeRequestListener
  onCheckContinue: NodeRequestListener
} {
  const maxBytes = resolveMaxRequestBytes(hooks.maxRequestBytes)

  const onRequest: NodeRequestListener = (req, res) => {
    handleRequest(req, res, hooks, maxBytes, stallTimeoutMs).catch((err: unknown) => {
      // Last-resort safety net: the dispatch loop catches handler errors, so
      // this is a response that could not be written (an invalid header value,
      // an impossible status code).
      sendInternalError(res)
      warnSafely(`ingenium: could not write response: ${describeError(err)}`)
    })
  }

  // `Expect: 100-continue` exists so that an oversized upload can be refused
  // before it is sent. Without a listener Node replies "100 Continue" first and
  // invites the whole body.
  const onCheckContinue: NodeRequestListener = (req, res) => {
    const declared = parseContentLength(req.headers['content-length'])
    if (declared !== undefined && declared > maxBytes) {
      writePayloadTooLarge(res, maxBytes)
      res.end()
      return
    }
    res.writeContinue()
    onRequest(req, res)
  }

  return { onRequest, onCheckContinue }
}

async function handleRequest(
  req: IncomingMessage,
  res: ServerResponse,
  hooks: TransportHooks,
  maxBytes: number,
  stallTimeoutMs: number,
): Promise<void> {
  // A declared length over the ceiling is refused without acquiring a context.
  // Bodies of unknown length are capped by `IngeniumBody` as they are read.
  const contentLength = parseContentLength(req.headers['content-length'])
  if (contentLength !== undefined && contentLength > maxBytes) {
    writePayloadTooLarge(res, maxBytes)
    endAfterDraining(req, res)
    return
  }

  const ctx = hooks.acquire()
  try {
    ctx.method = (req.method ?? 'GET') as HttpMethod
    ctx.headers = req.headers
    const authority = applyRequestTarget(ctx, req.url ?? '/')
    if (authority !== undefined) ctx.headers.host = authority
    const socket = req.socket as (typeof req.socket & { encrypted?: boolean }) | null
    ctx.remoteAddress = socket?.remoteAddress ?? UNKNOWN_PEER
    // `encrypted` is set by tls.TLSSocket.
    ctx.baseProtocol = socket?.encrypted ? 'https' : 'http'
    ctx.body._attach(req, req.headers['content-type'], contentLength, maxBytes)

    await hooks.dispatch(ctx)
    writeNodeResponse(ctx, req, res, stallTimeoutMs)
  } finally {
    hooks.release(ctx)
  }
}

/**
 * Write the context's response state to a `ServerResponse`.
 *
 * Reads everything it needs from `ctx` before returning, because the caller
 * releases the context straight away while a stream body is still in flight.
 *
 * From here on only the client can hold things up, so this is also where a
 * client that stops reading is watched for: see `stall.ts`. `stallTimeoutMs`
 * of `0` (the default, for callers that predate it) means no watch.
 */
export function writeNodeResponse(
  ctx: IngeniumContext,
  req: IncomingMessage,
  res: ServerResponse,
  stallTimeoutMs = 0,
): void {
  const body: ResponseBody = ctx._body
  if (res.destroyed || res.writableEnded) {
    if (body.kind === 'stream') discardResponseStream(body.data)
    return
  }

  const status = ctx._statusCode
  // Mutating the bag is safe: `reset()` replaces it instead of clearing it.
  const headers = ctx._headers
  for (const name in headers) {
    // `ctx.set()` lets `undefined` through for optional values, but writeHead
    // rejects it.
    if (headers[name] === undefined) delete headers[name]
  }
  // Framing belongs to the transport. A handler that copies upstream headers
  // must not be able to send both framings, which is a smuggling vector.
  if (headers['transfer-encoding'] !== undefined) delete headers['transfer-encoding']

  if (isBodyless(ctx.method, status)) {
    if (status === 204) delete headers['content-length']
    else if (status !== 304 && headers['content-length'] === undefined) {
      // HEAD: report the length the same GET would have had.
      const length = knownLength(body)
      if (length !== undefined) headers['content-length'] = String(length)
    }
    if (body.kind === 'stream') discardResponseStream(body.data)
    res.writeHead(status, headers)
    res.end()
    guardHttp1Response(res, req.socket, stallTimeoutMs)
    return
  }

  if (body.kind === 'stream') {
    streamNodeResponse(body.data, status, headers, req, res, stallTimeoutMs)
    return
  }

  // For a body we hold in full its size is a fact, so a stale header (left over
  // from a replaced or transformed body) is corrected instead of trusted.
  // Sending the wrong length desynchronizes a keep-alive connection.
  headers['content-length'] = String(knownLength(body) ?? 0)

  // Refusing a body the client is still sending: see `endAfterDraining`.
  const refusing = status === 413 && !req.complete
  if (refusing) headers.connection = 'close'

  // Single writeHead call instead of `statusCode = ...; setHeader × N`.
  // node:http has a fast path that flushes status line + headers in one
  // serialization pass: measurably faster than the per-header setHeader
  // sequence on hot endpoints.
  res.writeHead(status, headers)
  if (refusing) {
    if (body.kind !== 'none') res.write(body.data)
    endAfterDraining(req, res)
    guardHttp1Response(res, req.socket, stallTimeoutMs)
  } else if (body.kind === 'none') {
    res.end()
    guardHttp1Response(res, req.socket, stallTimeoutMs)
  } else {
    endHttp1Response(res, req.socket, body.data, stallTimeoutMs)
  }
}

function knownLength(body: ResponseBody): number | undefined {
  switch (body.kind) {
    case 'string':
      return Buffer.byteLength(body.data)
    case 'buffer':
      return body.data.length
    case 'none':
    case 'stream':
      return undefined
  }
}

function streamNodeResponse(
  source: Readable,
  status: number,
  headers: Record<string, string | string[]>,
  req: IncomingMessage,
  res: ServerResponse,
  stallTimeoutMs: number,
): void {
  const eager = isEventStream(headers['content-type'])
  const stop = pumpBody(source, {
    writable: res,
    write: createHttp1Writer(res, req.socket, stallTimeoutMs),
    eager,
    expectedBytes: parseContentLength(headers['content-length']),
    sendHeaders: () => {
      res.writeHead(status, headers)
      if (eager) res.flushHeaders()
    },
    failBeforeHeaders: (err) => {
      sendInternalError(res)
      warnSafely(`ingenium: response stream failed: ${describeError(err)}`)
    },
    abort: (err) => {
      // Ending normally would present a partial body as a complete one.
      res.destroy()
      warnSafely(`ingenium: response stream failed after headers were sent: ${describeError(err)}`)
    },
  })
  // A pipelined response waits for its turn without a socket, and Node does not
  // emit 'close' on it when the connection drops. Watch the socket instead.
  if (res.socket === null && !res.destroyed) {
    const socket = req.socket
    if (socket.destroyed) {
      stop()
      return
    }
    socket.once('close', stop)
    source.once('close', () => socket.off('close', stop))
  }
}

/** Replace whatever was going to be sent with a generic 500, or cut the connection. */
function sendInternalError(res: ServerResponse): void {
  if (res.headersSent || res.destroyed) {
    res.destroy()
    return
  }
  try {
    for (const name of res.getHeaderNames()) res.removeHeader(name)
    // The status text is passed explicitly: a failed writeHead leaves the old
    // one behind ("500 OK").
    res.writeHead(500, 'Internal Server Error', {
      'content-type': 'application/json; charset=utf-8',
      'content-length': String(Buffer.byteLength(INTERNAL_ERROR_BODY)),
    })
    res.end(INTERNAL_ERROR_BODY)
  } catch {
    res.destroy()
  }
}

function writePayloadTooLarge(res: ServerResponse, maxBytes: number): void {
  const payload = JSON.stringify({
    error: `Request body exceeded ${maxBytes} bytes`,
    code: 'PAYLOAD_TOO_LARGE',
  })
  res.writeHead(413, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(Buffer.byteLength(payload)),
    connection: 'close',
  })
  res.write(payload)
}

/**
 * Finish a `connection: close` response while the client is still uploading.
 *
 * Closing a socket that has unread input makes the kernel send RST, and the
 * client then often discards the response it was about to read: about half of
 * the clients saw ECONNRESET instead of the 413. So the full response goes out
 * now (its `content-length` tells the client it is complete), the rest of the
 * upload is thrown away, and only then does `end()` let Node close the socket.
 * The deadline keeps an endless upload from holding the connection.
 */
function endAfterDraining(req: IncomingMessage, res: ServerResponse): void {
  const finish = (): void => {
    clearTimeout(timer)
    req.off('end', finish)
    req.off('close', finish)
    if (!res.writableEnded) res.end()
  }
  const timer = setTimeout(finish, LINGER_MS)
  timer.unref()
  req.on('error', ignoreError)
  req.on('end', finish)
  req.on('close', finish)
  req.resume()
}
