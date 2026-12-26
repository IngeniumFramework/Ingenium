# Observability: request IDs, access log, request observers

Source: [`packages/ingenium/src/observability/`](../../packages/ingenium/src/observability). Tracing lives in the companion package [`ingenium-otel`](../../packages/ingenium-otel).

```ts
import { requestId, accessLog, observeRequests } from 'ingenium'
import type {
  RequestIdOptions,
  AccessLogOptions, AccessLogRecord, AccessLogger,
  RequestObserver, RequestSummary, RequestOutcome,
} from 'ingenium'
```

```ts
const app = ingenium({ requestTimeoutMs: 10_000 })
app.use(requestId())                // ctx.state.requestId + X-Request-Id on the response
await app.register(accessLog())     // one JSON line per request on stdout
```

Nothing here is on by default, and an app that uses none of it runs exactly the code it ran before: `requestId()` is plain middleware, and the other two are behind a flag that is computed when the app composes. See [What it costs](#what-it-costs).

---

## `requestId(options?)`

Middleware. Gives every request an ID, puts it in `ctx.state.requestId`, and sets it as a response header.

```ts
app.use(requestId())

app.get('/orders/:id', (ctx) => {
  log.info({ requestId: ctx.state.requestId }, 'loading order')
  return loadOrder(ctx.params.id)
})
```

Add it before any middleware that may answer the request itself. The header is set before the rest of the chain runs and survives the error boundary, so 404, 4xx, 5xx and timeout responses carry it too.

| Option | Default | |
|---|---|---|
| `header` | `'x-request-id'` | Header that carries the ID, in both directions. |
| `responseHeader` | same as `header` | Response header name, or `false` to send none. |
| `acceptInbound` | `false` | Whether to keep the ID the request arrived with. See below. |
| `maxLength` | `128` | Longest inbound ID that is kept. At most 1024. |
| `generate` | `crypto.randomUUID()` | `(ctx) => string` for requests that did not bring an acceptable ID. |

### Inbound IDs are not trusted by default

A request ID ends up in every log line and in a response header. A client that can choose it can make its requests look like someone else's in your logs, and can try to smuggle line breaks or megabytes into them. So:

- `acceptInbound: false` (default): the inbound header is not read. Every request gets a fresh UUID.
- `acceptInbound: 'trusted-proxy'`: the inbound ID is kept only when the peer that connected to the app is one of the proxies named by the app's [`trustProxy`](./app.md#ingeniumappoptions) option, which is the same test `ctx.ip` applies before it believes `X-Forwarded-For`. Use this behind a load balancer that assigns the ID. Without `trustProxy` on the app, nothing is accepted.
- `acceptInbound: true`: the inbound ID is kept whoever sent it. Only for services that untrusted clients cannot reach.

In the last two modes the ID still has to pass a strict check: at most `maxLength` characters, starting with a letter or digit, and made of `A-Z a-z 0-9 _ . : = + / -` only. That covers UUIDs, ULIDs, hex and base64 IDs and `X-Amzn-Trace-Id`. An ID that fails is replaced by a generated one, never repaired or truncated. A header that was sent twice fails as well.

A `generate` function must return 1 to 255 printable ASCII characters without spaces. Anything else is replaced by a UUID and reported once as an `IngeniumRequestIdWarning`.

## `accessLog(options?)`

A plugin that logs one structured record per request.

```ts
await app.register(accessLog())                    // JSON lines on stdout
await app.register(accessLog({ logger: pino() }))  // or your logger
```

```json
{"level":"info","time":"2026-12-26T10:12:03.511Z","msg":"request","method":"GET","path":"/users/42","route":"/users/:id","status":200,"durationMs":1.204,"bytes":27,"outcome":"ok","requestId":"0b0f6c0e-7d0c-4a55-9d0e-3c1f4a6f2b11"}
```

### Why it is a plugin and not middleware

`app.use(accessLog())` fails every request with an error that names the fix. A middleware logger cannot be correct in this framework, for three reasons:

- The status of a failed request is chosen by the error boundary (and by `app.onError`) after the middleware chain has unwound. A middleware logger records thrown errors as 200.
- When `requestTimeoutMs` fires, the client gets its 503 while the middleware is still waiting on a handler that may never return. A middleware logger records nothing.
- A stream or SSE response is still being sent long after the handler, and the middleware, are done.

`accessLog()` is registered around the whole request instead (see [`observeRequests`](#observerequestsapp-observer)) and logs exactly once in each of these endings:

| Ending | `status` | `outcome` | Logged |
|---|---|---|---|
| Normal response | as answered | `ok` | when the handler chain is done |
| Thrown error | what the boundary or `app.onError` answered | `error` for 5xx, else `ok` | after the boundary |
| No matching route | 404 or 405 | `ok` | after the boundary, `route: null` |
| `requestTimeoutMs` exceeded | 503 | `timeout` | at the timeout, not when the handler returns |
| Client disconnected before the answer | what the app decided | `aborted` | when the handler chain is done |
| Stream or SSE response | as answered | `ok` | when the stream has ended |
| Stream cut by the client | as answered | `aborted` | when the stream is closed |
| Stream that fails part way | as answered | `error` | when the stream fails |

### The record

| Field | | |
|---|---|---|
| `method` | always | |
| `path` | unless `path: false` | Raw request path, no query string. |
| `route` | always | Pattern of the matched route as registered, such as `/users/:id`. `null` when no route matched. |
| `status` | always | |
| `durationMs` | always | From arrival to the end of the response body. |
| `bytes` | always | Response body size. `null` for a stream, unless it declared a `Content-Length` and reached its end. |
| `outcome` | always | `ok`, `error`, `timeout` or `aborted`. |
| `requestId` | when set | `ctx.state.requestId`. |
| `error` | when something was thrown | The error's `code` (`NOT_FOUND`, `ECONNREFUSED`) or else its class name (`TypeError`). Never the message. |
| `query` | with `query: true` | Query string, secrets redacted. |
| `ip` | with `ip: true` | `ctx.ip`. |
| `requestHeaders` | with `requestHeaders: [...]` | The named headers, secrets redacted. |
| `responseHeaders` | with `responseHeaders: [...]` | The named headers, secrets redacted. |

Group and count by `route`, not by `path`. A path is different for every user id, which makes it useless as a metric label and expensive as an index key.

Level: `error` for the outcomes `error` and `timeout`, `warn` for a 4xx, `info` for the rest. A client that hangs up is `info`: it is not a fault of the server, and for an event stream it is the normal way to end.

### Safe by default

Without options a record holds no query string, no headers, no client address and no body. The first three can be turned on one by one; there is no option for bodies.

| Option | Default | |
|---|---|---|
| `logger` | JSON lines on stdout | See [The logger](#the-logger). |
| `skip` | none | `(ctx) => boolean`, called when the request arrives. `true` leaves it out (health checks). |
| `path` | `true` | `false` drops the raw path, for apps whose paths carry secrets (`/reset/<token>`). |
| `query` | `false` | Include the query string. |
| `ip` | `false` | Include `ctx.ip`. It is personal data in most jurisdictions. |
| `requestHeaders` | none | Names of request headers to include. |
| `responseHeaders` | none | Names of response headers to include. |
| `redact` | none | More header and query parameter names to redact. |

Turning a field on does not turn redaction off. The value of a header or query parameter is replaced with `[REDACTED]` when its name, case ignored:

- is one of `authorization`, `proxy-authorization`, `cookie`, `set-cookie`, `auth`, `code`, `jwt`, `key`, `otp`, `pass`, `pin`, `pwd`, `session`, `sid`, `sig`;
- or contains `token`, `secret`, `passw`, `credential`, `signature`, `sessid` or `sessionid` (also with `_` or `-` before `id`), or `api`, `access` or `private` followed by `key` (`access_token`, `x-csrf-token`, `client_secret`, `X-Amz-Signature`, `x-api-key`);
- or is listed in `redact`.

The built-in list cannot be shortened. Query parameter names are decoded before they are tested, and `;` counts as a separator like `&`. The list is a safety net, not a guarantee: a secret under a name it does not know (`?k=...`) is logged, so add your own names to `redact`, and keep `query` off if you cannot list them.

Every string that comes from the client (method, path, query, header values, request ID) has its control characters, line separators (U+2028, U+2029) and bidirectional overrides written as visible `\uXXXX` text before it reaches the logger, and is cut to a fixed length (2048 characters for path and query, 1024 for a header, 256 for the others). A request therefore cannot start a second log line or hide text in one, whatever the logger does with the values.

### The logger

```ts
interface AccessLogger {
  info(record: AccessLogRecord, message: string): void
  warn?(record: AccessLogRecord, message: string): void
  error?(record: AccessLogRecord, message: string): void
}
```

`pino()`, `console` and a test double with one method all satisfy it. The message is always `'request'`. A logger without `warn` or `error` receives those records on `info`. There is no dependency on any logging library.

A logger that throws does not fail the request. The first failure is reported as an `IngeniumObserverWarning`.

## `observeRequests(app, observer)`

The seam under `accessLog()` and `ingenium-otel`, for metrics and error-reporting integrations that have the same problem: they need to know how each request really ended.

```ts
observeRequests<{ startedAt: number }>(app, {
  start: (ctx) => ({ startedAt: Date.now() }),
  end(state, summary) {
    histogram.observe({ route: summary.route ?? 'unmatched', status: summary.status }, summary.durationMs)
  },
})
```

```ts
interface RequestObserver<S> {
  start(ctx: IngeniumContext): S
  around?(state: S, next: () => Promise<void>): Promise<void>
  settled?(state: S, ctx: IngeniumContext): void
  end(state: S, summary: RequestSummary): void
}

interface RequestSummary {
  method: string
  path: string
  route: string | null
  status: number
  outcome: 'ok' | 'error' | 'timeout' | 'aborted'
  error: unknown            // what was thrown, or what a stream failed with; undefined otherwise
  durationMs: number
  bytes: number | null
}
```

- `start` runs when the request arrives, before hooks, routing and middleware. What it returns is handed to the other calls.
- `around` runs the request inside something, such as `AsyncLocalStorage.run`. Hooks, middleware, the handler and `app.onError` all run inside it. The request runs exactly once whatever `around` does with `next`.
- `settled` runs when the response is decided and not yet sent. It is the last moment `ctx` belongs to this request: copy what `end` needs. By the time a stream has ended, the context is serving another request.
- `end` runs exactly once per `start`, when the request is over.

When more than one applies, `outcome` is the first of `timeout`, `aborted`, `error`. `ctx.halt()` is a way to answer and is not reported as `error`. A thrown 4xx is reported in `error` while `outcome` stays `ok`.

Observers nest in registration order, the first one outermost. An observer that throws never fails a request; the first failure is reported as an `IngeniumObserverWarning` and that request goes on unobserved.

`observeRequests` throws a `TypeError` when it is not given the app itself. Inside `app.scope()` there is no way to observe only the requests of that scope, and pretending otherwise would be a trap.

### Limits

- A request the transport refuses before dispatch is not observed: a declared `Content-Length` over `maxRequestBytes`, or malformed HTTP. Neither reaches the app.
- WebSocket upgrades are not observed.
- A request that fails because the app could not be composed (a plugin rejected) is not observed.
- With no `requestTimeoutMs`, a handler that never returns is never reported. Set a timeout.
- `aborted` is detected for the Node HTTP/1 and HTTP/2 transports. On other transports a client that leaves before a buffered response is reported as `ok`; stream responses are detected everywhere.
- A stream body that fails before its first byte is reported with the status the app set, while the client receives a 500 from the transport.
- `bytes` of a stream is not counted. Counting would mean listening to the stream's data, which would start it flowing before the transport is ready to send it.

## What it costs

`requestId()` is ordinary middleware: one UUID, one header, one property on `ctx.state`. It does not take an app off the dispatch fast path.

`accessLog()`, `observeRequests()` and `tracing()` take the app off the fast path, as hooks and `requestTimeoutMs` do. An app that registers none of them pays nothing: the flag is computed at compose time and is part of the fast-path condition, so the fast path contains no new instruction. The route pattern is recorded only in apps that have an observer. See [ADR 0010](../adr/0010-observability.md).

## Warnings

| Type | Emitted when |
|---|---|
| `IngeniumObserverWarning` | A request observer (`accessLog`'s logger or `skip`, an `observeRequests` callback) threw. Once per observer. |
| `IngeniumRequestIdWarning` | `requestId({ generate })` returned a value that cannot be sent as a header. Once per middleware. |
