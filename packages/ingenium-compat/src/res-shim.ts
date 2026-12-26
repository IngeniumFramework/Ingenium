import { PassThrough, Writable, type Readable } from 'node:stream'
import { OutgoingMessage, STATUS_CODES } from 'node:http'
import { Buffer } from 'node:buffer'
import { IngeniumHeaderInjectionError, type IngeniumContext } from 'ingenium'
import { currentDownstream, isOrphaned, type Downstream } from './orphan.ts'
import { createShimSocket, type ShimSocket } from './req-shim.ts'

type HeaderValue = string | string[] | number

/**
 * Body size at which we stop collecting and start streaming.
 *
 * WHY: a middleware that pipes a file into `res` (`serve-static`, a proxy)
 * would otherwise hold the whole file in memory for every concurrent request.
 * Small bodies stay collected so they go out as one write.
 */
const STREAM_THRESHOLD_BYTES = 1024 * 1024

/** `res.type('json')` shorthands. Anything else without a slash is binary. */
const SHORT_TYPES: Readonly<Record<string, string>> = {
  html: 'text/html; charset=utf-8',
  text: 'text/plain; charset=utf-8',
  txt: 'text/plain; charset=utf-8',
  css: 'text/css; charset=utf-8',
  js: 'text/javascript; charset=utf-8',
  json: 'application/json; charset=utf-8',
  xml: 'application/xml',
}

/**
 * The types Express gives a charset when `res.set('Content-Type', ...)` or
 * `res.type(...)` names none. Node's `res.setHeader` adds nothing, there or here.
 */
const TEXTUAL_TYPE = /^text\/|^application\/(?:javascript|json)\s*(?:;|$)/i

function withCharset(contentType: string): string {
  return /;\s*charset\s*=/i.test(contentType) || !TEXTUAL_TYPE.test(contentType)
    ? contentType
    : `${contentType}; charset=utf-8`
}

/**
 * What Express escapes in a redirect target: every character a URL cannot
 * carry as it is, and a `%` that does not start an escape.
 */
const UNSAFE_IN_URL = /(?:[^\x21\x23-\x3B\x3D\x3F-\x5F\x61-\x7A\x7C\x7E]|%(?![0-9A-Fa-f]{2}))+/g

/** What ends a header line, or a C string: never legitimate in a header value. */
const LINE_BREAK = /[\r\n\0]/

const HTML_ESCAPES: Readonly<Record<string, string>> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (c) => HTML_ESCAPES[c]!)
}

function ignoreChunk(): void {}

/** The part of the context a response lives in. */
type ResponseTarget = Pick<IngeniumContext, '_statusCode' | '_headers' | '_body' | '_written'>

interface ResState {
  ctx: IngeniumContext
  epoch: number
  /** Set when the wrapper runs inside another one's `next()`. */
  enclosing: Downstream | undefined
  /**
   * Private stand-in once this shim no longer owns the context.
   *
   * WHY: contexts are pooled. An Express middleware that keeps going after its
   * request is over (it called `next(err)`, or the request timed out) would
   * write its headers and body into whichever request holds the context now.
   */
  detached: ResponseTarget | null
  chunks: Buffer[]
  size: number
  /** Set once the response is streaming; the context body reads from it. */
  out: PassThrough | null
  onStreaming: (() => void) | null
  /** Replaying a response nobody wrote: do not turn a pending 404 into a 200. */
  keepUnwritten: boolean
  /** A `content-length` set by `hintContentLength`, until the headers are committed. */
  lengthHint: string | null
  /** See `endWithHeadersOnly`. */
  headersOnly: boolean
  /** See `reportStatus`. Null while the status is the context's. */
  reportedStatus: number | null
}

