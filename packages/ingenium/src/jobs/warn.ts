/** Render an unknown thrown value without ever throwing ourselves. */
function describeError(err: unknown): { message: string; detail: string | undefined } {
  try {
    if (err instanceof Error) return { message: err.message, detail: err.stack }
    return { message: String(err), detail: undefined }
  } catch {
    return { message: 'unknown error', detail: undefined }
  }
}

/**
 * Surface a failure from background work (queue workers, stores, cron
 * handlers). There is no request to answer and no caller to reject, so without
 * this the error would vanish. A warning rather than an 'error' event because a
 * bad job must not take the process down.
 */
export function warnBackground(type: string, context: string, err: unknown): void {
  const { message, detail } = describeError(err)
  try {
    process.emitWarning(
      `ingenium: ${context}: ${message}`,
      detail !== undefined ? { type, detail } : { type },
    )
  } catch {
    /* worker contexts may throw on emitWarning */
  }
}
