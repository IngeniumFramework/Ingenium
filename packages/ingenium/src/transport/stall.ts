import type { ServerResponse } from 'node:http'
import type { ServerHttp2Stream } from 'node:http2'
import { Buffer } from 'node:buffer'
import { MAX_TIMER_MS } from '../util/timers.ts'

/**
 * Default for `responseStallTimeoutMs`. Twice what nginx allows between two
 * writes, because a browser that pauses a download or a video stops reading too.
 */
const DEFAULT_RESPONSE_STALL_TIMEOUT_MS = 120_000

/**
 * Unit in which progress on an HTTP/2 stream is measured. Smaller slices would
 * tolerate slower clients but cost throughput: 16 KB made file downloads a third
 * slower on loopback, 64 KB (the chunk size of `fs` streams) makes no difference.
 */
const SLICE_BYTES = 65_536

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

/**
 * Disconnect an HTTP/1 client that stops reading its response.
 *
 * Node's socket timer does the measuring: it restarts whenever the kernel takes
 * more bytes, so a slow reader that keeps moving never trips it. It also fires
 * when nothing is being sent (a quiet event stream), which is not a stall.
 */
export function guardHttp1Response(res: ServerResponse, timeoutMs: number): void {
  if (timeoutMs > 0) res.setTimeout(timeoutMs, destroyIfStalled)
}

function destroyIfStalled(this: ServerResponse): void {
  if (this.socket !== null && this.socket.writableLength > 0) this.socket.destroy()
}

/** Write function for an HTTP/2 response; returns `false` when the caller should pause. */
export type StreamWriter = (chunk: string | Uint8Array) => boolean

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
 */
export function createStreamWriter(stream: ServerHttp2Stream, timeoutMs: number): StreamWriter {
  if (timeoutMs === 0) return (chunk) => stream.write(chunk)

  let pending = 0
  const timer = setTimeout(() => {
    // Nothing queued means that the handler has nothing to say right now.
    if (pending > 0) stream.destroy(new Error('client stopped reading the response'))
  }, timeoutMs)
  timer.unref()
  stream.once('close', () => clearTimeout(timer))

  const onFlushed = (): void => {
    pending--
    // refresh() would bring a cleared timer back to life.
    if (!stream.destroyed) timer.refresh()
  }
  const write = (chunk: string | Uint8Array): boolean => {
    // The time spent waiting for the handler does not count against the client.
    if (pending === 0 && !stream.destroyed) timer.refresh()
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
