import { Readable, type Writable } from 'node:stream'
import { Buffer } from 'node:buffer'
import { IngeniumBadRequestError, IngeniumError, IngeniumPayloadTooLargeError } from '../errors.ts'

/** Uniform 413 so every enforcement point reports the ceiling the same way. */
export function bodyTooLarge(maxBytes: number): IngeniumPayloadTooLargeError {
  return new IngeniumPayloadTooLargeError(`Request body exceeded ${maxBytes} bytes`)
}

/**
 * Reject a limit that would silently switch itself off.
 *
 * Every size check is a comparison, and every comparison with `NaN` is false,
 * so `Number(process.env.MAX_BODY)` with the variable unset used to mean "no
 * limit at all". `Infinity` stays legal because it is an explicit opt-out.
 */
export function assertByteLimit(name: string, value: number): void {
  if (typeof value !== 'number' || !(value >= 0)) {
    throw new RangeError(`ingenium: ${name} must be a non-negative number, got ${String(value)}`)
  }
}

/**
 * Resolve `TransportHooks.maxRequestBytes`. `undefined` means "no cap" because
 * adapters and fixtures that predate the hook never set it.
 */
export function resolveMaxRequestBytes(value: number | undefined): number {
  if (value === undefined) return Number.POSITIVE_INFINITY
  assertByteLimit('maxRequestBytes', value)
  return value
}

const DIGITS_RE = /^\d+$/

/**
 * Parse a `Content-Length` header. Only the RFC 9110 grammar (`1*DIGIT`) counts:
 * `Number()` alone also accepts `-1`, `1.5`, `1e3`, `0x10` and blank strings,
 * which would feed a bogus value into buffer sizing and cap checks.
 *
 * Returns `undefined` for a missing or malformed header (the byte cap then
 * polices the actual bytes). A well-formed value too large for a double is
 * clamped rather than dropped, so it still trips the ceiling.
 */
export function parseContentLength(raw: unknown): number | undefined {
  if (typeof raw !== 'string' || !DIGITS_RE.test(raw)) return undefined
  const n = Number(raw)
  return Number.isSafeInteger(n) ? n : Number.MAX_SAFE_INTEGER
}

/**
 * The parts of `IncomingMessage` / `ServerHttp2Stream` that reveal a truncated
 * request. `node:http2` emits a plain `'end'` when the peer resets a stream
 * mid-body, so "the stream ended" alone does not prove the body is whole.
 */
interface RequestStreamState {
  /** `IncomingMessage`: the whole message was received and parsed. */
  complete?: boolean
  /** Set by both runtimes when the peer went away early. */
  aborted?: boolean
  /** `Http2Stream`: non-zero once the stream was reset. */
  rstCode?: number
}

/** Whether a source that has ended or closed was cut off by the peer. */
function wasTruncated(source: Readable): boolean {
  const s = source as Readable & RequestStreamState
  if (s.complete === false) return true
  return s.aborted === true || (typeof s.rstCode === 'number' && s.rstCode !== 0)
}

/** 400 for a body the client never finished sending. */
export function bodyAborted(cause?: unknown): IngeniumError {
  if (cause instanceof IngeniumError) return cause
  return new IngeniumBadRequestError('Request body was aborted before it was fully received', cause)
}

/**
 * Subscribe to a request source, reporting exactly one outcome.
 *
 * `onDone(null)` means the complete body arrived; `onDone(err)` means it never
 * will. The three ways a request can die (`'error'`, a truncated `'end'`, and a
 * bare `'close'`) all have to be watched: `node:http` only emits `'error'` on an
 * abort when someone listens, a stream that was destroyed before we subscribed
 * emits nothing at all, and `node:http2` ends the readable side cleanly on a
 * reset. Missing any one of them hangs the handler or accepts half a body.
 *
 * @returns a function that detaches every listener.
 */