/**
 * A real `stream.Writable` (hence a real `EventEmitter`) presenting an
 * Express/`ServerResponse`-style response surface over a `IngeniumContext`.
 *
 * Why a real Writable (vs the old plain-object shim): the middleware that the
 * old shim couldn't support all need genuine stream/emitter behavior:
 *
 *   - `compression` reassigns `res.write`/`res.end` to interpose a gzip
 *     stream, then calls the originals. On a plain object the patched
 *     functions were never invoked (the old shim even trapped the assignment
 *     and threw). Here the originals are real `Writable` methods, so the
 *     gzipped bytes flow through `_write` into the buffer.
 *   - `express-session` defers `Set-Cookie` to header-commit time via
 *     `on-headers` (which patches `res.writeHead`) and saves on `res.end`.
 *   - `morgan` logs its end-of-request tokens from `res.on('finish')`.
 *
 * Headers + status are proxied LIVE to the context (so header-only middleware
 * like `cors`/`helmet` that never end the response still land their headers,
 * and `removeHeader` works). A small response body is collected and flushed
 * into `ctx._body` on `_final`, just before `'finish'` fires; a large or
 * streamed one is handed to the context as a stream (see `startStreaming`).
 */
export class IngeniumResShim extends Writable {
  headersSent = false
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  req: any = undefined
  // A real EventEmitter socket: `on-finished`/`on-headers` (used by morgan,
  // express-session, compression) attach 'error'/'close' listeners to it.
  socket: ShimSocket

  /** @param socket The request's, when there is one: under Node the two are the same object. */
  constructor(ctx: IngeniumContext, socket?: ShimSocket) {
    // decodeStrings:true (default) means `_write` always receives Buffers.
    super()
    RES_STATE.set(this, {
      ctx,
      epoch: ctx._epoch,
      enclosing: currentDownstream(),
      detached: null,
      chunks: [],
      size: 0,
      out: null,
      onStreaming: null,
      keepUnwritten: false,
      lengthHint: null,
      headersOnly: false,
      reportedStatus: null,
    })
    this.socket = socket ?? createShimSocket(ctx)
    // Newer Node versions let `source.pipe(dest)` skip `dest.write` and call
    // `_write` directly when the pipe is the source's only 'data' listener. That
    // bypasses a patched `write`: half the body would miss the gzip stream and
    // corrupt the output. A second listener turns the shortcut off.
    this.on('pipe', (source: Readable) => source.on('data', ignoreChunk))
    this.on('unpipe', (source: Readable) => source.off('data', ignoreChunk))
  }

  /** Node's older name for `socket`. */
  get connection(): ShimSocket {
    return this.socket
  }

  // ───── Status (proxied live to the context) ────────────────────────────

  get statusCode(): number {
    return stateOf(this).reportedStatus ?? targetOf(this)._statusCode
  }
  set statusCode(code: number) {
    const state = stateOf(this)
    if (state.reportedStatus !== null) state.reportedStatus = code
    else targetOf(this)._statusCode = code
  }

  /** Express-style chainable status setter. */
  status(code: number): this {
    this.statusCode = code
    return this
  }

  sendStatus(code: number): this {
    this.statusCode = code
    return this.type('txt').send(STATUS_CODES[code] ?? String(code))
  }

  // ───── Headers (proxied live to the context) ───────────────────────────

  setHeader(name: string, value: HeaderValue): this {
    // Node throws here too. Storing it would only move the failure to the
    // adapter, where nothing points at the middleware any more.
    if (value === undefined || value === null) {
      throw new TypeError(`Invalid value "${String(value)}" for header "${name}"`)
    }
    const normalized = Array.isArray(value) ? value.map(String) : String(value)
    const target = targetOf(this)
    // `ctx.set` carries the CR/LF guard. Express middleware echoes request data
    // into headers just like native code does.
    if (target === stateOf(this).ctx) (target as IngeniumContext).set(name, normalized)
    else target._headers[name.toLowerCase()] = normalized
    return this
  }

  /**
   * Express's `res.set`, with object form. Unlike `setHeader` it completes a
   * textual `Content-Type` with `; charset=utf-8`, as Express does.
   */
  set(name: string | Record<string, HeaderValue>, value?: HeaderValue): this {
    if (typeof name === 'object') {
      for (const k of Object.keys(name)) {
        const v = name[k]
        if (v !== undefined) this.set(k, v)
      }
      return this
    }
    if (typeof value === 'string' && name.toLowerCase() === 'content-type') value = withCharset(value)
    return this.setHeader(name, value as HeaderValue)
  }

