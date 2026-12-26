import { STATUS_CODES } from 'node:http'
import { IngeniumError } from 'ingenium'

const CODES: Readonly<Record<number, string>> = {
  400: 'BAD_REQUEST',
  401: 'UNAUTHORIZED',
  403: 'FORBIDDEN',
  404: 'NOT_FOUND',
  413: 'PAYLOAD_TOO_LARGE',
  415: 'UNSUPPORTED_MEDIA_TYPE',
  502: 'BAD_GATEWAY',
  503: 'SERVICE_UNAVAILABLE',
  504: 'GATEWAY_TIMEOUT',
}

/**
 * Translate an Express-ecosystem HTTP error into an `IngeniumError`.
 *
 * WHY: `body-parser`, `csurf` and most others report failures as `http-errors`
 * objects carrying `status` and `expose`. Express answers with that status; our
 * error boundary only knows `IngeniumError`, so malformed JSON or an oversized
 * upload came back as a 500. Only 4xx errors marked `expose: true` qualify,
 * which is the library's own statement that the message is safe for clients.
 *
 * A 5xx other than 500 keeps its status too (`connect-timeout` answers 503, a
 * proxy 504). Its message goes with it only when the error says `expose: true`,
 * which someone has to set by hand: `http-errors` marks a 5xx `expose: false`,
 * and the client then gets the standard reason phrase instead. The `expose` field
 * has to be there at all, so that an upstream API error that merely carries a
 * `status` (a failed `fetch`) is not passed on to the client as if it were ours.
 *
 * The original is available as `cause`, and its fields (`type`, `limit`, ...)
 * are copied so an `onError` handler that checks `err.type` keeps working.
 */
export function toIngeniumError(err: unknown): unknown {
  if (!(err instanceof Error) || err instanceof IngeniumError) return err
  const raw = err as Error & { status?: unknown; statusCode?: unknown; expose?: unknown }
  const status = raw.status ?? raw.statusCode
  if (typeof status !== 'number' || typeof raw.expose !== 'boolean') return err
  const clientError = status >= 400 && status < 500 && raw.expose
  const serverError = status > 500 && status < 600
  if (!clientError && !serverError) return err

  const message = raw.expose ? err.message : (STATUS_CODES[status] ?? 'Error')
  const out = new IngeniumError(status, CODES[status] ?? `HTTP_${status}`, message, err)
  for (const key of Object.keys(raw)) {
    // `fields` would be serialized to the client by the default boundary.
    if (!(key in out) && key !== 'fields') {
      ;(out as unknown as Record<string, unknown>)[key] = (raw as unknown as Record<string, unknown>)[key]
    }
  }
  return out
}

/**
 * The status the default error boundary answers `err` with.
 *
 * WHY here: a middleware that is given its turn on a failed request (see
 * `endWithHeadersOnly`) reads `res.statusCode`, and the boundary has not run
 * yet. Without this it saw the 200 of the response that was never sent. An
 * `app.onError` that picks another status is not known at that point.
 */
export function statusOfError(err: unknown): number {
  const translated = toIngeniumError(err)
  if (!(translated instanceof IngeniumError)) return 500
  const status = translated.statusCode
  return Number.isInteger(status) && status >= 200 && status <= 599 ? status : 500
}
