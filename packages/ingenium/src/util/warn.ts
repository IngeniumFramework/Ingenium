/**
 * `process.emitWarning` that can never throw.
 *
 * Worker runtimes can throw from `emitWarning`, and most of the call sites that
 * use this run inside a `.catch()` or an event listener, where a second throw
 * would become an unhandled rejection and take the process down. Reporting a
 * problem must never be able to cause a bigger one.
 */
export function warnSafely(message: string, type?: string): void {
  try {
    if (type === undefined) process.emitWarning(message)
    else process.emitWarning(message, { type })
  } catch {
    /* worker runtimes can throw on emitWarning */
  }
}

/**
 * Best-effort text for an unknown thrown value. `throw null` and
 * `Promise.reject()` are legal, so `(err as Error).message` alone can itself
 * throw at exactly the moment we are trying to report a failure.
 */
export function describeError(err: unknown): string {
  try {
    const message = (err as { message?: unknown } | null | undefined)?.message
    return typeof message === 'string' && message.length > 0 ? message : String(err)
  } catch {
    return 'unknown error'
  }
}