  header(name: string | Record<string, HeaderValue>, value?: HeaderValue): this {
    return this.set(name, value)
  }

  getHeader(name: string): string | string[] | undefined {
    return targetOf(this)._headers[name.toLowerCase()]
  }

  /** Express alias for `getHeader`. */
  get(name: string): string | string[] | undefined {
    return this.getHeader(name)
  }

  getHeaderNames(): string[] {
    return Object.keys(targetOf(this)._headers)
  }

  getHeaders(): Record<string, string | string[]> {
    return { ...targetOf(this)._headers }
  }

  hasHeader(name: string): boolean {
    return name.toLowerCase() in targetOf(this)._headers
  }

  removeHeader(name: string): void {
    delete targetOf(this)._headers[name.toLowerCase()]
  }

  /** Append a value to a (possibly repeated) header, e.g. `Link`, `Set-Cookie`. */
  append(name: string, value: string | string[]): this {
    const existing = this.getHeader(name)
    if (existing === undefined) return this.setHeader(name, value)
    const merged = (Array.isArray(existing) ? existing : [existing]).concat(value)
    return this.setHeader(name, merged)
  }

  /**
   * Merge `field` into `Vary`, once per field. Every middleware in a stack adds
   * the same few names, and caches treat the list as part of the lookup key.
   */
  vary(field: string | string[]): this {
    const existing = this.getHeader('vary')
    const seen = new Map<string, string>()
    for (const part of [existing ?? [], field].flat().join(',').split(',')) {
      const name = part.trim()
      if (name !== '' && !seen.has(name.toLowerCase())) seen.set(name.toLowerCase(), name)
    }
    if (seen.size === 0) return this
    return this.setHeader('vary', seen.has('*') ? '*' : [...seen.values()].join(', '))
  }

  type(contentType: string): this {
    return this.set(
      'content-type',
      contentType.includes('/') ? contentType : (SHORT_TYPES[contentType] ?? 'application/octet-stream'),
    )
  }

  /**
   * Express-style header commit point. `on-headers` reassigns this method to
   * run header-mutating listeners (e.g. `express-session`'s Set-Cookie) the
   * first time it's called, so it MUST stay a normal, reassignable method.
   * Our own `_final` calls it once if the middleware never did.
   */
  writeHead(
    code: number,
    reasonOrHeaders?: string | Record<string, HeaderValue> | HeaderValue[],
    headers?: Record<string, HeaderValue> | HeaderValue[],
  ): this {
    if (!Number.isInteger(code) || code < 100 || code > 999) {
      throw new RangeError(`Invalid status code: ${String(code)}`)
    }
    this.statusCode = code
    const hdrs = typeof reasonOrHeaders === 'object' ? reasonOrHeaders : headers
    if (Array.isArray(hdrs)) {
      // Node's flat `[name, value, name, value]` form.
      for (let i = 0; i + 1 < hdrs.length; i += 2) this.setHeader(String(hdrs[i]), hdrs[i + 1]!)
    } else if (hdrs) {
      this.set(hdrs)
    }
    this.headersSent = true
    // Every `on-headers` listener has run by now. See `hintContentLength`.
    const state = stateOf(this)
    if (state.lengthHint !== null) {
      if (this.getHeader('content-length') === state.lengthHint) this.removeHeader('content-length')
      state.lengthHint = null
    }
    return this
  }

  /**
   * `http.ServerResponse` internal that several middleware call to force a
   * header commit (e.g. `express-session`'s patched `end`). Real Node defines
   * it; our shim maps it onto `writeHead`.
   */
  _implicitHeader(): void {
    if (!this.headersSent) this.writeHead(this.statusCode)
  }

