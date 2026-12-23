import { Buffer } from 'node:buffer'
import { PassThrough } from 'node:stream'
import type { IngeniumContext } from '../context/context.ts'
import { assertByteLimit, ignoreError } from '../body/limit.ts'
import { warnSafely } from '../util/warn.ts'

/**
 * Strip CR and LF from a single-line SSE field value (`event`, `id`, comment).
 *
 * WHY: SSE frames are newline-delimited text. A `\n` (or a lone `\r`, which
 * spec-compliant EventSource clients also treat as a line terminator) embedded
 * in a field value would close the current field and let an attacker inject
 * additional SSE lines — a spoofed `event:`, a forged `id:`, or a `\n\n` that
 * terminates the frame and starts a whole fake event. This is the EventSource
 * analog of HTTP response splitting. The spec forbids newlines in field values,
 * so stripping them is both safe and correct. `data` is handled separately
 * (newlines there are legal and re-emitted as multiple `data:` lines).
 */
function stripNewlines(value: string): string {
  return value.replace(/[\r\n]/g, '')
}

/**
 * A single Server-Sent Event. The `data` field is required; if you pass an
 * object, it's `JSON.stringify`'d before being written. All other fields are
 * optional and serialized per the EventSource specification.
 *
 * @see https://html.spec.whatwg.org/multipage/server-sent-events.html
 */
export interface SseEvent {
  /** Payload. Strings are written verbatim; objects are JSON-encoded. */
  data: string | object
  /** Optional event name — populates `event:` field. */
  event?: string
  /** Optional event id — populates `id:` field. */
  id?: string
  /** Optional retry hint in milliseconds — populates `retry:` field. */
  retry?: number
}

/** Options for {@link sse}. */
export interface SseOptions {
  /**
   * How much unsent data (bytes) may pile up for a client that reads slower
   * than you send. Default 4 MiB. Once the backlog is over this, the next event
   * disconnects the client instead of being queued; an `EventSource` then
   * reconnects by itself. Without a limit, one stalled client makes the process
   * buffer every event until it runs out of memory. `Infinity` disables.
   *
   * Events sent before the handler returns do not count, because sending only
   * starts then. They are limited to 16 times this value (64 MiB), which only
   * stops a handler that never returns, such as `while (!stream.closed)`.
   */
  maxBufferedBytes?: number
}

/** Default for {@link SseOptions.maxBufferedBytes}. */
const DEFAULT_MAX_BUFFERED_BYTES = 4 * 1024 * 1024

/** Allowance for events queued before the handler returns, as a multiple of the above. */
const UNSENT_FACTOR = 16

/**
 * Handle for an open SSE connection. Returned by {@link sse}. Use `send()`
 * to push events, `comment()` for keep-alive frames, and `close()` to end
 * the response stream cleanly.
 */
export interface SseStream {
  /**
   * Send a single event. A bare string is treated as `{ data: <string> }`.
   *
   * Returns `false` when the client is falling behind (or the stream is
   * closed), like `Writable.write()`: a producer that can wait or skip events
   * should do so. Ignoring it is safe, see {@link SseOptions.maxBufferedBytes}.
   *
   * Do not wait for `true` inside the handler itself: nothing is sent until the
   * handler returns, so start a long-running producer without awaiting it.
   */
  send(event: SseEvent | string): boolean
  /** Write a comment line (`: <text>`). Useful for heartbeats / keep-alive. */
  comment(text: string): void
  /** End the response stream. Subsequent calls are no-ops. */
  close(): void
  /** Whether the underlying stream has been closed (locally or by the client). */
  readonly closed: boolean
}

/**
 * Open a Server-Sent Events response on the given context. Sets the
 * appropriate headers (`Content-Type: text/event-stream`, no caching, no
 * proxy buffering) and wires a `PassThrough` into `ctx.stream()`.
 *
 * @example
 *   app.get('/events', (ctx) => {
 *     const stream = sse(ctx)
 *     stream.send({ event: 'hello', data: { msg: 'world' } })
 *     setTimeout(() => stream.close(), 1000)
 *   })
 */
