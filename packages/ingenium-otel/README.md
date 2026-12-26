# ingenium-otel

OpenTelemetry tracing for [Ingenium](https://www.npmjs.com/package/ingenium).

> **Experimental.** The option names, the span attributes and the way the plugin
> is registered may change in any release before 0.1. Pin an exact version.

One SERVER span per request, named after the route pattern, with the stable HTTP
semantic conventions. `ingenium` and `@opentelemetry/api` are peer dependencies;
there is no other runtime dependency.

```sh
npm install ingenium ingenium-otel @opentelemetry/api
```

```ts
import { ingenium } from 'ingenium'
import { tracing } from 'ingenium-otel'

const app = ingenium({ requestTimeoutMs: 10_000 })
await app.register(tracing())

app.get('/users/:id', async (ctx) => loadUser(ctx.params.id))
await app.listen(3000)
```

The OpenTelemetry SDK is yours to set up: a tracer provider with an exporter, a
context manager and a propagator. `@opentelemetry/sdk-node` does all three.
Without an SDK the API is a no-op and so is this package. It does not matter
whether the SDK starts before or after the app is built.

## What a span looks like

| | |
|---|---|
| Name | `GET /users/:id`. The method alone when no route matched (a 404), `HTTP` for a method the conventions do not know. |
| Kind | `SERVER` |
| `http.request.method` | `GET`, `POST`, ... or `_OTHER`, with the original in `http.request.method_original` |
| `url.path` | the request path, without the query string |
| `url.scheme` | `ctx.protocol`, so it follows the app's `trustProxy` |
| `http.route` | the route pattern as registered; absent when no route matched |
| `http.response.status_code` | the status the app answered with |
| `error.type` | on a failed request: the class name of what was thrown, or the status code (`"503"`) when nothing was |
| `ingenium.request.aborted` | `true` when the client was gone before the response was complete |
| Status | `ERROR` for a 5xx, a timeout and a stream that failed part way. Unset otherwise, including for a 4xx, as the conventions prescribe for server spans. |
| Events | an `exception` event on a failed request, when there is an error to record: what was thrown, or what the stream failed with |

Not recorded: the query string (`url.query` is left out on purpose, it is where
tokens travel), request and response headers, the client address, bodies.

## Context

The trace context is taken from the request headers with the global propagator
(`traceparent` with the W3C propagator), so a request continues the trace of its
caller. A missing or malformed header starts a new trace.

The whole request runs with the span active: `onRequest` hooks, middleware, the
handler and `app.onError`. A span that any of them starts becomes a child:

```ts
app.get('/report', async () => {
  return tracer.startActiveSpan('build report', async (span) => {
    try {
      return await buildReport()
    } finally {
      span.end()
    }
  })
})
```

## When the span ends

Exactly once, when the request is really over:

| Ending | Span |
|---|---|
| Normal response | ends when the handler chain is done |
| Thrown error | ends after the error boundary, with the status it answered |
| No matching route | ends after the 404, named by the method alone |
| `requestTimeoutMs` exceeded | ends at the timeout with `ERROR` and `error.type: IngeniumTimeoutError`. The handler may still be running; spans it starts later belong to the same trace. |
| Client disconnected | ends when the handler chain is done, with `ingenium.request.aborted` |
| Stream or SSE response | ends when the stream has ended, not when the headers are sent |
| Stream cut by the client | ends when the stream is closed, with `ingenium.request.aborted`. For an event stream this is the normal ending. |

## Options

```ts
tracing({
  tracerProvider,            // default: the global provider
  ignore: (ctx) => ctx.path === '/healthz',   // no span for these requests
  recordExceptions: true,    // false: no exception event (message and stack) on failures
})
```

## Notes

- Register it on the app itself. `app.use(tracing())` and registration inside
  `app.scope()` are refused, because a span has to cover the error boundary and
  the request timeout, which middleware cannot.
- An app with tracing leaves Ingenium's dispatch fast path. An app that does
  not register it is not affected in any way.
- Requests the transport refuses before dispatch (a declared body over
  `maxRequestBytes`, malformed HTTP) and WebSocket upgrades get no span.
- Developed and tested against `@opentelemetry/api` 1.9 and the 2.x SDK packages.

See [docs/api/observability.md](https://github.com/IngeniumFramework/Ingenium/blob/main/docs/api/observability.md)
for `requestId()` and `accessLog()` in the core package, and for
`observeRequests()`, which this package is built on.

## License

MIT
