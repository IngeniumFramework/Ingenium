# Errors

Every framework-emitted error extends `IngeniumError`. The default error boundary serializes any `IngeniumError` as `{ error, code, fields? }` with the matching HTTP status. Anything else becomes a 500, without its message in production.

```ts
import {
  IngeniumError,
  IngeniumNotFoundError,
  IngeniumUnauthorizedError,
  IngeniumMethodNotAllowedError,
  IngeniumPayloadTooLargeError,
  IngeniumValidationError,
  IngeniumBadRequestError,
  IngeniumHeaderInjectionError,
  IngeniumUnserializableError,
  IngeniumTimeoutError,
  IngeniumHaltError,
  IngeniumCsrfError,
} from 'ingenium'
```

## `IngeniumError` — base class

```ts
class IngeniumError extends Error {
  readonly statusCode: number
  readonly code: string                  // UPPER_SNAKE_CASE
  readonly cause?: unknown
  constructor(statusCode: number, code: string, message: string, cause?: unknown)
}
```

`name` is set from the constructor (`new.target.name`) so subclasses identify themselves correctly in stack traces. Use this base when defining your own framework-aware error classes — anything extending it is recognized by the default boundary.

## Built-in subclasses

### `IngeniumNotFoundError` — 404

```ts
class IngeniumNotFoundError extends IngeniumError {
  constructor(message?: string)  // default 'Not Found'
}
// statusCode 404, code 'NOT_FOUND'
```

Thrown by the framework when no route matches the request path. Override the message to expose more context (`new IngeniumNotFoundError('User not found')`).

### `IngeniumUnauthorizedError` — 401

```ts
class IngeniumUnauthorizedError extends IngeniumError {
  constructor(message?: string)  // default 'Unauthorized'
}
// statusCode 401, code 'UNAUTHORIZED'
```

Throw from auth middleware or decorators when the request lacks valid credentials.

### `IngeniumMethodNotAllowedError` — 405

```ts
class IngeniumMethodNotAllowedError extends IngeniumError {
  readonly allowed: readonly string[]
  constructor(allowed: readonly string[], message?: string)  // default 'Method Not Allowed'
}
// statusCode 405, code 'METHOD_NOT_ALLOWED'
```

Thrown when a route path matched but no handler is registered for the request's method. The default boundary writes the `Allow` response header from `allowed` automatically (`'GET, POST, OPTIONS'`-style).

### `IngeniumPayloadTooLargeError` — 413

```ts
class IngeniumPayloadTooLargeError extends IngeniumError {
  constructor(message?: string)  // default 'Payload Too Large'
}
// statusCode 413, code 'PAYLOAD_TOO_LARGE'
```

Thrown by `ctx.body.json/text/urlencoded/buffer/multipart` when the body exceeds `maxBytes`, or by `ctx.body.multipart` when a single file exceeds `maxFileSize`, and by any way of reading the body when it exceeds `maxRequestBytes`. The response carries `Connection: close`.

### `IngeniumValidationError` — 422

```ts
class IngeniumValidationError extends IngeniumError {
  readonly fields: Record<string, string>
  constructor(fields: Record<string, string>, message?: string)  // default 'Validation Failed'
}
// statusCode 422, code 'VALIDATION_FAILED'
```

Thrown by `ctx.body.json(schema)` when the parsed value fails validation. Each entry in `fields` maps a dot-joined field path to a human-readable message; the empty path becomes `'_'`. The `fields` map is included in the default boundary's serialized response.

### `IngeniumBadRequestError` — 400

```ts
class IngeniumBadRequestError extends IngeniumError {
  constructor(message?: string, cause?: unknown)  // default 'Bad Request'
}
// statusCode 400, code 'BAD_REQUEST'
```

Thrown for malformed input — invalid JSON, body already consumed, missing body, malformed multipart, missing `Content-Type` for multipart, an upload that breaks off, etc.

### Others

| Class | Status and code | Thrown when |
|---|---|---|
| `IngeniumTimeoutError` | 503 `REQUEST_TIMEOUT` | Hooks, middleware and the handler together exceed `requestTimeoutMs`. |
| `IngeniumCsrfError` | 403 `CSRF_FAILED` | The CSRF check fails. |
| `IngeniumHaltError` | any `HALT` | `ctx.halt(status, body?)`. The boundary sends `body` as it is. |
| `IngeniumHeaderInjectionError` | 500 `HEADER_INJECTION` | A response header contains a line break. |
| `IngeniumUnserializableError` | 500 `UNSERIALIZABLE_RESPONSE` | A JSON body cannot be serialized. The message is fixed; the reason is in `cause`. |
| `IngeniumResponseValidationError` | 500 `RESPONSE_VALIDATION_FAILED` | A handler's JSON did not match the route's [response schema](./route-schemas.md), or used a 2xx status the schema map does not list. The message is fixed; the details are on `issues` and are not sent to the client. |

Some errors are plain `IngeniumError`s that you can tell apart by `code`:

| Code | Status | Source |
|---|---|---|
| `NOT_ACCEPTABLE` | 406 | `ctx.format()` without a match |
| `IDEMPOTENCY_KEY_REUSED` | 422 | An `Idempotency-Key` sent again with a different request |
| `COOKIE_SECRET_MISSING` | 500 | A signed cookie without `cookieSecrets` |
| `INVALID_COOKIE` | 500 | A cookie name or attribute that cannot be written |
| `CORS_CREDENTIALS_WILDCARD` | 500 | `credentials` combined with an origin of `*` |

