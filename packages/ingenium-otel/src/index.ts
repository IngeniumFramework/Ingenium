/**
 * ingenium-otel: OpenTelemetry tracing for Ingenium. EXPERIMENTAL.
 *
 * ```ts
 * import { ingenium } from 'ingenium'
 * import { tracing } from 'ingenium-otel'
 *
 * const app = ingenium()
 * await app.register(tracing())
 * ```
 *
 * The OpenTelemetry SDK (tracer provider, exporter, context manager,
 * propagator) is the application's to set up. This package only talks to
 * `@opentelemetry/api`, so without an SDK it does nothing and costs little.
 *
 * @packageDocumentation
 */
import {
  context,
  propagation,
  ROOT_CONTEXT,
  SpanKind,
  SpanStatusCode,
  trace,
  type Attributes,
  type Context,
  type Span,
  type TextMapGetter,
  type TracerProvider,
} from '@opentelemetry/api'
import { observeRequests, type IngeniumContext, type IngeniumPlugin, type RequestSummary } from 'ingenium'

/** Reported as the instrumentation scope of every span. Kept equal to package.json by a test. */
export const VERSION = '0.0.8'

/** Options for {@link tracing}. */
export interface TracingOptions {
  /**
   * Where spans go. Default: the global provider, looked up lazily, so it does
   * not matter whether the SDK is started before or after the app is built.
   */
  tracerProvider?: TracerProvider
  /**
   * Return `true` for requests that should get no span, such as health
   * checks. Their handlers still run inside whatever context was active, but
   * nothing is extracted from their headers.
   */
  ignore?: (ctx: IngeniumContext) => boolean
  /**
   * Add an `exception` event (type, message, stack) to the span when a request
   * fails with a thrown error. Default `true`. Turn it off if error messages
   * in your app can hold data that must not reach the tracing backend.
   */
  recordExceptions?: boolean
}

/**
 * Methods the HTTP semantic conventions know. Anything else is reported as
 * `_OTHER`, because the method is a span name and a metric label, and HTTP/2
 * lets a client send any token it likes.
 */
const KNOWN_METHODS: ReadonlySet<string> = new Set([
  'CONNECT',
  'DELETE',
  'GET',
  'HEAD',
  'OPTIONS',
  'PATCH',
  'POST',
  'PUT',
  'QUERY',
  'TRACE',
])

/** Reads propagation headers from `ctx.headers`, whose names are lowercase. */
const headerGetter: TextMapGetter<IngeniumContext['headers']> = {
  keys: (carrier) => Object.keys(carrier),
  // Propagators other than W3C ask for mixed-case names (`X-B3-TraceId`).
  get: (carrier, key) => carrier[key.toLowerCase()],
}

/** What a request carries from `start` to `end`. */
interface Traced {
  span: Span
  /** The extracted parent context with the span set as active. */
  context: Context
  /** First word of the span name: the method, or `HTTP` for an unknown one. */
  name: string
}

/**
 * The class of a thrown value, for `error.type`. The constructor's name and
 * not `error.name`: the conventions ask for a type, and an `Error` subclass
 * that never set `name` would otherwise be reported as plain `Error`.
 */
function errorType(error: unknown): string {
  if (error instanceof Error) {
    const name = error.constructor?.name
    return typeof name === 'string' && name.length > 0 ? name : error.name || 'Error'
  }
  return typeof error
}

function finish(span: Span, name: string, summary: RequestSummary, recordExceptions: boolean): void {
  if (summary.route !== null) {
    span.setAttribute('http.route', summary.route)
    // Low cardinality by construction: a pattern, never the raw path.
    span.updateName(`${name} ${summary.route}`)
  }
  span.setAttribute('http.response.status_code', summary.status)

  if (summary.outcome === 'aborted') {
    // Not an error of the server's, and for an event stream the normal end,
    // so the status stays unset. The conventions have no attribute for it.
    span.setAttribute('ingenium.request.aborted', true)
    return
  }
  // Per the HTTP conventions a SERVER span is an error for a 5xx only: a 4xx
  // is the client's mistake, also when it was produced by throwing.
  if (summary.outcome !== 'error' && summary.outcome !== 'timeout') return

  const thrown = summary.error !== undefined
  span.setAttribute('error.type', thrown ? errorType(summary.error) : String(summary.status))
  span.setStatus({ code: SpanStatusCode.ERROR })
  if (thrown && recordExceptions) {
    const error = summary.error
    // `recordException` takes an Error or a string, and people throw anything.
    span.recordException(error instanceof Error ? error : String(error))
  }
}

/**
 * Trace every request of an app: one SERVER span per request, named
 * `METHOD /route/:pattern`, with the stable HTTP semantic conventions
 * (`http.request.method`, `url.path`, `url.scheme`, `http.route`,
 * `http.response.status_code`, `error.type`).
 *
 * The trace context is extracted from the request headers with the global
 * propagator, and the whole request (hooks, middleware, handler, error
 * handler) runs with the span active, so spans made downstream become its
 * children. That needs a context manager, which every Node SDK installs.
 *
 * The span ends when the request does, in every case: after the error
 * boundary has answered, when `requestTimeoutMs` fired, when the client hung
 * up, and for a streamed or SSE response when the stream is over.
 *
 * The query string is never recorded (`url.query` is left out on purpose: it
 * is where tokens travel), and neither are headers or the client address.
 *
 * Register it on the app itself. An app with tracing leaves the dispatch fast
 * path; an app without it is not affected in any way.
 *
 * @example
 *   await app.register(tracing())
 *   await app.register(tracing({ ignore: (ctx) => ctx.path === '/healthz' }))
 */
export function tracing(options: TracingOptions = {}): IngeniumPlugin {
  const ignore = options.ignore
  if (ignore !== undefined && typeof ignore !== 'function') {
    throw new TypeError('ingenium-otel: tracing({ ignore }) must be a function')
  }
  const recordExceptions = options.recordExceptions !== false
  // The global accessor hands out a proxy that resolves the real provider on
  // first use, so taking it here does not pin a no-op tracer.
  const tracer = (options.tracerProvider ?? trace).getTracer('ingenium-otel', VERSION)

  return (target) => {
    observeRequests<Traced | null>(target, {
      start(ctx) {
        if (ignore !== undefined && ignore(ctx)) return null
        const parent = propagation.extract(ROOT_CONTEXT, ctx.headers, headerGetter)
        const known = KNOWN_METHODS.has(ctx.method)
        const name = known ? ctx.method : 'HTTP'
        const attributes: Attributes = {
          'http.request.method': known ? ctx.method : '_OTHER',
          'url.path': ctx.path,
          'url.scheme': ctx.protocol,
        }
        if (!known) attributes['http.request.method_original'] = ctx.method
        // Until the route is known the name is the method alone. Samplers see
        // these attributes; the route arrives too late for them.
        const span = tracer.startSpan(name, { kind: SpanKind.SERVER, attributes }, parent)
        return { span, context: trace.setSpan(parent, span), name }
      },

      around: (traced, next) => (traced === null ? next() : context.with(traced.context, next)),

      end(traced, summary) {
        if (traced === null) return
        try {
          if (traced.span.isRecording()) finish(traced.span, traced.name, summary, recordExceptions)
        } finally {
          // Whatever went wrong above, a span that never ends is never exported.
          traced.span.end()
        }
      },
    })
  }
}
