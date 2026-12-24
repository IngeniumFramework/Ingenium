import type { Http2Session, ServerHttp2Stream, IncomingHttpHeaders as Http2IncomingHeaders } from 'node:http2'
import { constants as h2 } from 'node:http2'
import type { IncomingHttpHeaders } from 'node:http'
import type { Socket } from 'node:net'
import { Buffer } from 'node:buffer'
import type { IngeniumContext } from '../context/context.ts'
import type { HttpMethod } from '../router/types.ts'
import { ignoreError, parseContentLength } from '../body/limit.ts'
import { createStreamWriter } from './stall.ts'
import { describeError, warnSafely } from '../util/warn.ts'
import { applyRequestTarget, UNKNOWN_PEER } from './request-target.ts'
import { discardResponseStream, isBodyless, isEventStream, pumpBody } from './stream-pump.ts'

/**
 * HTTP/2 pseudo-headers (RFC 7540 §8.1.2.1). These appear as keys on the
 * `headers` object when reading an inbound stream and must NOT be passed to
 * any setHeader-style API on outbound responses (Node throws). Strip them
 * from `ctx.headers` so user middleware sees a Node-http-compatible shape.
 */
const PSEUDO_HEADERS = new Set<string>([
  ':method',
  ':path',
  ':scheme',
  ':authority',
  ':status',
  ':protocol',
])

/**
 * HTTP/1 connection-specific headers are forbidden in HTTP/2 (RFC 9113 §8.2.2)
 * and `stream.respond()` throws on them. Strip them from outbound responses if a
 * handler set them: `Transfer-Encoding` is the most common offender (Express
 * habit) and `connection` is implicit.
 */
const FORBIDDEN_RESPONSE_HEADERS = new Set<string>([
  'transfer-encoding',
  'connection',
  'keep-alive',
  'proxy-connection',
  'upgrade',
  'http2-settings',
  'te',
])

interface PeerInfo {
  address: string
  protocol: 'http' | 'https'
}

/**
 * Per-session peer info. `session.socket` is a Proxy that throws or returns
 * nothing once the session is torn down, so the answer is taken once, while the
 * connection is alive, and reused for every stream on it.
 */
const PEERS = new WeakMap<Http2Session, PeerInfo>()

/** Record who is on the other end of a session. Called on `'session'`. */
export function rememberPeer(session: Http2Session): PeerInfo {
  const known = PEERS.get(session)
  if (known) return known
  let address: string | undefined
  let encrypted = false
  try {
    const socket = session.socket as (Socket & { encrypted?: boolean }) | undefined
    address = socket?.remoteAddress
    encrypted = session.encrypted === true || socket?.encrypted === true
  } catch {
    /* session already destroyed */
  }
  const peer: PeerInfo = { address: address ?? UNKNOWN_PEER, protocol: encrypted ? 'https' : 'http' }
  PEERS.set(session, peer)
  return peer
}

/**
 * Populate a pooled `IngeniumContext` from an inbound HTTP/2 stream + headers map.
 * Mirrors the HTTP/1 path in `node-http.ts` but unpacks pseudo-headers.
 */
export function populateFromH2(
  ctx: IngeniumContext,
  stream: ServerHttp2Stream,
  headers: Http2IncomingHeaders,
  maxRequestBytes: number,
): void {
  const rawMethod = headers[h2.HTTP2_HEADER_METHOD]
  ctx.method = (typeof rawMethod === 'string' ? rawMethod.toUpperCase() : 'GET') as HttpMethod

  const rawPath = headers[h2.HTTP2_HEADER_PATH]
  applyRequestTarget(ctx, typeof rawPath === 'string' ? rawPath : '/')

  // Filter pseudo-headers out of the user-visible `ctx.headers` so middleware
  // sees an `IncomingHttpHeaders`-compatible bag.
  const userHeaders: Record<string, string | string[] | undefined> = Object.create(null)
  for (const name in headers) {
    if (PSEUDO_HEADERS.has(name)) continue
    userHeaders[name] = headers[name]
  }
  // HTTP/2 clients send `:authority` instead of `Host`. Everything downstream
  // (`ctx.hostname`, CSRF and CORS origin checks) reads `host`. `:authority`
  // wins when both are present, as RFC 9113 §8.3.1 requires.
  const authority = headers[h2.HTTP2_HEADER_AUTHORITY]
  if (typeof authority === 'string' && authority.length > 0) userHeaders.host = authority
  ctx.headers = userHeaders as IncomingHttpHeaders

  const session = stream.session
  if (session) {
    const peer = rememberPeer(session)
    ctx.remoteAddress = peer.address
    ctx.baseProtocol = peer.protocol
  } else {
    // The pool default is loopback, which a vanished client must not inherit.
    ctx.remoteAddress = UNKNOWN_PEER
  }

  const ct = userHeaders['content-type']
  ctx.body._attach(
    stream,
    typeof ct === 'string' ? ct : undefined,
    parseContentLength(userHeaders['content-length']),
    maxRequestBytes,
  )
}