  // ───── Body writers ────────────────────────────────────────────────────
  //
  // `write`/`end` are inherited from Writable (real, reassignable: this is
  // what lets `compression` wrap them). The Express conveniences below just
  // set a default content-type and delegate to the (possibly patched) `end`.

  json(body: unknown): this {
    const state = stateOf(this)
    const ctx = state.ctx
    // A route with a response schema: the body has to pass through `ctx.json()`,
    // which drops what the schema does not declare and refuses what does not
    // match. Serialized here instead, a wrapped handler sent the whole object,
    // `passwordHash` and all. (The target is checked first: on a recycled
    // context the filter would be another request's.)
    if (targetOf(this) === ctx && ctx._responseFilter !== null && !state.headersOnly && state.reportedStatus === null) {
      let data: string
      try {
        ctx.json(body, this.statusCode)
        data = ctx._body.kind === 'string' ? ctx._body.data : ''
      } catch (err) {
        // Not thrown where someone listens: `res.json()` is often called from a
        // callback, where nothing would catch it. The wrapper turns the
        // 'error' into the same 500 that `ctx.json()` gives a native handler.
        if (this.listenerCount('error') === 0) throw err
        this.destroy(err as Error)
        return this
      }
      return this.send(data)
    }
    if (!this.hasHeader('content-type')) {
      this.setHeader('content-type', 'application/json; charset=utf-8')
    }
    return this.send(JSON.stringify(body))
  }

  /**
   * Express's `res.send`: the default type for the kind of body, a charset on
   * the type of a string, and neither a type nor a body on a 204 or 304.
   */
  send(body?: unknown): this {
    if (body !== undefined && body !== null && typeof body !== 'string' && !(body instanceof Uint8Array)) {
      return this.json(body)
    }
    if (this.statusCode === 204 || this.statusCode === 304) {
      this.removeHeader('content-type')
      this.removeHeader('content-length')
      this.removeHeader('transfer-encoding')
      return this.end() as unknown as this
    }
    if (body === undefined || body === null) return this.end() as unknown as this
    const type = this.getHeader('content-type')
    if (typeof body === 'string') {
      // Any type, as Express does: a string is characters, whatever it holds.
      if (typeof type !== 'string') this.setHeader('content-type', 'text/html; charset=utf-8')
      else if (!/;\s*charset\s*=/i.test(type)) this.setHeader('content-type', `${type}; charset=utf-8`)
      return this.end(body) as unknown as this
    }
    if (type === undefined) this.setHeader('content-type', 'application/octet-stream')
    return this.end(Buffer.isBuffer(body) ? body : Buffer.from(body as Uint8Array)) as unknown as this
  }

  /**
   * Express's `res.redirect`: the status, an escaped `Location`, and the
   * one-line page Express sends with it, as text or HTML by `Accept`.
   */
  redirect(statusOrUrl: number | string, url?: string): this {
    const [status, raw] = typeof statusOrUrl === 'number' ? [statusOrUrl, url ?? ''] : [302, statusOrUrl]
    // Checked on the raw value, because the escaping below would hide a line
    // break: the target of a redirect is the header most often built from user
    // input. Only the escaped target goes to `setHeader`, which refuses every
    // character Node cannot send, and a raw URL may well hold some.
    if (LINE_BREAK.test(raw)) {
      throw new IngeniumHeaderInjectionError('Header value contains CR/LF (possible header injection): location')
    }
    // (The Buffer round trip replaces lone surrogates, which make encodeURI throw.)
    const target = raw.replace(UNSAFE_IN_URL, (s) => encodeURI(Buffer.from(s).toString()))
    this.setHeader('location', target)
    this.statusCode = status

    const state = stateOf(this)
    let page = ''
    if (targetOf(this) === state.ctx) {
      const reason = STATUS_CODES[status] ?? String(status)
      const format = state.ctx.accepts('text/plain', 'text/html')
      this.vary('Accept')
      if (format === 'text/plain') {
        page = `${reason}. Redirecting to ${target}`
        this.setHeader('content-type', 'text/plain; charset=utf-8')
      } else if (format === 'text/html') {
        page = `<p>${reason}. Redirecting to ${escapeHtml(target)}</p>`
        this.setHeader('content-type', 'text/html; charset=utf-8')
      }
      if (state.ctx.method === 'HEAD') page = ''
    }
    return (page === '' ? this.end() : this.end(page)) as unknown as this
  }

