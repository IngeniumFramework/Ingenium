# Ingenium Public API Contract (v0.0.8)

This is the locked public API for downstream code (tests, compat shim, examples, benchmarks, docs). If you find a gap in this spec while implementing, **stop and ask**, do not invent an API.

## Imports

Everything below is exported from `'ingenium'`, except the typed client, which
is `'ingenium/client'` (a separate bundle without Node dependencies, for
browsers). Other deep imports are not supported.

```ts
// App and router
import {
  ingenium,                       // creates an IngeniumApp; also the default export
  IngeniumApp, Router, RouteBuilder, ScopedApp,
  type IngeniumAppOptions, type IngeniumErrorHandler, type RouteOptions,
  type InjectRequest, type InjectResponse,
  type IngeniumHandler, type IngeniumMiddleware,
  type HttpMethod, type ExtractParams, HTTP_METHODS,
} from 'ingenium'

// Context and body
import {
  IngeniumContext, IngeniumBody, type IngeniumQuery,
  type IngeniumCookies, type CookieSetOptions, type CookieGetOptions, type CookieClearOptions,
  type MultipartOptions, type MultipartResult, type MultipartFile,
  isStandardSchema, type StandardSchemaV1, safeJsonStringify,
} from 'ingenium'

// Route schemas and contracts
import {
  defineRoute, type RouteContract,
  type RouteSchema, type RouteSchemaOptions, type SchemaHandler, type SchemaHandlerReturn,
  type ResponseBodyOf, type ValidOf, type ValidatedInput,
  type AnyValidator, type InferInput, type InferOutput,
  IngeniumResponseValidationError,
} from 'ingenium'

// Observability
import {
  requestId, accessLog, observeRequests,
  type RequestIdOptions,
  type AccessLogOptions, type AccessLogRecord, type AccessLogger,
  type RequestObserver, type RequestSummary, type RequestOutcome,
} from 'ingenium'

// Typed client (browser-safe entry point)
import {
  createClient, defineRoute, IngeniumClientError,
  type Client, type ClientOptions, type ClientInput, type ClientResult, type QueryValue,
  type RouteContract,
} from 'ingenium/client'

// Errors
import {
  IngeniumError, IngeniumBadRequestError, IngeniumUnauthorizedError, IngeniumNotFoundError,
  IngeniumMethodNotAllowedError, IngeniumPayloadTooLargeError, IngeniumValidationError,
  IngeniumHeaderInjectionError, IngeniumUnserializableError, IngeniumTimeoutError,
  IngeniumHaltError, IngeniumCsrfError,
} from 'ingenium'

// Middleware. The first group is also available as ingenium.<name>().
import {
  static_, cors_, csrfMiddleware, rateLimit, idempotencyMiddleware, problemDetailsMiddleware,
  openapiHandler, sse, startKeepAlive,
  sessionMiddleware, compose, composeWithHandler,
  type StaticOptions, type CorsOptions, type CsrfOptions,
  type RateLimitOptions, type RateLimitMiddleware,
  type IdempotencyOptions, type ProblemDetailsOptions, type SessionOptions, type Session,
  type SseOptions, type SseStream, type SseEvent,
} from 'ingenium'

// Stores
import {
  SessionMemoryStore, RateLimitMemoryStore, IdempotencyMemoryStore, MemoryQueueStore,
  type SessionStore, type RateLimitStore, type IdempotencyStore, type QueueStore,
  type IdempotencyMemoryStoreOptions, type MemoryQueueStoreOptions,
} from 'ingenium'

// Jobs
import {
  IngeniumQueue, QueueRegistry, IngeniumCronJob, CronRegistry, parseCronSpec, nextFireFrom,
  type QueueOptions, type QueueWorker, type RetryPolicy, type FailedJob, type JobHandle,
  type CronOptions, type CronHandler, type CronMatch,
} from 'ingenium'

// OpenAPI
import {
  generateOpenApi, type GenerateOpenApiOptions, type RouteDescriptor,
  type SchemaConverter, type SchemaDirection, type OpenApiSpec,
} from 'ingenium'

// Transports, proxies and shutdown
import {
  NodeAdapter, Http2Adapter, Http2cAdapter, gracefulShutdown,
  type Transport, type TransportHooks, type ListeningServer, type CloseOptions,
  type NodeAdapterOptions, type Http2AdapterOptions, type Http2LimitOptions,
  type ShutdownOptions,
  compileTrustProxy, resolveForwarded, type TrustProxy, type ForwardedInfo,
} from 'ingenium'

// WebSockets (needs the optional peer dependency `ws`)
import {
  enableWebSockets, createWebSocketRegistrar, peerHasWs, WsNodeAdapter,
  type WebSocketApp, type WebSocketMethods, type WebSocketHandler, type WebSocketHandlerOptions,
  type WebSocketOriginOption, type WebSocketOriginVerifier, type EnableWebSocketsOptions,
} from 'ingenium'

// Plugins
import {
  HooksRegistry, DecoratorRegistry,
  type IngeniumPlugin, type PluginTarget, type Hooks, type RegistrationEvent,
  type Decorator, type LazyDecorator, type EagerDecorator,
} from 'ingenium'
```

