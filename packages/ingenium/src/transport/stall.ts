import type { ServerResponse } from 'node:http'
import type { ServerHttp2Stream } from 'node:http2'
import type { Socket } from 'node:net'
import { Buffer } from 'node:buffer'
import { MAX_TIMER_MS } from '../util/timers.ts'

/**
 * Default for `responseStallTimeoutMs`. Twice what nginx allows between two
 * writes, because a browser that pauses a download or a video stops reading too.
 */
const DEFAULT_RESPONSE_STALL_TIMEOUT_MS = 120_000

/**
 * Unit in which progress of a response is measured: the slowest client tolerated
 * is one that takes a slice per timeout. Smaller slices would tolerate slower
 * clients but cost throughput: 16 KB made file downloads a third slower on
 * loopback, 64 KB (the chunk size of `fs` streams) makes no difference.
 */
export const SLICE_BYTES = 65_536

/** Validate a timeout option. Out-of-range timers fire at once instead of late. */
export function resolveDuration(name: string, value: number): number {
  if (typeof value !== 'number' || !(value >= 0 && value <= MAX_TIMER_MS)) {
    throw new RangeError(`ingenium: ${name} must be between 0 and ${MAX_TIMER_MS}, got ${String(value)}`)
  }
  return value
}

export function resolveStallTimeout(value: number | undefined): number {
  return resolveDuration('responseStallTimeoutMs', value ?? DEFAULT_RESPONSE_STALL_TIMEOUT_MS)
}

/** Write function for a response; returns `false` when the caller should pause until `'drain'`. */
export type StreamWriter = (chunk: string | Uint8Array) => boolean

// ───── HTTP/1 ───────────────────────────────────────────────────────────────

/**
 * Start the clock for an HTTP/1 response whose bytes are waiting for the client.
 * Returns the function to call whenever the client has taken some.
 *
 * Node's own socket timer used to do this, and was wrong twice. It judges
 * progress by the write queue of the socket's handle, which for TLS is not the
 * queue that drains (and on Windows no queue drains before a write is complete),
 * so a healthy client on a slow link lost any download that took longer than two
 * timeouts. And it belongs to the connection, not to the response: it stayed
 * armed after the response and then ran against the handler of the next request.
 *
 * So the timer is ours and lives exactly as long as the response is being
 * written (`'close'` on a response means done, also on a kept-alive connection).
 * Progress is something every platform reports the same way: a write of at most
 * one slice has completed.
 */
function watchHttp1(res: ServerResponse, conn: Socket, timeoutMs: number): () => void {
  let done = false
  const timer = setTimeout(() => {
    if (done || conn.destroyed || res.writableFinished) return
    if (res.socket === null) {
      // A pipelined response waits here for the one before it. That one has its
      // own watch if the client is the reason, and no 'close' reaches this one
      // if the connection drops, hence the check of `conn` above.
      timer.refresh()
      return
    }
    // Nothing queued: a quiet event stream, or a refused upload being drained.
    if (conn.writableLength > 0) conn.destroy()
  }, timeoutMs)
  timer.unref()
  res.once('close', () => {
    done = true
    clearTimeout(timer)
  })
  // refresh() would bring a cleared timer back to life.
  return () => {
    if (!done) timer.refresh()
  }
}

/**
 * Watch a response that has just been written, if any of it is still waiting.
 *
 * Costs two property reads when nothing is (measured: 2 ns): a response that the
 * kernel took in one go, which is any small response to a client that is
 * reading, leaves the socket's queue empty and gets no timer. Over TLS a write
 * never completes synchronously, so every response there pays for a timer and
 * a `'close'` listener (measured: 0.11 µs to arm and clear).
 */
export function guardHttp1Response(res: ServerResponse, conn: Socket, timeoutMs: number): void {
  if (timeoutMs === 0 || (res.socket !== null && conn.writableLength === 0)) return
  watchHttp1(res, conn, timeoutMs)
}

/**
 * End an HTTP/1 response with a body that is held in full.
 *
 * A large body is handed over one slice at a time, the next when the previous
 * one has drained. Written in one piece it gives no sign of life until its last
 * byte is out, which for a slow client can be minutes: sockets merge whatever is
 * queued into a single write, so slices handed over all at once would not
 * report any earlier either.
 *
 * The round trip per slice costs throughput where there is plenty: 24 MiB bodies
 * on loopback went from 5.5 to 3.8 GiB/s, over TLS from 1.6 to 1.1. Bodies of up
 * to one slice are written as before.
 */