  // ───── Body → context ──────────────────────────────────────────────────

  override _write(chunk: Buffer, _enc: BufferEncoding, cb: (err?: Error | null) => void): void {
    const state = stateOf(this)
    if (state.out) {
      // `cb` fires once the client side has taken the chunk: real backpressure.
      state.out.write(chunk, () => cb())
      return
    }
    if (targetOf(this) === state.ctx && !state.headersOnly) {
      state.chunks.push(chunk)
      state.size += chunk.length
      if (state.size > STREAM_THRESHOLD_BYTES && state.onStreaming) startStreaming(this)
    }
    cb()
  }

  override _final(cb: (err?: Error | null) => void): void {
    const state = stateOf(this)
    if (state.out) {
      state.out.end()
      cb()
      return
    }
    // Commit headers if nobody did. This runs any `on-headers` listeners
    // (e.g. express-session's Set-Cookie, compression's Content-Encoding
    // decision) before we read `ctx._headers` to ship.
    if (!this.headersSent) this.writeHead(this.statusCode)
    if (state.headersOnly) {
      cb()
      return
    }

    const target = targetOf(this)
    const empty = state.chunks.length === 0
    target._body = empty ? { kind: 'none' } : { kind: 'buffer', data: Buffer.concat(state.chunks) }
    target._written = !(empty && state.keepUnwritten)
    state.chunks = []
    cb()
  }

  override _destroy(err: Error | null, cb: (err?: Error | null) => void): void {
    // An unfinished stream must reach the client as a truncated response, not
    // as a complete one or as a connection that never ends.
    const out = stateOf(this).out
    if (out && !out.writableEnded) out.destroy(err ?? new Error('Response closed before it was complete'))
    cb(err)
  }

  /** Legacy `res.finished` flag some middleware still read. */
  get finished(): boolean {
    return this.writableEnded
  }
}

// Free-form surface: middleware adds props (`res.flush`, `res.locals`, …) and
// reads arbitrary keys. Declaration-merged so callers stay typed without an
// in-class index signature (which esbuild rejects).
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export interface IngeniumResShim { [key: string]: any }

const RES_STATE = new WeakMap<IngeniumResShim, ResState>()

/**
 * Let `http.OutgoingMessage.prototype.setHeader.call(res, ...)` work.
 *
 * WHY: the `cookies` package (behind `cookie-session`) goes around
 * `res.setHeader` whenever `res.set` exists, to undo what Express does there.
 * Node's own method keeps its headers under a private symbol that this shim
 * does not have, so the call threw, `cookie-session` swallowed the error and
 * the session cookie was never sent.
 *
 * This leans on Node internals: the symbol is found by its description, and
 * `_isLenientHeaderValidation` exists because newer versions ask it. Both are
 * checked once at load, so a Node release that changes them is reported at
 * startup instead of by sessions that silently stop working.
 */