export function consumeSource(
  source: Readable,
  onData: (chunk: Buffer) => void,
  onDone: (err: IngeniumError | null) => void,
): () => void {
  let settled = false
  const detach = (): void => {
    settled = true
    source.off('data', onChunk)
    source.off('end', onEnd)
    source.off('error', onError)
    source.off('close', onClose)
  }
  const finish = (err: IngeniumError | null): void => {
    if (settled) return
    detach()
    // A source can still emit 'error' after it told us it is done (a late RST
    // on an h2 stream). Nobody else is listening, so absorb it.
    source.on('error', ignoreError)
    onDone(err)
  }
  // Custom sources (tests, `Readable.from`) may yield strings.
  const onChunk = (chunk: Buffer | string): void =>
    onData(typeof chunk === 'string' ? Buffer.from(chunk) : chunk)
  const onEnd = (): void => finish(wasTruncated(source) ? bodyAborted() : null)
  const onError = (err: Error): void => finish(bodyAborted(err))
  const onClose = (): void => finish(bodyAborted())

  // Already over before we arrived: no event will ever fire.
  if (source.readableEnded) {
    finish(wasTruncated(source) ? bodyAborted() : null)
    return detach
  }
  if (source.errored || source.destroyed) {
    finish(bodyAborted(source.errored ?? undefined))
    return detach
  }
  source.on('end', onEnd)
  source.on('error', onError)
  source.on('close', onClose)
  source.on('data', onChunk)
  return detach
}

/** Absorbs stream errors that have already been reported another way. */
export function ignoreError(): void {
  /* intentionally empty */
}

/**
 * Stop caring about a request body without breaking the connection: keep the
 * bytes flowing into the void so the response can still be delivered and the
 * next request on the socket can be parsed.
 */
export function discardSource(source: Readable): void {
  source.on('error', ignoreError)
  if (!source.destroyed) source.resume()
}

/**
 * What `ctx.body.stream()` hands out: a view of the request body that enforces
 * the size cap and reports an aborted upload.
 *
 * Deliberately NOT a `Transform` that the source is piped into:
 *
 * - `pipe()` starts pulling at once, so a handler that never read its body left
 *   the request paused at the high-water mark and wedged the keep-alive
 *   connection. This class does not touch the source until the first read.
 * - `pipe()` forwards neither errors nor a premature close, so an aborted upload
 *   hung every consumer.
 *
 * Because `pipe()` has that same flaw downstream, destinations are tracked and
 * destroyed on failure; otherwise `ctx.body.stream().pipe(file)` would keep the
 * file open forever after an abort. Not with `{ end: false }`: that says the
 * destination outlives this request, and no client may close a shared one.
 *
 * Used for bodies with a `Content-Length` as well. The raw request would be
 * enough for the cap, but `node:http` does not close what it was piped into, and
 * `node:http2` reports a reset upload as complete.
 */
export class RequestBodyStream extends Readable {
  private total = 0
  private detach: (() => void) | null = null
  private readonly destinations = new Set<Writable>()

  constructor(
    private readonly source: Readable,
    private readonly maxBytes: number,
  ) {
    super()
    // The cap is tripped by remote input. Without a listener of our own, a
    // handler that forgot one would let any client crash the process.
    this.on('error', (err: Error) => {
      for (const dest of this.destinations) {
        if (dest.destroyed) continue
        // The failure was caused by the client. Raised on a destination without
        // an 'error' listener it would end the process, and `.pipe(file)` is
        // usually written without one. Added only now, so that the errors of
        // the destination itself (a full disk) are not hidden.
        dest.on('error', ignoreError)
        dest.destroy(err)
      }
    })
  }

  override pipe<T extends NodeJS.WritableStream>(destination: T, options?: { end?: boolean }): T {
    if (options?.end !== false) this.destinations.add(destination as unknown as Writable)
    return super.pipe(destination, options)
  }

  override unpipe(destination?: NodeJS.WritableStream): this {
    if (destination === undefined) this.destinations.clear()
    else this.destinations.delete(destination as unknown as Writable)
    return super.unpipe(destination)
  }

  override _read(): void {
    if (this.detach === null) {
      this.detach = consumeSource(
        this.source,
        (chunk) => {
          this.total += chunk.length
          if (!(this.total <= this.maxBytes)) {
            this.destroy(bodyTooLarge(this.maxBytes))
            return
          }
          if (!this.push(chunk)) this.source.pause()
        },
        (err) => {
          if (err) this.destroy(err)
          else this.push(null)
        },
      )
      return
    }
    if (!this.source.destroyed) this.source.resume()
  }

  override _destroy(err: Error | null, callback: (error?: Error | null) => void): void {
    this.detach?.()
    // Drain instead of destroying: destroying an IncomingMessage also destroys
    // the socket, and the 413 still has to travel over it.
    discardSource(this.source)
    callback(err)
  }
}