export function endHttp1Response(
  res: ServerResponse,
  conn: Socket,
  body: string | Uint8Array,
  timeoutMs: number,
): void {
  if (timeoutMs === 0 || body.length <= SLICE_BYTES) {
    res.end(body)
    guardHttp1Response(res, conn, timeoutMs)
    return
  }
  const bytes = typeof body === 'string' ? Buffer.from(body) : body
  const progress = watchHttp1(res, conn, timeoutMs)
  let offset = 0
  const next = (): void => {
    progress()
    while (!res.destroyed) {
      const slice = bytes.subarray(offset, (offset += SLICE_BYTES))
      if (offset >= bytes.length) {
        res.off('drain', next)
        res.end(slice)
        return
      }
      // A slice is as large as the socket's buffer or larger, so this is the
      // normal exit: `'drain'` then means that the client has taken the slice.
      if (!res.write(slice)) return
    }
  }
  res.on('drain', next)
  next()
}

/**
 * Write function for an HTTP/1 response that is streamed. Chunks arrive one by
 * one with backpressure (see `pumpBody`, which also cuts large ones into
 * slices), so each completed write is a sign that the client is reading.
 */
export function createHttp1Writer(res: ServerResponse, conn: Socket, timeoutMs: number): StreamWriter {
  if (timeoutMs === 0) return (chunk) => res.write(chunk)
  const progress = watchHttp1(res, conn, timeoutMs)
  let pending = 0
  const onFlushed = (): void => {
    pending--
    progress()
  }
  return (chunk) => {
    // The time spent waiting for the handler does not count against the client.
    if (pending === 0) progress()
    pending++
    return res.write(chunk, onFlushed)
  }
}

// ───── HTTP/2 ───────────────────────────────────────────────────────────────

/** When each stream last completed a write. Read by the session's queue limit. */
const lastFlush = new WeakMap<ServerHttp2Stream, number>()

/**
 * Whether the client took a slice of this stream's response within the last
 * `withinMs`. A response that has not completed a write yet has not.
 */
export function isTakingData(stream: ServerHttp2Stream, now: number, withinMs: number): boolean {
  const at = lastFlush.get(stream)
  return at !== undefined && now - at <= withinMs
}

/**
 * Write to an HTTP/2 stream, and reset it when the client stops taking data.
 *
 * Flow control lets a client open a stream with a zero window and never enlarge
 * it. One connection could so hold 100 responses with their buffers and file
 * descriptors for as long as it liked.
 *
 * Progress has to be tracked per stream (one moving stream must not vouch for 99
 * stuck ones), and the only per-stream signal Node offers is that a write has
 * completed. Large chunks are therefore sent in slices: without that, a slow but
 * healthy download of one 2 MB buffer would look stuck until its last byte. The
 * slowest client tolerated is one that takes a slice per timeout.
 *
 * Slices and their bookkeeping do not depend on the timeout: the session's queue
 * limit needs to know which streams are moving when the timeout is disabled too.
 */
export function createStreamWriter(stream: ServerHttp2Stream, timeoutMs: number): StreamWriter {
  let pending = 0
  let timer: NodeJS.Timeout | undefined
  if (timeoutMs > 0) {
    timer = setTimeout(() => {
      // Nothing queued means that the handler has nothing to say right now.
      if (pending > 0) stream.destroy(new Error('client stopped reading the response'))
    }, timeoutMs)
    timer.unref()
    stream.once('close', () => clearTimeout(timer))
  }

  const onFlushed = (): void => {
    pending--
    lastFlush.set(stream, Date.now())
    // refresh() would bring a cleared timer back to life.
    if (timer !== undefined && !stream.destroyed) timer.refresh()
  }
  const write = (chunk: string | Uint8Array): boolean => {
    // The time spent waiting for the handler does not count against the client.
    if (timer !== undefined && pending === 0 && !stream.destroyed) timer.refresh()
    pending++
    return stream.write(chunk, onFlushed)
  }

  return (chunk) => {
    if (chunk.length <= SLICE_BYTES) return write(chunk)
    // Node would merge the queued slices back into one write through `_writev`.
    // Having none is a supported state of a Writable: it then writes one by one.
    ;(stream as { _writev?: unknown })._writev = null
    const bytes = typeof chunk === 'string' ? Buffer.from(chunk) : chunk
    let more = true
    for (let i = 0; i < bytes.length; i += SLICE_BYTES) more = write(bytes.subarray(i, i + SLICE_BYTES))
    return more
  }
}