function acceptNodeSetHeader(): boolean {
  const kOutHeaders = Object.getOwnPropertySymbols(new OutgoingMessage()).find((s) => s.description === 'kOutHeaders')
  if (!kOutHeaders) return false
  const proto = IngeniumResShim.prototype as unknown as Record<PropertyKey, unknown>
  Object.defineProperties(proto, {
    [kOutHeaders]: {
      configurable: true,
      get(this: IngeniumResShim) {
        // Node stores `headers[lowercased] = [name, value]`. Only code that goes
        // around the shim gets here, so ordinary requests never pay for the Proxy.
        return new Proxy(Object.create(null) as Record<string, unknown>, {
          set: (_bag, key, entry: unknown) => {
            // Anything else is not the storage this was written for. Throwing
            // loses one header; guessing would send a value as a header name.
            if (!Array.isArray(entry) || entry.length !== 2 || String(entry[0]).toLowerCase() !== key) {
              throw new TypeError('ingenium-compat: unexpected header storage in http.OutgoingMessage')
            }
            this.setHeader(entry[0] as string, entry[1] as HeaderValue)
            return true
          },
        })
      },
    },
    _isLenientHeaderValidation: { configurable: true, writable: true, value: () => false },
  })
  let received: unknown[] = []
  const probe = Object.create(IngeniumResShim.prototype, {
    setHeader: { value: (...args: unknown[]) => (received = args) },
  }) as OutgoingMessage
  const sent = ['a=1', 'b=2']
  let works = false
  try {
    OutgoingMessage.prototype.setHeader.call(probe, 'Set-Cookie', sent)
    works = received.length === 2 && received[0] === 'Set-Cookie' && received[1] === sent
  } catch {
    // `works` stays false.
  }
  if (!works) {
    // Leave nothing behind. A half-working hook is worse than none: it turned
    // cookie values into header names, and the whole response into a 500.
    delete proto[kOutHeaders]
    delete proto['_isLenientHeaderValidation']
  }
  return works
}

if (!acceptNodeSetHeader()) {
  try {
    process.emitWarning(
      'ingenium-compat: this Node.js version changed how http.OutgoingMessage stores headers. Middleware that ' +
        'calls OutgoingMessage.prototype.setHeader on `res` directly (the `cookies` package, and with it ' +
        '`cookie-session`) will not get its headers onto the response. Please report this.',
      { type: 'IngeniumCompatWarning' },
    )
  } catch {
    /* worker contexts may throw on emitWarning */
  }
}

function stateOf(res: IngeniumResShim): ResState {
  return RES_STATE.get(res)!
}

function targetOf(res: IngeniumResShim): ResponseTarget {
  const state = stateOf(res)
  if (!state.detached && (state.ctx._epoch !== state.epoch || isOrphaned(state.enclosing))) {
    // Too late for a snapshot: the values in there belong to someone else.
    state.detached = { _statusCode: 200, _headers: {}, _body: { kind: 'none' }, _written: false }
  }
  return state.detached ?? state.ctx
}

/**
 * @internal Cut the shim loose from the context. It keeps a copy of the status
 * and headers, because loggers read them from `'finish'`/`'close'` listeners
 * that may run after the context has gone back to the pool.
 */
export function detachResShim(res: IngeniumResShim): void {
  const state = stateOf(res)
  if (state.detached) return
  const { _headers } = targetOf(res)
  state.detached = { _statusCode: res.statusCode, _headers: { ..._headers }, _body: { kind: 'none' }, _written: false }
  state.reportedStatus = null
}

/** @internal `onStreaming` runs when the context has its final headers and a stream body. */
export function configureResShim(res: IngeniumResShim, onStreaming: () => void): void {
  stateOf(res).onStreaming = onStreaming
}

/** @internal See `ResState.keepUnwritten`. */
export function keepResShimUnwritten(res: IngeniumResShim): void {
  stateOf(res).keepUnwritten = true
}

/**
 * @internal Tell header listeners how long the replayed body is.
 *
 * WHY: under Express `res.send()` sets `Content-Length` before the headers are
 * committed, and `compression` reads it there to apply its `threshold`. A
 * native handler sets none (the adapter computes it), so every body counted as
 * "length unknown" and was compressed, however small. The header is taken back
 * once the listeners have seen it: left on the context, it would be wrong the
 * moment anything outside this wrapper changes the body.
 */
export function hintContentLength(res: IngeniumResShim, length: number): void {
  if (res.headersSent || res.hasHeader('content-length')) return
  const state = stateOf(res)
  state.lengthHint = String(length)
  res.setHeader('content-length', state.lengthHint)
}

/**
 * @internal Is anything waiting to hear how this response ends? Loggers
 * subscribe to `'finish'` and `'close'`, directly or through `on-finished`,
 * which listens on the socket. Header-only middleware (`cors`, `helmet`)
 * subscribes to nothing, and is spared the stream teardown.
 */