/**
 * Returns `true` (and writes a 413 response) if the inbound h2 stream's
 * Content-Length exceeds the cap. Mirrors the Node adapter pre-check —
 * called BEFORE `populateFromH2` so we don't even acquire a context for
 * a request we're going to reject. Missing / invalid Content-Length →
 * `false` (`IngeniumBody` then caps the bytes as they are read).
 */
export function rejectH2IfContentLengthTooBig(
  stream: ServerHttp2Stream,
  headers: Http2IncomingHeaders,
  maxRequestBytes: number,
  stallTimeoutMs = 0,
): boolean {
  const declared = parseContentLength(headers['content-length'])
  if (declared === undefined || declared <= maxRequestBytes) return false

  if (stream.destroyed || stream.closed) return true

  stream.on('error', ignoreError)
  try {
    respondJson(stream, stallTimeoutMs, 413, {
      error: `Request body exceeded ${maxRequestBytes} bytes`,
      code: 'PAYLOAD_TOO_LARGE',
    })
    refuseUpload(stream)
    reapOnceClosed(stream)
  } catch {
    abortStream(stream)
  }
  return true
}

/**
 * Tell the client to stop uploading once the response is out: RFC 9113 §8.1 has
 * the server send RST_STREAM(NO_ERROR) after a complete response. Without it the
 * client keeps sending DATA nobody reads, the stream never closes, and the
 * session cannot be shut down gracefully.
 */
function refuseUpload(stream: ServerHttp2Stream): void {
  if (stream.readableEnded) return
  stream.on('finish', () => {
    // Deferred so the response frames are flushed ahead of the reset.
    setImmediate(() => {
      if (!stream.closed) stream.close(h2.NGHTTP2_NO_ERROR)
    })
  })
}

function respondJson(
  stream: ServerHttp2Stream,
  stallTimeoutMs: number,
  status: number,
  body: Record<string, unknown>,
): void {
  const payload = JSON.stringify(body)
  stream.respond({
    [h2.HTTP2_HEADER_STATUS]: status,
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
  })
  createStreamWriter(stream, stallTimeoutMs)(payload)
  stream.end()
}

/**
 * Reset a stream so the client sees a failure. `stream.close(code)` is not
 * enough: Node first ends the writable side, and the END_STREAM flag that puts
 * on the wire tells the client that the partial body is complete.
 */
function abortStream(stream: ServerHttp2Stream): void {
  if (!stream.destroyed) stream.destroy(new Error('response aborted'))
}

/**
 * Destroy a stream that the client has closed but Node has not let go of.
 *
 * A client may send HEADERS without END_STREAM and then RST_STREAM(NO_ERROR).
 * Node keeps such a stream until its request body has been read to the end and
 * its response has been flushed. If response data was already waiting when the
 * reset arrived, Node 20 and 22 never flush it (the stream is closed) and so
 * never destroy the stream. It then counted as a request in progress for good:
 * the session could not idle out, and only the stall timer of the pending write
 * ever removed it, which may be disabled. Node 24 destroys it by itself.
 *
 * `closed` means that nothing more can be sent, so once the request side has
 * ended there is nothing left to wait for. Call this after the response has
 * been handed over: before that Node still finishes the stream on its own.
 */
