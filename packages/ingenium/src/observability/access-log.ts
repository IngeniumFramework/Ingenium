import type { IngeniumContext } from '../context/context.ts'
import type { IngeniumPlugin } from '../plugin/types.ts'
import { observeRequests, type RequestOutcome, type RequestSummary } from './observe.ts'
import { REDACTED, redactQuery, sanitizeLogValue, secretNameMatcher, TRUNCATED } from './sanitize.ts'

/**
 * One request, as it is handed to the logger. Every string in it that came
 * from the client has had its control characters escaped and its length
 * capped, so a logger may print the values as they are.
 */
export interface AccessLogRecord {
  /** HTTP method. */
  method: string
  /** Request path without the query string. Absent with `path: false`. */
  path?: string
  /**
   * Pattern of the matched route (`/users/:id`), `null` when no route matched.
   * Group and count by this, not by `path`, which is different for every id.
   */
  route: string | null
  /** Status the app answered with. */
  status: number
  /** Milliseconds from arrival to the end of the response body. */
  durationMs: number
  /** Response body size in bytes, `null` when it is not known (most streams). */
  bytes: number | null
  /** `ok`, `error` (5xx or a failed stream), `timeout` or `aborted` (client left). */
  outcome: RequestOutcome
  /** `ctx.state.requestId`, when `requestId()` or the app set one. */
  requestId?: string
  /**
   * What was thrown, by `code` (`NOT_FOUND`, `ECONNREFUSED`) or else by class
   * name (`TypeError`). Never the message: messages quote user input and
   * connection strings.
   */
  error?: string
  /** Query string with secret values redacted. Only with `query: true`. */
  query?: string
  /** `ctx.ip`. Only with `ip: true`. */
  ip?: string
  /** The request headers named in `requestHeaders`, secrets redacted. */
  requestHeaders?: Record<string, string>
  /** The response headers named in `responseHeaders`, secrets redacted. */
  responseHeaders?: Record<string, string>
}

/**
 * Where records go. `pino()`, `console` and a three-line test double all fit:
 * the record first, a fixed message second.
 *
 * A 5xx, a failed stream and a timeout go to `error`, a 4xx to `warn`, the rest
 * to `info`. A logger without `warn` or `error` gets those on `info` as well.
 */
export interface AccessLogger {
  info(record: AccessLogRecord, message: string): void
  warn?(record: AccessLogRecord, message: string): void
  error?(record: AccessLogRecord, message: string): void
}

/** Options for {@link accessLog}. */
export interface AccessLogOptions {
  /** Default: one JSON object per line on stdout. */
  logger?: AccessLogger
  /**
   * Return `true` to leave a request out, such as a health check that a load
   * balancer sends every second. Runs when the request arrives.
   */
  skip?: (ctx: IngeniumContext) => boolean
  /**
   * Include the raw request path. Default `true`. Turn it off when paths
   * themselves carry secrets (`/reset/<token>`); `route` is logged either way.
   */
  path?: boolean
  /**
   * Include the query string. Default `false`: query strings carry tokens,
   * e-mail addresses and search terms. When on, the values of parameters that
   * look like credentials are replaced with `[REDACTED]`.
   */
  query?: boolean
  /** Include the client address (`ctx.ip`). Default `false`: it is personal data. */
  ip?: boolean
  /**
   * Names of request headers to include. Default none. `authorization`,
   * `cookie`, `proxy-authorization` and other credential headers are redacted
   * even when named here.
   */
  requestHeaders?: readonly string[]
  /** Names of response headers to include. Default none. `set-cookie` is redacted. */
  responseHeaders?: readonly string[]
  /**
   * More header and query parameter names to redact, case ignored, on top of
   * the built-in list. The built-in list cannot be shortened.
   */
  redact?: readonly string[]
}

/** The second argument of every logger call. Fixed, so that it can be filtered on. */
const MESSAGE = 'request'

// Longest values kept. Generous for real traffic, small enough that a client
// cannot use the log as a place to store megabytes.
const MAX_PATH = 2048
const MAX_QUERY = 2048
const MAX_HEADER = 1024
const MAX_SHORT = 256

type Level = 'info' | 'warn' | 'error'

/** Writes JSON lines to stdout. No dependency, and what log shippers expect. */
const stdoutLogger: AccessLogger = {
  info: (record) => writeLine('info', record),
  warn: (record) => writeLine('warn', record),
  error: (record) => writeLine('error', record),
}

function writeLine(level: Level, record: AccessLogRecord): void {
  // `JSON.stringify` escapes whatever is left of quotes, backslashes and
  // newlines, so a record is always exactly one line.
  process.stdout.write(
    JSON.stringify({ level, time: new Date().toISOString(), msg: MESSAGE, ...record }) + '\n',
  )
}

function nameList(option: string, value: readonly string[] | undefined): string[] {
  if (value === undefined) return []
  if (!Array.isArray(value) || value.some((name) => typeof name !== 'string' || name.length === 0)) {
    throw new TypeError(`ingenium: accessLog({ ${option} }) must be an array of names`)
  }
  return value.map((name) => name.toLowerCase())
}

/** A short label for a thrown value that is safe to log. */
function errorLabel(error: unknown): string {
  const code = (error as { code?: unknown } | null | undefined)?.code
  if (typeof code === 'string' && code.length > 0) return sanitizeLogValue(code, MAX_SHORT)
  if (error instanceof Error) {
    const name = error.constructor?.name
    return sanitizeLogValue(typeof name === 'string' && name.length > 0 ? name : 'Error', MAX_SHORT)
  }
  // `throw 'a string'`, `Promise.reject()`.
  return 'non-error'
}

