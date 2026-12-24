import { Readable } from 'node:stream'

/**
 * Convert a WinterCG `ReadableStream<Uint8Array>` (e.g. `Request.body` in
 * Bun) into a Node `Readable`. Uses the built-in `Readable.fromWeb` bridge.
 *
 * The returned stream is lazy: the WinterCG source is only pulled when the
 * Node consumer actually reads. This is critical so handlers that never
 * touch `ctx.body.*` pay nothing for the body bridge.
 */
export function webStreamToNodeReadable(rs: ReadableStream<Uint8Array>): Readable {
  // `Readable.fromWeb` is available in Node >= 17 and in Bun. The cast covers
  // a slight type mismatch between Node's `ReadableStream` and the lib-dom one.
  const readable = Readable.fromWeb(rs as Parameters<typeof Readable.fromWeb>[0])
  // A client that disconnects mid-upload errors the stream. If the handler never
  // reads the body nobody is listening, and that error would end the process.
  readable.on('error', ignoreError)
  return readable
}

/** What to do with a Node stream that became a response body. */
export interface BridgeOptions {
  /** Aborted when the client disconnects. */
  signal: AbortSignal
  /** The body failed after the response had started. */
  onError(err: unknown): void
  /**
   * The body is over, whichever way: it ended, failed, or the client left.
   * Called once, and before the stream is closed, while the runtime still
   * knows the request. For what was set up for the duration of the body.
   */
  onClose?: (() => void) | undefined
}

/**
 * Convert a Node `Readable` into a WinterCG `ReadableStream<Uint8Array>`
 * suitable for passing as the body of a `new Response()`.
 *
 * Hand-written instead of `Readable.toWeb` for two guarantees the server needs:
 * the source is destroyed when the client disconnects (`cancel`), so files and
 * SSE producers do not outlive the request, and it is paused while the client
 * is behind, so a slow reader cannot make the process buffer without limit.
 */
export function nodeReadableToWebStream(source: Readable, options: BridgeOptions): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder()
  let settled = false
  let teardown = (): void => {}
  // Covers a disconnect before the runtime starts reading the body, when it has
  // no reader to cancel.
  const stop = (): void => {
    if (settled) return
    teardown()
    if (!source.destroyed) source.destroy()
  }

  return new ReadableStream<Uint8Array>({
    start(controller) {
      const fail = (err: unknown): void => {
        if (settled) return
        teardown()
        if (!source.destroyed) source.destroy()
        controller.error(err)
        options.onError(err)
      }
      const onData = (chunk: unknown): void => {
        if (typeof chunk === 'string') controller.enqueue(encoder.encode(chunk))
        else if (chunk instanceof Uint8Array) controller.enqueue(chunk)
        else {
          fail(new TypeError(`response stream yielded ${typeof chunk}, expected string or Buffer`))
          return
        }
        if ((controller.desiredSize ?? 0) <= 0) source.pause()
      }
      const onEnd = (): void => {
        if (settled) return
        teardown()
        controller.close()
      }
      const onClose = (): void => fail(source.errored ?? new Error('response stream closed before it ended'))
      teardown = () => {
        settled = true
        source.off('data', onData)
        source.off('end', onEnd)
        source.off('error', fail)
        source.off('close', onClose)
        options.signal.removeEventListener('abort', stop)
        source.on('error', ignoreError)
        options.onClose?.()
      }
      options.signal.addEventListener('abort', stop)
      source.on('end', onEnd)
      source.on('error', fail)
      source.on('close', onClose)
      source.on('data', onData)
    },
    pull() {
      if (!settled) source.resume()
    },
    cancel: stop,
  })
}

/**
 * Resolve once a stream has produced something to send (or ended), reject if it
 * failed first. A `Response` commits its status when it is created, so this is
 * the last chance to turn a missing file into a 500 instead of a 200 that breaks
 * off. Nothing is consumed: the bytes stay in the stream's buffer.
 */
export function waitForFirstByte(source: Readable, signal: AbortSignal): Promise<void> {
  if (source.errored) return Promise.reject(source.errored)
  if (source.readableEnded || source.readableLength > 0) return Promise.resolve()
  if (source.destroyed) return Promise.reject(new Error('response stream closed before it ended'))
  return new Promise((resolve, reject) => {
    const done = (err?: unknown): void => {
      source.off('readable', onReady)
      source.off('end', onReady)
      source.off('error', done)
      source.off('close', onClose)
      signal.removeEventListener('abort', onReady)
      if (err === undefined) resolve()
      else reject(err)
    }
    const onReady = (): void => done()
    const onClose = (): void => done(new Error('response stream closed before it ended'))
    source.on('readable', onReady)
    source.on('end', onReady)
    source.on('error', done)
    source.on('close', onClose)
    signal.addEventListener('abort', onReady)
  })
}

/** Absorbs stream errors that have already been reported another way. */
export function ignoreError(): void {
  /* intentionally empty */
}