export function reapOnceClosed(stream: ServerHttp2Stream): void {
  if (stream.destroyed) return
  const reap = (): void => {
    if (stream.closed && !stream.destroyed) stream.destroy()
  }
  if (stream.readableEnded) reap()
  else stream.once('end', reap)
}

/** Answer with a generic 500, or reset the stream if the headers are already out. */
export function sendH2InternalError(stream: ServerHttp2Stream, stallTimeoutMs: number): void {
  if (stream.destroyed || stream.closed) return
  if (stream.headersSent) {
    abortStream(stream)
    return
  }
  try {
    respondJson(stream, stallTimeoutMs, 500, { error: 'Internal Server Error', code: 'INTERNAL_ERROR' })
  } catch {
    abortStream(stream)
  }
}

/**
 * Write the `IngeniumContext` response state to an HTTP/2 stream. Handles all four
 * `_body.kind` variants. HTTP/2 has no `Transfer-Encoding: chunked` (framing
 * is implicit) and no hop-by-hop headers, so we strip those before responding.
 */
export function writeH2Response(
  ctx: IngeniumContext,
  stream: ServerHttp2Stream,
  stallTimeoutMs: number,
): void {
  const body = ctx._body
  if (stream.destroyed || stream.closed) {
    if (body.kind === 'stream') discardResponseStream(body.data)
    return
  }

  const status = ctx._statusCode
  const responseHeaders: Record<string, string | string[] | number> = Object.create(null)
  responseHeaders[h2.HTTP2_HEADER_STATUS] = status

  for (const name in ctx._headers) {
    const lc = name.toLowerCase()
    if (FORBIDDEN_RESPONSE_HEADERS.has(lc)) continue
    if (PSEUDO_HEADERS.has(lc)) continue // defensive — shouldn't ever happen
    const value = ctx._headers[name]
    if (value !== undefined) responseHeaders[lc] = value
  }

  // node:http2 ends the stream inside respond() for these and errors on any
  // later write, so the body has to be dropped here.
  if (isBodyless(ctx.method, status) || status === 205) {
    if (status === 204 || status === 205) delete responseHeaders['content-length']
    else if (status !== 304 && responseHeaders['content-length'] === undefined) {
      // HEAD: report the length the same GET would have had.
      if (body.kind === 'string') responseHeaders['content-length'] = Buffer.byteLength(body.data)
      else if (body.kind === 'buffer') responseHeaders['content-length'] = body.data.length
    }
    if (body.kind === 'stream') discardResponseStream(body.data)
    stream.respond(responseHeaders, { endStream: true })
    return
  }

  if (status === 413) refuseUpload(stream)

  switch (body.kind) {
    case 'none':
      // Same correction as below: a stale length would make the client reject
      // the response as malformed.
      if (responseHeaders['content-length'] !== undefined) responseHeaders['content-length'] = 0
      stream.respond(responseHeaders, { endStream: true })
      return
    case 'string':
    case 'buffer':
      // The size is known, so a stale header is corrected instead of trusted.
      responseHeaders['content-length'] =
        body.kind === 'string' ? Buffer.byteLength(body.data) : body.data.length
      stream.respond(responseHeaders)
      createStreamWriter(stream, stallTimeoutMs)(body.data)
      stream.end()
      return
    case 'stream': {
      const contentType = responseHeaders['content-type']
      const declared = responseHeaders['content-length']
      pumpBody(body.data, {
        writable: stream,
        write: createStreamWriter(stream, stallTimeoutMs),
        expectedBytes: parseContentLength(typeof declared === 'number' ? String(declared) : declared),
        eager: typeof contentType === 'string' && isEventStream(contentType),
        sendHeaders: () => stream.respond(responseHeaders),
        failBeforeHeaders: (err) => {
          sendH2InternalError(stream, stallTimeoutMs)
          warnSafely(`ingenium(h2): response stream failed: ${describeError(err)}`)
        },
        abort: (err) => {
          abortStream(stream)
          warnSafely(`ingenium(h2): response stream failed after headers were sent: ${describeError(err)}`)
        },
      })
      return
    }
  }
}
