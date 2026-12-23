import { IngeniumError } from 'ingenium'

const CODES: Readonly<Record<number, string>> = {
  400: 'BAD_REQUEST',
  401: 'UNAUTHORIZED',
  403: 'FORBIDDEN',
  404: 'NOT_FOUND',
  413: 'PAYLOAD_TOO_LARGE',
  415: 'UNSUPPORTED_MEDIA_TYPE',
}

/**
 * Translate an Express-ecosystem client error into an `IngeniumError`.
 *
 * WHY: `body-parser`, `csurf` and most others report failures as `http-errors`
 * objects carrying `status` and `expose`. Express answers with that status; our
 * error boundary only knows `IngeniumError`, so malformed JSON or an oversized
 * upload came back as a 500. Only 4xx errors marked `expose: true` qualify,
 * which is the library's own statement that the message is safe for clients.
 *
 * The original is available as `cause`, and its fields (`type`, `limit`, ...)
 * are copied so an `onError` handler that checks `err.type` keeps working.
 */
export function toIngeniumError(err: unknown): unknown {
  if (!(err instanceof Error) || err instanceof IngeniumError) return err
  const raw = err as Error & { status?: unknown; statusCode?: unknown; expose?: unknown }
  const status = raw.status ?? raw.statusCode
  if (raw.expose !== true || typeof status !== 'number' || !(status >= 400 && status < 500)) return err

  const out = new IngeniumError(status, CODES[status] ?? `HTTP_${status}`, err.message, err)
  for (const key of Object.keys(raw)) {
    // `fields` would be serialized to the client by the default boundary.
    if (!(key in out) && key !== 'fields') {
      ;(out as unknown as Record<string, unknown>)[key] = (raw as unknown as Record<string, unknown>)[key]
    }
  }
  return out
}