export function sse(ctx: IngeniumContext, options: SseOptions = {}): SseStream {
  const maxBuffered = options.maxBufferedBytes ?? DEFAULT_MAX_BUFFERED_BYTES
  assertByteLimit('maxBufferedBytes', maxBuffered)
  const passthrough = new PassThrough()
  passthrough.on('error', ignoreError)

  // SSE headers — set BEFORE ctx.stream() so the adapter can flush them.
  ctx.set('cache-control', 'no-cache')
  ctx.set('connection', 'keep-alive')
  // Disable proxy buffering (nginx-specific but harmless elsewhere).
  ctx.set('x-accel-buffering', 'no')

  ctx.stream(passthrough, 'text/event-stream; charset=utf-8')

  let closed = false
  passthrough.on('close', () => {
    closed = true
  })
  // The adapter pauses us while the socket is full. `write()` alone notices one
  // event too late, because the event that filled the socket passed straight
  // through and left nothing queued here.
  let paused = false
  passthrough.on('pause', () => {
    paused = true
  })
  passthrough.on('resume', () => {
    paused = false
  })

  // Bytes queued since the transport began to read. Everything before that piled
  // up because the handler was still running, which is not the client's fault.
  let queuedSinceStart = 0

  function disconnect(reason: string): false {
    closed = true
    passthrough.destroy()
    warnSafely(`ingenium.sse: ${reason}`, 'IngeniumSseBackpressureWarning')
    return false
  }

  function write(chunk: string): boolean {
    if (closed) return false
    if (!passthrough.writable) {
      closed = true
      return false
    }
    // Compares the backlog BEFORE this event, so a single event larger than the
    // limit still reaches a client that is keeping up.
    const queued = passthrough.writableLength + passthrough.readableLength
    // `null` until something starts to consume the stream.
    if (passthrough.readableFlowing === null) {
      if (queued > maxBuffered * UNSENT_FACTOR) {
        return disconnect(
          `a handler queued more than ${maxBuffered * UNSENT_FACTOR} bytes of events without returning; ` +
            'nothing is sent until it returns, so run the producer without awaiting it',
        )
      }
    } else {
      // Events leave in order, so what is left of the early ones goes first.
      if (Math.min(queued, queuedSinceStart) > maxBuffered) {
        return disconnect(`disconnected a client that fell more than ${maxBuffered} bytes behind`)
      }
      queuedSinceStart += Buffer.byteLength(chunk)
    }
    return passthrough.write(chunk) && !paused
  }

  return {
    get closed(): boolean {
      return closed
    },

    send(eventOrString: SseEvent | string): boolean {
      if (closed) return false
      const evt: SseEvent =
        typeof eventOrString === 'string' ? { data: eventOrString } : eventOrString

      let frame = ''
      // event/id are single-line fields — strip injected CR/LF (see stripNewlines).
      if (evt.event !== undefined) frame += `event: ${stripNewlines(evt.event)}\n`
      if (evt.id !== undefined) frame += `id: ${stripNewlines(evt.id)}\n`
      // retry must be a finite number; ignore anything else so a non-numeric
      // value (untyped JS callers) can't be concatenated into the frame.
      if (typeof evt.retry === 'number' && Number.isFinite(evt.retry) && evt.retry >= 0) {
        frame += `retry: ${Math.floor(evt.retry)}\n`
      }

      // JSON.stringify returns undefined for undefined and functions, which
      // untyped callers do pass; send an empty event instead of throwing.
      const dataStr =
        typeof evt.data === 'string' ? evt.data : (JSON.stringify(evt.data) ?? '')
      // Spec: split on newlines, emit one `data:` line per chunk. Normalize CRLF
      // and lone CR to LF first so an embedded `\r` can't act as a frame
      // terminator on spec-compliant clients.
      const lines = dataStr.replace(/\r\n?/g, '\n').split('\n')
      for (const line of lines) {
        frame += `data: ${line}\n`
      }
      frame += '\n'
      return write(frame)
    },

    comment(text: string): void {
      if (closed) return
      // Comment lines start with ':'. Strip CR/LF so attacker-supplied comment
      // text can't break out of the comment and inject event fields. Use \n\n
      // terminator to flush.
      write(`: ${stripNewlines(text)}\n\n`)
    },

    close(): void {
      if (closed) return
      closed = true
      passthrough.end()
    },
  }
}
