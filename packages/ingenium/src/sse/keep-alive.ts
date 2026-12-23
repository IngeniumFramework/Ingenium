import type { SseStream } from './sse.ts'

/**
 * Send a `:keepalive` comment to the given SSE stream every `intervalMs`
 * milliseconds. Returns a cancellation function.
 *
 * The interval is automatically cancelled when the stream closes — but
 * callers should still hold onto the cancel function for explicit cleanup
 * (e.g. on a separate teardown signal).
 *
 * The internal timer is `unref()`'d so it won't keep the Node event loop
 * alive on its own.
 *
 * @example
 *   const stream = sse(ctx)
 *   startKeepAlive(stream, 15_000) // stops by itself when the client leaves
 */
export function startKeepAlive(
  stream: SseStream,
  intervalMs = 15_000,
): () => void {
  // setInterval turns NaN, zero, negatives and anything above 2^31-1 into a 1 ms
  // interval, which floods the client instead of keeping it alive.
  if (typeof intervalMs !== 'number' || !(intervalMs > 0 && intervalMs <= 2 ** 31 - 1)) {
    throw new RangeError(
      `ingenium: keep-alive interval must be between 1 and ${2 ** 31 - 1} ms, got ${String(intervalMs)}`,
    )
  }
  let cancelled = false

  const timer = setInterval(() => {
    if (cancelled || stream.closed) {
      clearInterval(timer)
      return
    }
    stream.comment('keepalive')
  }, intervalMs)

  if (typeof timer.unref === 'function') timer.unref()

  // Best-effort: clear the interval as soon as we observe the stream closing.
  // The interval also self-clears via the closed-check above, but this
  // shortens the window before the next tick fires.
  const watcher = setInterval(() => {
    if (stream.closed) {
      clearInterval(timer)
      clearInterval(watcher)
    }
  }, Math.max(50, Math.min(intervalMs, 1000)))
  if (typeof watcher.unref === 'function') watcher.unref()

  return () => {
    if (cancelled) return
    cancelled = true
    clearInterval(timer)
    clearInterval(watcher)
  }
}