Also exported, for libraries that build on the framework: `IngeniumContextPool`,
`RouterTrie`, `TrieNode`, the negotiation helpers (`accepts`, `acceptsCharsets`,
`acceptsLanguages`, `acceptsEncodings`, `parseAcceptHeader`, `selectBest`,
`expandShorthand`, `sortByPreference`, `formatResponse`, `isFresh`,
`computeEtag`, `respondJsonWithEtag`), `toProblemDetails`, and a shared default app in
the style of Sinatra (`get`, `post`, `put`, `patch`, `delete`, `head`, `options`,
`use`, `before`, `after`, `onError`, `listen`, `defaultApp`).

JWT and API-key authentication live in `ingenium-auth`. OpenTelemetry tracing
lives in `ingenium-otel` (experimental).

## App

```ts
const app = ingenium({
  poolSize?: number,               // default 1024
  transport?: Transport,           // default NodeAdapter
  trustProxy?: TrustProxy,         // default false
  requestTimeoutMs?: number,       // default none; must be > 0; covers hooks, middleware and handler
  maxRequestBytes?: number,        // default 2 MiB; Infinity disables
  queueDrainTimeoutMs?: number,    // default 10_000
  cookieSecrets?: string | string[],  // first signs, all verify
})
// Invalid values throw here, not on the first request.

app.use(mw: IngeniumMiddleware): this
app.use(prefix: string, mw: IngeniumMiddleware | Router): this

app.get(path, ...middleware, handler)    // also post, put, patch, delete, head, options
app.get(path, options, ...middleware, handler)
app.method(method, path, ...middleware, handler)
app.route(path)                          // chainable: .get(h).put(h).delete(h).all(h)
app.declare(name, factory)               // backs custom keys in `options`
app.describe(method, path, meta: RouteDescriptor)
// OpenAPI keys in `options`: response, requestBody, tags, summary, description,
// parameters, deprecated, operationId, security
// Schema keys in `options`: params, query, body, response (validators), filterResponse.
//   Validated before the handler; results on ctx.valid; response JSON is checked
//   and the validator output is sent. See docs/api/route-schemas.md.
app.implement(contract, ...middleware, handler)   // contract from defineRoute()

app.before([pattern], handler)           // runs before the handler; calls next() for you
app.after([pattern], handler)            // runs after the handler; calls next() for you
app.onError(handler: IngeniumErrorHandler): this

app.scope(prefix: string, register: (scope: PluginTarget) => void): this  // may be async
app.register(plugin, opts?): Promise<this>
app.decorate(name, factory)              // lazy, first read
app.decorateRequest(name, factory)       // eager, start of request
app.hooks                                // onRoute, onCompose, onRequest, onResponse, onError

app.queue(name, [opts], worker): this
app.cron(spec, [opts], handler): this

app.compose(): void                      // pre-warm; runs by itself on the first request
app.handle(ctx: IngeniumContext): Promise<void>   // dispatch entry, used by transports
app.listen(port: number, host?: string): Promise<ListeningServer>
app.inject(req: InjectRequest): Promise<InjectResponse>   // in-process test client
```

- Middleware runs in registration order.
- A prefix covers every request whose path is under it, in any spelling or letter
  case, whichever route serves the request. `*` or `?` inside a segment throws.
- `GET` routes answer `HEAD` unless a `HEAD` handler exists.

Built-in middleware, no install required:

```ts
ingenium.static(root, opts?)
ingenium.cors(opts?)
ingenium.csrf(opts?)
ingenium.rateLimit(opts?)          // returns a RateLimitMiddleware with reset(key)
ingenium.idempotency(opts?)
ingenium.problemDetails(opts?)
ingenium.openapiHandler(opts)      // a handler, not middleware
ingenium.sse(ctx, opts?)           // a helper for use inside a handler
ingenium.json(opts?)               // no-op: body parsing is lazy, see ctx.body
ingenium.urlencoded(opts?)         // no-op
```

The two no-ops exist so that `app.use(express.json())` lines still compile after
a migration.

## Router

```ts
const r = Router()             // or new Router(), or ingenium.Router()
r.get(path, ...middleware, handler)   // same verbs, method() and route() as app
r.use(mw)
r.use(prefix, mw | Router)

app.use('/api', r)             // routes inside r get the prefix
```

## IngeniumContext