/**
 * `error` for what the server got wrong, `warn` for what the client got wrong.
 * A client that hung up is neither: for an event stream it is the normal way to
 * end, and `outcome` is there for whoever wants to count the others.
 */
function levelOf(summary: RequestSummary): Level {
  if (summary.outcome === 'error' || summary.outcome === 'timeout') return 'error'
  if (summary.outcome === 'ok' && summary.status >= 400) return 'warn'
  return 'info'
}

/** What `settled` copies off the context for `end`. */
interface Captured {
  requestId?: string
  query?: string
  ip?: string
  requestHeaders?: Record<string, string>
  responseHeaders?: Record<string, string>
}

/**
 * Log one structured record per request: method, route pattern, status,
 * duration, size, request ID and how the request ended.
 *
 * A plugin and not middleware, on purpose. Middleware finishes before the error
 * boundary picks the status of a failed request and is abandoned when
 * `requestTimeoutMs` fires, so a middleware logger reports thrown errors as
 * 200 and never reports timeouts at all. This is registered around the whole
 * request (see {@link observeRequests}) and logs exactly once whichever way a
 * request ends; a stream or SSE response is logged when the stream is over.
 *
 * Safe by default: no query string, no headers, no client address and never a
 * body. Each of the first three is an option, and turning one on does not turn
 * redaction off.
 *
 * @example
 *   app.use(requestId())
 *   await app.register(accessLog())                       // JSON lines on stdout
 *   await app.register(accessLog({ logger: pino() }))     // or your logger
 */
export function accessLog(options: AccessLogOptions = {}): IngeniumPlugin {
  const logger = options.logger ?? stdoutLogger
  if (logger === null || typeof logger !== 'object' || typeof logger.info !== 'function') {
    throw new TypeError('ingenium: accessLog({ logger }) must have an info(record, message) method')
  }
  const skip = options.skip
  if (skip !== undefined && typeof skip !== 'function') {
    throw new TypeError('ingenium: accessLog({ skip }) must be a function')
  }
  const withPath = options.path !== false
  const withQuery = options.query === true
  const withIp = options.ip === true
  const requestHeaders = nameList('requestHeaders', options.requestHeaders)
  const responseHeaders = nameList('responseHeaders', options.responseHeaders)
  const isSecret = secretNameMatcher(nameList('redact', options.redact))
  const needsCapture = withQuery || withIp || requestHeaders.length > 0 || responseHeaders.length > 0

  const pick = (
    names: readonly string[],
    bag: Readonly<Record<string, string | string[] | undefined>>,
  ): Record<string, string> | undefined => {
    let out: Record<string, string> | undefined
    for (const name of names) {
      const value = bag[name]
      if (value === undefined) continue
      out ??= {}
      out[name] = isSecret(name)
        ? REDACTED
        : sanitizeLogValue(Array.isArray(value) ? value.join(', ') : String(value), MAX_HEADER)
    }
    return out
  }

  return (target) => {
    observeRequests<Captured | null>(target, {
      // `null`: this request is not logged.
      start: (ctx) => (skip !== undefined && skip(ctx) ? null : {}),

      settled(captured, ctx) {
        if (captured === null) return
        const id = ctx.state?.requestId
        if (typeof id === 'string' && id.length > 0) captured.requestId = sanitizeLogValue(id, MAX_SHORT)
        if (!needsCapture) return
        if (withQuery && ctx.rawQuery.length > 0) {
          // Cut before redacting, so that the cap also bounds that work. A
          // secret that straddles the cut is redacted by its name, which
          // comes first.
          const cut = ctx.rawQuery.length > MAX_QUERY
          const raw = cut ? ctx.rawQuery.slice(0, MAX_QUERY) : ctx.rawQuery
          const query = sanitizeLogValue(redactQuery(raw, isSecret), MAX_QUERY)
          // Redaction can shorten the text below the cap; the mark still has
          // to say that parameters are missing.
          captured.query = cut && !query.endsWith(TRUNCATED) ? query + TRUNCATED : query
        }
        if (withIp) captured.ip = sanitizeLogValue(ctx.ip, MAX_SHORT)
        const fromRequest = pick(requestHeaders, ctx.headers)
        if (fromRequest !== undefined) captured.requestHeaders = fromRequest
        const fromResponse = pick(responseHeaders, ctx._headers)
        if (fromResponse !== undefined) captured.responseHeaders = fromResponse
      },

      end(captured, summary) {
        if (captured === null) return
        // Built in the order a person reads a line in: what, where, how it went.
        const record: AccessLogRecord = {
          method: sanitizeLogValue(summary.method, MAX_SHORT),
          ...(withPath ? { path: sanitizeLogValue(summary.path, MAX_PATH) } : null),
          route: summary.route,
          status: summary.status,
          durationMs: Math.round(summary.durationMs * 1000) / 1000,
          bytes: summary.bytes,
          outcome: summary.outcome,
        }
        if (summary.error !== undefined) record.error = errorLabel(summary.error)
        Object.assign(record, captured)

        const level = levelOf(summary)
        // Called on the logger: pino's methods need their `this`.
        if (level === 'error' && typeof logger.error === 'function') logger.error(record, MESSAGE)
        else if (level !== 'info' && typeof logger.warn === 'function') logger.warn(record, MESSAGE)
        else logger.info(record, MESSAGE)
      },
    })
  }
}
