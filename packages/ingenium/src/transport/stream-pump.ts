import type { Readable, Writable } from 'node:stream'
import { Buffer } from 'node:buffer'
import { ignoreError } from '../body/limit.ts'
import { SLICE_BYTES } from './stall.ts'

/** What a transport has to provide for {@link pumpBody}. */
export interface PumpTarget {
  /** `ServerResponse` or `ServerHttp2Stream`. */
  writable: Writable
  /** Send a chunk. Returns `false` when the source should pause until `'drain'`. */
  write(chunk: string | Uint8Array): boolean
  /** Send the status line and headers. May throw on an invalid header. */
  sendHeaders(): void
  /** Nothing was sent yet and the body failed: answer with a clean 500. */
  failBeforeHeaders(err: unknown): void
  /** The body failed part way: kill the exchange so the client sees truncation. */
  abort(err: unknown): void
  /** Declared `Content-Length`, when the handler set one. */
  expectedBytes: number | undefined
  /** Send the headers without waiting for the first byte (event streams). */
  eager: boolean
}

/** Raised when a stream body does not match the `Content-Length` it was sent with. */
class BodyLengthMismatchError extends Error {}

/**
 * Copy a handler's stream to the wire. Replaces `source.pipe(response)`, which
 * is unsafe on a server because it only covers the happy path:
 *
 * - A source error is not forwarded. It surfaced as an unhandled `'error'` and
 *   killed the process, so one missing file was a remote crash.
 * - A client disconnect does not stop the source. File descriptors and SSE
 *   producers stayed alive forever.
 *
 * `stream.pipeline()` handles both but destroys the response on error, which
 * rules out answering with a proper 500 when nothing has been sent yet. So the
 * headers are held back until the source yields its first byte or ends.
 *
 * A declared `Content-Length` is enforced, because on a keep-alive connection a
 * mismatch desynchronizes the client: with too few bytes the next response is
 * read as the rest of this body, with too many the excess is read as a response.
 *
 * A chunk larger than one slice (`Readable.from([buffer])` yields the whole
 * buffer at once) is handed over slice by slice, each when the one before has
 * drained. The transports tell a slow client from one that has stopped reading
 * by completed writes, and a single write of 20 MB completes only at the end.
 *
 * @returns a function that stops the transfer, for transports that learn about
 * a disconnect some other way.
 */
export function pumpBody(source: Readable, target: PumpTarget): () => void {
  const { writable, expectedBytes } = target
  let headersSent = false
  let settled = false
  let written = 0
  /** What is left of a chunk that is being sent in slices. The source is paused meanwhile. */
  let rest: Uint8Array | undefined
  /** The source ended while `rest` was still being sent: a paused stream still reports its end. */
  let endPending = false

  const cleanup = (): void => {
    settled = true
    source.off('data', onData)
    source.off('end', onEnd)
    source.off('error', onError)
    source.off('close', onSourceClose)
    writable.off('drain', onDrain)
    writable.off('close', onWritableClose)
    // Either side can still emit a late error after we stopped listening.
    source.on('error', ignoreError)
  }

  const fail = (err: unknown): void => {
    if (settled) return
    cleanup()
    if (!source.destroyed) source.destroy()
    if (headersSent) target.abort(err)
    else target.failBeforeHeaders(err)
  }

  const start = (): boolean => {
    try {
      target.sendHeaders()
      headersSent = true
      return true
    } catch (err) {
      fail(err)
      return false
    }
  }

  const onData = (chunk: unknown): void => {
    // Checked before the headers go out, so a bad first chunk is still a 500.
    if (typeof chunk !== 'string' && !(chunk instanceof Uint8Array)) {
      // An object-mode stream of records. `write()` would throw from inside
      // this event listener, which nothing can catch.
      fail(new TypeError(`response stream yielded ${typeof chunk}, expected string or Buffer`))
      return
    }
    if (expectedBytes !== undefined) {
      written += typeof chunk === 'string' ? Buffer.byteLength(chunk) : chunk.length
      if (written > expectedBytes) {
        fail(new BodyLengthMismatchError(`response body is longer than its Content-Length (${expectedBytes})`))
        return
      }
    }
    if (!headersSent && !start()) return
    if (chunk.length > SLICE_BYTES) {
      rest = typeof chunk === 'string' ? Buffer.from(chunk) : chunk
      source.pause()
      sendRest()
    } else if (!target.write(chunk)) source.pause()
  }

  const sendRest = (): void => {
    let more = true
    while (rest !== undefined && more) {
      const slice = rest.subarray(0, SLICE_BYTES)
      rest = rest.length > SLICE_BYTES ? rest.subarray(SLICE_BYTES) : undefined
      more = target.write(slice)
    }
    // Otherwise 'drain' continues, with the next slice or with the source.
    if (rest === undefined) {
      if (endPending) finish()
      else if (more) source.resume()
    }
  }

  const onEnd = (): void => {
    if (settled) return
    if (rest === undefined) finish()
    else endPending = true
  }

  const finish = (): void => {
    if (!headersSent && !start()) return
    if (expectedBytes !== undefined && written < expectedBytes) {
      fail(
        new BodyLengthMismatchError(
          `response body ended after ${written} of ${expectedBytes} declared bytes`,
        ),
      )
      return
    }
    cleanup()
    writable.end()
  }

  const onError = (err: Error): void => fail(err)
  const onSourceClose = (): void => {
    // After 'end' this is the source tidying up, not the body being cut short.
    if (!endPending) fail(source.errored ?? new Error('response stream closed before it ended'))
  }
  const onDrain = (): void => {
    if (rest !== undefined) sendRest()
    else source.resume()
  }
  const onWritableClose = (): void => {
    if (settled) return
    cleanup()
    if (!source.destroyed) source.destroy()
  }

  // Errors on the response side mean the client went away; 'close' follows and
  // does the cleanup. They still need a listener or they crash the process.
  writable.on('error', ignoreError)

  if (writable.destroyed) {
    onWritableClose()
    return onWritableClose
  }
  // The source may have finished or failed between `ctx.stream()` and now. Its
  // events are gone, so its state has to be read instead.
  if (source.errored) {
    fail(source.errored)
    return onWritableClose
  }
  if (source.readableEnded) {
    onEnd()
    return onWritableClose
  }
  if (source.destroyed) {
    onSourceClose()
    return onWritableClose
  }

  if (target.eager && !start()) return onWritableClose

  writable.on('drain', onDrain)
  writable.on('close', onWritableClose)
  source.on('end', onEnd)
  source.on('error', onError)
  source.on('close', onSourceClose)
  source.on('data', onData)
  return onWritableClose
}

/** Dispose of a stream body that will not be sent (HEAD, 204, 304, dead client). */
export function discardResponseStream(source: Readable): void {
  source.on('error', ignoreError)
  if (!source.destroyed) source.destroy()
}

/** Whether a response with this method and status is forbidden to carry a body. */
export function isBodyless(method: string, status: number): boolean {
  return method === 'HEAD' || status === 204 || status === 304
}

/** Whether a `Content-Type` value denotes a Server-Sent Events stream. */
export function isEventStream(contentType: string | string[] | undefined): boolean {
  return typeof contentType === 'string' && contentType.toLowerCase().startsWith('text/event-stream')
}