```ts
class IngeniumContext<Params = Record<string, string>> {
  // Request
  method: HttpMethod
  url: string                 // path + ?query
  path: string                // no query
  rawQuery: string            // raw query string
  query: IngeniumQuery        // URLSearchParams + parse(schema?); lazy
  params: Params
  valid: ValidatedInput       // { params, query, body } from the route's schemas; empty without
  headers: IncomingHttpHeaders
  body: IngeniumBody
  cookies: IngeniumCookies    // get, set, clear, all; lazy
  state: Record<string, unknown>  // free-form per-request scratch
  queue(name: string): JobHandle  // call it as a method, do not destructure

  // Network
  remoteAddress: string       // the socket peer; '0.0.0.0' if unknown
  ip: string
  ips: string[]
  protocol: 'http' | 'https'
  secure: boolean
  hostname: string

  // Negotiation
  accepts(...types), acceptsCharsets(...), acceptsLanguages(...), acceptsEncodings(...)
  format(handlers): Promise<void>
  fresh: boolean
  stale: boolean

  // Response setters (chainable)
  status(code: number): this
  set(name: string, value: string | string[]): this
  setHeader(name: string, value: string | string[]): this
  getHeader(name: string): string | string[] | undefined
  written: boolean            // getter: a response writer has been called

  // Response writers (terminal)
  json(body: unknown, status?: number): void
  jsonWithEtag(body: unknown, opts?): void
  text(body: string, status?: number): void
  html(body: string, status?: number): void
  send(body: Buffer | string, status?: number): void
  redirect(location: string, status?: number): void   // default 302
  stream(readable: Readable, contentType?: string): void
  halt(status: number, body?: string | object): never  // stops the request
}
```

Contexts are pooled. Do not keep a reference to one after the request.

## IngeniumBody

```ts
class IngeniumBody {
  json<T>(schema?: StandardSchemaV1<unknown, T> | { safeParse } | { parse }, maxBytes?: number): Promise<T>
  text(maxBytes?: number): Promise<string>
  urlencoded(maxBytes?: number, maxFields?: number): Promise<Record<string, string>>  // no prototype
  buffer(maxBytes?: number): Promise<Buffer>            // default limit 100 kB
  stream(): Readable                                    // opts out of the cache
  multipart(opts?: MultipartOptions): Promise<MultipartResult>  // opts out of the cache
}
// Schema detection order: Standard Schema v1 ['~standard'], Zod-like safeParse, { parse(input): T }.
// Without a schema, json() resolves to unknown.
// A validation failure throws IngeniumValidationError with field-level `fields`.
// json/text/urlencoded/buffer can be called repeatedly: the raw bytes are cached on the first read.
// A body that is cut off, or does not match its Content-Length, rejects with 400.
```

## Middleware

```ts
type IngeniumMiddleware = (ctx: IngeniumContext, next: () => Promise<void>) => unknown | Promise<unknown>
type IngeniumHandler<P = Record<string, string>> = (ctx: IngeniumContext<P>) => unknown | Promise<unknown>
```

**Middleware must `await next()` or `return next()`.** If it does neither, the
request ends while the handler is still running, and the handler can then write to
a context that already serves another request.

Handler return values are reflected to the wire:
- `undefined` or `null`, with nothing written: 204 No Content, or the status you set with `ctx.status()` if it is not 200
- `ctx` itself, as in `(ctx) => ctx.status(201)`: no body; the status and headers you set are sent
- `string` starting with `<`: text/html
- other `string`: text/plain
- `Buffer` / `Uint8Array`: application/octet-stream
- `Readable`: streamed
- any other value: application/json
- If a response writer was called, the return value is ignored.

## Errors

All extend `IngeniumError`. Default boundary serializes:
```json
{ "error": "<message>", "code": "<CODE>", "fields"?: { ... } }
```

The message of an error that does not extend `IngeniumError` is replaced by
`Internal Server Error` when `NODE_ENV` is `production`.

`onError(handler)` overrides the boundary:
- Call a writer, or return a value. A returned value is sent with the status of
  the error, or 500.
- Throw to delegate to the default boundary. Returning nothing without writing
  does the same.
- With `requestTimeoutMs`, `onError` hooks and the handler get one more period of it.
  After that the default boundary answers.

## Composition lifecycle

- Registration order is journaled, NOT eagerly composed.
- First request (or explicit `app.compose()`) triggers composition of every leaf.
- Any registration after composition sets a dirty flag → next request recomposes.
- This is NOT frozen-after-listen; tests that register routes after `listen()` work.
- Async `app.scope()` registrars and plugins finish first, awaited or not. If one
  rejects and nobody handles it, `listen()` and all requests fail. A plugin must not
  await `app.listen()` or `app.inject()`.

## Path syntax

- `/users/:id`: required param
- `/users/:id?`: optional param; also serves `/users`
- `/users/:id(\\d+)`: constrained param. The constraint ends the segment; text after it throws
- `/files/*path`: wildcard tail
- `:` and `*` count only at the start of a segment: `/v:version` is a literal path
- Static segments win over `:param` over `*wild`. If a branch leads nowhere, the
  router goes back and tries the next one
  ([ADR 0007](docs/adr/0007-router-backtracking-and-optional-params.md)).
- An optional param cannot be directly followed by a required one.

## Files an agent MAY NOT touch

These are owned by the main thread:
- `packages/ingenium/src/**`  (core sources)
- `packages/ingenium/package.json`, `tsconfig.json`, `tsup.config.ts`
- root `package.json`, `tsconfig.base.json`, `tsconfig.json`, `vitest.config.ts`
- `API.md` (this file)

Agents MAY create any new files under their assigned directories.