## Default boundary

```jsonc
// status: <IngeniumError.statusCode>
// content-type: application/json; charset=utf-8
{
  "error": "<message>",
  "code":  "<CODE>",
  "fields": { /* present only on IngeniumValidationError */ }
}
```

For unknown errors (anything not extending `IngeniumError`), the boundary writes a 500 with code `INTERNAL_ERROR`. The message of the error is included in development only; with `NODE_ENV=production` it is `Internal Server Error`, because messages from drivers and libraries often contain hosts, paths or credentials. Log errors with `hooks.onError`.

Before any of this is written, the response the failed handler had started is dropped: its status, its body, and the headers that described it, such as `Content-Type` and `ETag`, and the lifetime in `Cache-Control`: a policy with `no-store` or `no-cache` stays, any other `private` policy becomes `private`, and the rest goes. Cookies, CORS headers and `Vary` stay.

`IngeniumMethodNotAllowedError` additionally sets `Allow: <comma-joined methods>`.

## Customizing with `app.onError`

```ts
app.onError((err, ctx) => {
  if (err instanceof IngeniumValidationError) {
    return ctx.json({ error: err.message, fields: err.fields }, 422)
  }
  if (err instanceof IngeniumUnauthorizedError) {
    return ctx.html('<h1>Login required</h1>', 401)
  }
  if (err instanceof IngeniumError) throw err   // delegate to default boundary
  ctx.json({ error: 'internal' }, 500)
})
```

The handler runs before the default boundary. You can answer in two ways. Call a `ctx` writer, or return a value, which is sent like a handler's return value with the status of the error (500 if it has none). Returning nothing without touching the response leaves it to the default boundary. If you only set a status, the response is empty.

With [`requestTimeoutMs`](./app.md#ingeniumappoptions), `hooks.onError` listeners and this handler together get one more period of it. After that the client gets the default error response, unless the handler has already written one, and an `IngeniumTimeoutWarning` is emitted. Do not wait for a log server here.

Throwing (or re-throwing the original) hands the error back to the default boundary. If your custom handler throws a *new* error, that new error is what the default boundary sees.

`hooks.onError` listeners are observation only — they fire BEFORE the boundary writes a response and cannot swallow or replace the error. For logging, use `hooks.onError`; for response control, use `app.onError`.

## Dev-mode warnings

The framework emits `process.emitWarning` for common misuse patterns when `NODE_ENV !== 'production'`. The check is gated by a module-level `const IS_DEV` so V8 dead-code eliminates the diagnostic in production builds — zero hot-path cost.

| Warning name | Condition | Once per process? |
|---|---|---|
| `IngeniumDoubleWriteWarning` | A `ctx.json/text/html/send/redirect/stream` writer was called after the response was already written (`ctx._written === true`). The second call wins; use `return` after the first write to short-circuit. | No — fires on every double write so each occurrence is observable. |
| `IngeniumTrustProxyWarning` | `ctx.ip` / `ctx.ips` / `ctx.protocol` / `ctx.hostname` was read with `trustProxy: false` while the request carries `X-Forwarded-For`. Hints to configure `trustProxy` if running behind a reverse proxy. | Yes — first occurrence only. |
| `IngeniumResponseObjectWarning` | A handler returned a fetch-style global `Response` object. Ingenium handlers return plain values or call `ctx.json/...`. The Response is ignored and the request falls through to 204. | Yes — first occurrence only. |
| `IngeniumLateWriteWarning` | A handler wrote to the response after `requestTimeoutMs` had ended its request (see ADR 0004). The write is dropped, `ctx.status()` and `ctx.set()` included. | Once per request. |

| `IngeniumCsrfBindingChangedWarning` | A CSRF token was refused because [`sessionBinding`](./csrf.md#sessionbinding) returned another value than when the token was issued. | Once per `ingenium.csrf()`. |
| `IngeniumCompatWarning` | (`ingenium-compat`) A wrapped Express middleware changed `req.method`, `req.url`, `req.query` or `req.headers`. Ingenium does not see such changes. | Once for each of the four. |

These are emitted in production too:

| Warning name | Condition | Once per process? |
|---|---|---|
| `IngeniumTimeoutWarning` | `onError` hooks and `app.onError` took longer than `requestTimeoutMs`. The request was answered without them. | No, once per request. |
| `IngeniumObserverWarning` | A request observer threw: the logger or `skip` of [`accessLog`](./observability.md), or an `observeRequests` callback. The request goes on unobserved. | Once per observer. |
| `IngeniumRequestIdWarning` | `requestId({ generate })` returned a value that cannot be sent as a header. A UUID is used instead. | Once per middleware. |
| `IngeniumRateLimitWarning` | Two `rateLimit()` instances use one store object and the same [name](./middleware.md#several-limiters), so they share counters. | Once per extra limiter. |
| `IngeniumJwksUnpinnedWarning` | (`ingenium-auth`) A JWKS request went through a replaced global `fetch` or a proxy, so it is not tied to the address that was checked. | Yes |

These warnings are non-fatal; the request continues. They surface as warnings (not errors) so existing test runners and process listeners can catch them with `process.on('warning', ...)`.

Hard misuse — situations where the framework can't safely continue — throws instead:

- `app.listen()` on an app that's already listening throws `TypeError("app.listen(): this app is already listening...")`. Close the existing server first.