export function hasObservers(res: IngeniumResShim): boolean {
  return (
    res.listenerCount('finish') > 1 || // the wrapper's own listener is one
    res.listenerCount('close') > 0 ||
    res.listenerCount('end') > 0 ||
    res.socket.listenerCount('close') > 0
  )
}

/**
 * @internal The response was written by native code, and this shim only has
 * observers (`morgan`, `pino-http`). End it for them as a real stream would
 * end: `'finish'`, `writableEnded` and `'close'` all happen, and nothing
 * reaches the context, which already holds the response.
 *
 * Loggers read the status and headers from the shim after it is cut loose, so
 * the snapshot also gets the `Content-Length` that the adapter adds only on the
 * way out, and that Express would have set in `res.send()`. Not for a body that
 * is already encoded: `compression` removes the header, and a logger around it
 * prints none under Express either. (A logger *inside* a compressor finishes
 * before the compressor has run, and gets the length the handler wrote.)
 */
export function finishForObservers(res: IngeniumResShim): void {
  const state = stateOf(res)
  const live = targetOf(res)
  detachResShim(res)
  const seen = state.detached!
  if (
    live === state.ctx &&
    seen._headers['content-length'] === undefined &&
    seen._headers['content-encoding'] === undefined
  ) {
    const { _body: body, _statusCode: status } = state.ctx
    if (status !== 204 && status !== 304 && (body.kind === 'string' || body.kind === 'buffer')) {
      seen._headers['content-length'] = String(Buffer.byteLength(body.data))
    }
  }
  res.headersSent = true
  // The unpatched method: an observer has no business in the body path.
  ;(Writable.prototype.end as (this: Writable) => Writable).call(res)
}

/**
 * @internal The handler failed, and the error boundary will write the response
 * once this wrapper has rejected. End `res` for the middleware's sake, without
 * a body.
 *
 * WHY: under Express the error page goes out through the same `res`, so
 * `express-session` still saves the session and sets its cookie. Here the
 * error passes the middleware by: a handler that changed the session and then
 * threw lost the change. The headers it sets survive the boundary; the body
 * and the `_written` flag are left alone, because the boundary has to find the
 * failed response as the handler left it (it destroys an abandoned stream).
 */
export function endWithHeadersOnly(res: IngeniumResShim): void {
  stateOf(res).headersOnly = true
  res.end()
}

/**
 * @internal From here on `res.statusCode` is `status`, and the context's own
 * status is left alone.
 *
 * WHY: the middleware is about to be shown a failed request before the error
 * boundary has chosen its status, and the context still says 200. Writing the
 * expected status into the context instead would outlive a native middleware
 * that catches the error and answers by itself.
 */
export function reportStatus(res: IngeniumResShim, status: number): void {
  stateOf(res).reportedStatus = status
}

/** @internal Has this response been handed to the context as a stream? */
export function isStreaming(res: IngeniumResShim): boolean {
  return stateOf(res).out !== null
}

/**
 * @internal Commit the headers and give the context a live stream, so what the
 * middleware writes from here on reaches the client as it is produced.
 */
export function startStreaming(res: IngeniumResShim): void {
  const state = stateOf(res)
  const target = targetOf(res)
  if (state.out || target !== state.ctx) return
  if (!res.headersSent) res.writeHead(res.statusCode)
  const out = new PassThrough()
  // The adapter attaches its own handler later; an error before that must not
  // be an unhandled 'error' event.
  out.on('error', () => {})
  // The client went away: stop the producer too.
  out.once('close', () => {
    if (!out.writableEnded) res.destroy()
  })
  target._body = { kind: 'stream', data: out }
  target._written = true
  state.out = out
  for (const chunk of state.chunks) out.write(chunk)
  state.chunks = []
  state.onStreaming?.()
}

export function createResShim(ctx: IngeniumContext, socket?: ShimSocket): IngeniumResShim {
  return new IngeniumResShim(ctx, socket)
}
