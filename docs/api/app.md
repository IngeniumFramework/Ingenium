# `IngeniumApp` and the `ingenium()` factory

The application object: registration journal, dispatch loop, transport binding, plugin host. Everything an app does at runtime — middleware composition, route lookup, error handling, request pooling — lives on a single `IngeniumApp` instance.

## `ingenium(options?)` — the factory

```ts
import { ingenium } from 'ingenium'

const app = ingenium({ poolSize: 1024, trustProxy: false })
```

`ingenium` is a function with static helpers attached. Calling it constructs and returns a new `IngeniumApp`. Static properties:

| Property | Description |
|---|---|
| `ingenium.Router()` | Construct a mountable `Router` (see [routing.md](./routing.md)). |
| `ingenium.json(opts?)` | Express-compat body-parser stub (no-op; parsing is lazy via `ctx.body.json()`). |
| `ingenium.urlencoded(opts?)` | Same, for `application/x-www-form-urlencoded`. |
| `ingenium.static(root, opts?)` | Static-file middleware (see [middleware.md](./middleware.md)). |
| `ingenium.cors(opts?)` | CORS middleware. |
| `ingenium.csrf(opts?)` | CSRF protection (see [csrf.md](./csrf.md)). |
| `ingenium.sse(ctx, opts?)` | Open a Server-Sent Events stream on a context. |
| `ingenium.rateLimit(opts)` | Fixed-window rate-limit middleware. |
| `ingenium.idempotency(opts?)` | Replay responses for a repeated `Idempotency-Key`. |
| `ingenium.problemDetails(opts?)` | Send errors as RFC 7807 `application/problem+json`. |
| `ingenium.openapiHandler(opts)` | Handler that serves the generated OpenAPI document (see [OpenAPI](#openapi)). |

`ingenium` is also the default export.

## `IngeniumAppOptions`

```ts
interface IngeniumAppOptions {
  poolSize?: number
  transport?: Transport
  trustProxy?: TrustProxy
  requestTimeoutMs?: number
  maxRequestBytes?: number
  queueDrainTimeoutMs?: number
  cookieSecrets?: string | string[]
}
```

| Field | Default | Notes |
|---|---|---|
| `poolSize` | `1024` | Max number of pooled `IngeniumContext` instances kept on the free list. Excess contexts are released back to the GC. |
| `transport` | `new NodeAdapter()` | Inject a custom transport: `BunAdapter`, `Http2Adapter`, `Http2cAdapter`, or your own implementation of `Transport`. |
| `trustProxy` | `false` | Whose `X-Forwarded-*` headers count when computing `ctx.ip`, `ctx.protocol` and `ctx.hostname`. See [context.md](./context.md#network-info). |
| `requestTimeoutMs` | none | Answer 503 when `onRequest` hooks, middleware, the handler and `onResponse` hooks together take longer. Set this in production. The code itself keeps running, because JavaScript cannot cancel a promise; the framework ignores what it writes afterwards. `onError` hooks and `app.onError` get one more period of the same length, then the default error response is sent. |
| `maxRequestBytes` | `2_097_152` (2 MiB) | Ceiling for every request body, however it is read. The limits of `ctx.body.*` apply within it, so raise both for large uploads. `Infinity` turns it off. |
| `queueDrainTimeoutMs` | `10_000` | How long `close()` waits for running [queue](#background-jobs) jobs. |
| `cookieSecrets` | none | Secrets for signed cookies. The first signs, all verify, so you can rotate by putting the new one in front. |

A value that cannot work (`requestTimeoutMs: 0`, a negative `maxRequestBytes`, an empty cookie secret) throws in the constructor. The usual cause is `Number(process.env.X)` with `X` unset, which is `NaN`.

## `IngeniumApp`

Construct directly with `new IngeniumApp(options?)` or via `ingenium(options?)`. Both produce equivalent instances.

### Registration

#### `app.use(mw)` / `app.use(prefix, mw | router)`

```ts
app.use(mw: IngeniumMiddleware): this
app.use(prefix: string, mw: IngeniumMiddleware | Router): this
```

Append global middleware, prefix-scoped middleware, or a mounted sub-router. Mount prefixes are normalized (`'/api/'` → `'/api'`, `''` and `'/'` mean "no prefix"). Throws `TypeError` if the second argument is neither a function nor a `Router`. Sets the dirty bit so the next request recomposes.

```ts
app.use(loggerMw)                        // every request
app.use('/admin', requireAdmin)          // /admin and everything below it
app.use('/api/v1', v1Router)             // mounted router
```

- **Order.** Middleware runs in the order you register it, whether or not it has a prefix.
- **What a prefix covers.** The request path decides, not the pattern of the route. `requireAdmin` above also runs when `/:section/users` or `/*path` serves `/admin/users`, and for other spellings of the path such as `/ADMIN/users` or `/%61dmin/users`. It does not run for `/administrator`.
- **Params in a prefix.** `/users/:id` covers any value, also when a literal route such as `/users/me` serves it. A constraint applies: `/users/:id(\d+)` does not cover `/users/me`. `/users/:id?` covers `/users` and everything below it. A `*` or `?` inside a segment, as in `/admin*`, throws.
- **No route needed.** Middleware also runs when no route matches, so it can answer by itself, as `ingenium.static()` does. If it writes nothing, the client gets the 404 or 405.
- **Always `await next()` or `return next()`.** See [middleware.md](./middleware.md#calling-next).

#### Method helpers

```ts
app.get(path, handler): this
app.get(path, ...middleware, handler): this
app.get(path, options, ...middleware, handler): this
// the same for post, put, patch, delete, head and options

app.method(method: HttpMethod, path, ...): this
```

```ts
app.get('/users/:id', (ctx) => users.find(ctx.params.id))   // params are typed from the path
app.delete('/users/:id', requireAdmin, (ctx) => users.remove(ctx.params.id))
```

A `GET` route also answers `HEAD`, without the body, unless you register a `HEAD` handler for the path.

`app.method(...)` is the underlying primitive — the named helpers all delegate to it. Useful for registering routes whose method is determined at runtime.

#### `app.route(path)` — chainable per-path builder

```ts
app.route<P extends string>(path: P): RouteBuilder<P>
```

Returns a builder bound to `path` so multiple verbs can be registered without retyping it:

```ts
app
  .route('/users/:id')
  .get((ctx) => users.find(ctx.params.id))
  .put(requireAdmin, (ctx) => users.update(ctx.params.id))
  .delete(requireAdmin, (ctx) => users.remove(ctx.params.id))
```

Pure registration sugar — every call delegates to `app.method(...)`. Inline middleware, declarative options, and typed params via `ExtractParams<P>` all work as on the bare verbs. The builder also exposes `.all(handler)` which registers GET, POST, PUT, PATCH, and DELETE with the same handler in one call.

`Router` exposes the same `route(path)` method.

#### Inline route options for OpenAPI metadata

The declarative options object accepts well-known keys handled natively by the framework — they don't need to be registered via `app.declare(...)`:

```ts
app.get('/users/:id', {
  tags: ['users'],
  summary: 'Get a user by ID',
  description: 'Returns the user record or 404.',
  response: UserSchema,                          // raw OpenAPI Schema; wraps as 200 application/json
  // or status-keyed: response: { '200': { ... }, '404': { description: 'Not found' } },
  deprecated: false,
  operationId: 'getUser',
  parameters: [{ name: 'expand', in: 'query', schema: { type: 'string' } }],
  security: [{ bearerAuth: [] }],
}, handler)

app.post('/users', {
  tags: ['users'],
  requestBody: NewUserSchema,                    // wraps as application/json request body
  response: { '201': { description: 'Created', content: { 'application/json': { schema: UserSchema } } } },
}, handler)
```

These keys are peeled off at registration time and routed to `app.describe(method, path, ...)` (with shallow-merge semantics so later `describe()` calls compose with inline metadata). Anything not in the built-in set goes through `translateRouteOptions()` for declarator lookup, so user declarators (`auth`, `rateLimit`, etc.) coexist freely:

```ts
app.declare('auth', (roles: string[]) => requireRoles(roles))

app.get('/admin', {
  auth: ['admin'],         // declarator → middleware
  tags: ['admin'],         // built-in → describe()
  summary: 'List admins',
}, listAdmins)
```

**Schema-conversion caveat.** Inline `response` and `requestBody` accept only raw OpenAPI Schema objects today. Passing a Standard Schema validator or a Zod schema throws `TypeError` at registration time. [`app.describe()`](#openapi) can take some of them.

```ts
// ❌ Throws at registration.
// app.post('/users', { requestBody: zodSchema }, handler)

// ✅ Works.
app.post('/users', {
  requestBody: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] },
}, async (ctx) => {
  const body = await ctx.body.json(zodSchema)    // validators still run at request time
  return body
})
```

Validators still run via `ctx.body.json(schema)` — the inline option is purely for OpenAPI spec output.

#### `app.onError(handler)`

```ts
app.onError(handler: (err: unknown, ctx: IngeniumContext) => unknown | Promise<unknown>): this
```

Register the global error handler. Answer by calling a `ctx` writer or by returning a value; a returned value is sent with the status of the error, or 500 if it has none. Throwing delegates to the default boundary, which serializes any `IngeniumError` as `{ error, code, fields? }` with the right status. So does returning nothing without touching the response. See [errors.md](./errors.md#customizing-with-apponerror).

```ts
app.onError((err, ctx) => {
  if (err instanceof IngeniumValidationError) {
    return ctx.json({ error: err.message, fields: err.fields }, 422)
  }
  throw err  // delegate
})
```

### Plugin system

#### `app.register(plugin, opts?)`

```ts
register<O>(plugin: IngeniumPlugin<O>, opts: O): Promise<this>
register(plugin: IngeniumPlugin<void>): Promise<this>
```

Invoke a plugin against the app. Plugins are functions of shape `(app, opts) => void | Promise<void>`. Always `await` the call — plugins may be async. Sets the dirty bit so the next request recomposes.

```ts
const auth: IngeniumPlugin<{ secret: string }> = (app, opts) => {
  app.decorate('user', (ctx) => verifyToken(ctx.headers.authorization, opts.secret))
}
await app.register(auth, { secret: process.env.JWT_SECRET! })
```

The app does not answer requests until all plugins have finished registering, awaited or not. If one rejects and you do not catch it, `listen()` and requests fail with its error. A plugin must not await `app.listen()` or `app.inject()`, or it waits for itself.

See [plugins.md](../plugins.md) for a guide.

#### `app.decorate(name, factory)` — lazy

```ts
decorate<T>(name: string, factory: (ctx: IngeniumContext) => T): this
```

Add a property to every `IngeniumContext` that's computed the first time it's read and cached for the rest of the request. Assigning to the property replaces the value. Use for expensive values that not every handler needs. If the factory is async, the property holds a promise: `await ctx.user`.

#### `app.decorateRequest(name, factory)` — eager

```ts
decorateRequest<T>(name: string, factory: (ctx: IngeniumContext) => T): this
```

Add a property that's computed at the start of every request and assigned directly. Use for cheap values nearly every handler reads (request id, start timestamp).

#### `app.hooks`

```ts
get hooks(): Hooks
```

Read-only handle to the lifecycle hooks registry.

| Hook | Runs |
|---|---|
| `onCompose(fn)` | Before each composition: the first request or `listen()`, and again after a later registration. May be async. |
| `onRoute(fn)` | Once per route during each composition. |
| `onRequest(fn)` | Before decorators, routing and middleware. |
| `onResponse(fn)` | After the handler, or after middleware that answered by itself. Not when something threw or timed out. |
| `onError(fn)` | When something threw. Observation only: the error boundary still writes the response. |

The response waits for `onRequest`, `onResponse` and `onError` hooks, and [`requestTimeoutMs`](#ingeniumappoptions) counts them. Do not `await` work that the client does not need, such as sending metrics.

### Composition and dispatch

#### `app.compose()`

```ts
compose(): void
```

Synchronously walk the registration journal and rebuild the trie with composed handlers at every leaf. Auto-runs on the first request (or after any registration that flips the dirty bit). Call explicitly to pre-warm before traffic hits.

`compose()` skips `onCompose` hooks because those may be async — `handle()` and `listen()` use an internal async path that awaits them. Calling `compose()` directly is for pre-warm only; for hook-aware composition just await `app.handle(...)` once or rely on `app.listen()`.

#### `app.handle(ctx)`

```ts
handle(ctx: IngeniumContext): Promise<void>
```

Dispatch a single context through the framework. Used by transports — you usually do not call it directly except in tests or when wiring a custom transport. Handles route lookup, 404/405 generation (with the `Allow` header on 405), middleware for requests that match no route (`ingenium.static`), and the error boundary.

#### `app.listen(port, host?)`

```ts
listen(port: number, host?: string): Promise<ListeningServer>
```

Bind a port via the configured transport and start accepting requests. Returns a handle exposing `port`, `host`, and `close({ gracefulTimeoutMs? })`. `close()` stops the cron timers, then drains sockets and queues in parallel. After that you may call `listen()` again. Defaults for `host` are transport-specific (`NodeAdapter` and `Http2*Adapter` default to `'127.0.0.1'`). Composes lazily before binding if dirty.

```ts
const server = await app.listen(3000)
console.log(`listening on ${server.host}:${server.port}`)
await server.close({ gracefulTimeoutMs: 10_000 })
```

For SIGTERM-driven shutdown, wire `gracefulShutdown(server, opts)` after — see [transports.md](./transports.md#gracefulshutdownserver-opts).

Calling `app.listen()` twice on the same app throws a `TypeError` ("app.listen() called while already listening"). Close the existing server (`server.close()`) before re-listening, or create a separate app.

#### `app.inject(req)` — in-process test client

```ts
interface InjectRequest {
  method?: HttpMethod          // defaults to 'GET'
  url: string                  // includes query string, e.g. '/users/42?expand=posts'
  headers?: Record<string, string | string[]>   // keys lowercased before assignment
  body?: string | Buffer | Uint8Array | object  // object → JSON-stringified + auto content-type
  remoteAddress?: string       // defaults to '127.0.0.1'
}

interface InjectResponse {
  status: number
  headers: Record<string, string | string[]>
  body: string                 // UTF-8; streams drained; buffers decoded
  json<T = unknown>(): T       // JSON.parse(body)
}

inject(req: InjectRequest): Promise<InjectResponse>
```

Dispatch a synthetic request through the framework WITHOUT binding a port or going through the transport layer. Returns the response state captured directly from the pooled context, so tests need no sockets, while exercising the same dispatch path (middleware, hooks, decorators, the trie, the error boundary).

```ts
const res = await app.inject({
  method: 'POST',
  url: '/users',
  body: { name: 'Ada' },
})
expect(res.status).toBe(201)
expect(res.json()).toEqual({ id: 1, name: 'Ada' })
```

Body normalization: a plain object/array gets `JSON.stringify`'d and `content-type: application/json` auto-set (unless the caller already set one). String → UTF-8 buffer; `Buffer`/`Uint8Array` → verbatim. Anything else throws `TypeError` at call time. As on the wire, the body is empty for `HEAD` requests and for 204 and 304 responses, and a body above `maxRequestBytes` gets a 413. Each `inject()` acquires from and releases to the same context pool the wire path uses — sequential calls are correctly isolated.

#### `app.scope(prefix, register)` — plugin scoping

```ts
scope(prefix: string, register: (scope: PluginTarget) => void): this   // may be async
```

Mount middleware, plugins, and routes onto a path subtree. The registrar receives a `ScopedApp` — a facade implementing `PluginTarget` that translates every `use(mw)` / `get(path, h)` / `register(plugin)` call into a prefix-relative registration on the root app. Compose-time resolution: the hot path is unchanged.

```ts
app.scope('/api/v2', (scope) => {
  scope.use(requireAuth)                  // applies only under /api/v2
  scope.register(metricsPlugin)           // plugin's target.use/get are prefix-relative
  scope.get('/users', listUsers)          // → /api/v2/users
  scope.scope('/admin', (admin) => {      // nested → /api/v2/admin/...
    admin.use(requireAdminRole)
    admin.delete('/users/:id', deleteUser)
  })
})
```

`ScopedApp` surface: `use`, `get/post/put/patch/delete/head/options/method`, `route`, `register`, `before`, `after`, `scope`, `decorate`/`decorateRequest` (with a dev warning — see below), and `hooks` (read-only; hooks are global by design). It does NOT expose `compose`, `handle`, `listen`, `onError`, `queue`, `cron`, or `describe` — those stay on the root app.

**Decorator caveat.** `scope.decorate(name, factory)` registers the decorator GLOBALLY (it applies to every context, regardless of scope) and emits a one-shot `process.emitWarning` in dev mode. The reason: lazy decorators install on the pooled context at request start, before the route is matched, so per-scope decorators would force a runtime path check on every property access. If you need scope-aware behavior, either path-check inside the decorator's resolver (`if (ctx.path.startsWith('/api/v2')) ...`) or use a scoped middleware (`scope.use(mw)`) instead.

### Filters

```ts
app.before(handler): this
app.before(pattern: string, handler): this
app.after(handler): this
app.after(pattern: string, handler): this
```

Middleware that does not call `next()` itself. A `before` filter runs ahead of the handler, and if it writes a response the handler is skipped. An `after` filter runs once the handler is done and may still change the status and headers. `pattern` is a path prefix; `/admin` and `/admin/*` mean the same.

```ts
app.before('/admin', (ctx) => {
  if (ctx.headers['x-admin-token'] !== process.env.ADMIN_TOKEN) ctx.json({ error: 'forbidden' }, 403)
})
app.after((ctx) => ctx.set('x-powered-by', 'ingenium'))
```

### Route schemas and contracts

```ts
app.get(path, { params?, query?, body?, response?, filterResponse? }, ...middleware, handler): this
app.implement(contract, ...middleware, handler): this
app.implement(contract, options, ...middleware, handler): this
```

Validators in a route's options are run before the handler (`params`, `query`, `body`, results on `ctx.valid`) and on the JSON it sends (`response`). The same values document the route. See [route-schemas.md](./route-schemas.md).

`app.implement()` registers the handler for a contract made with `defineRoute()`, so that a client can share its types. See [client.md](./client.md).

### OpenAPI

```ts
app.describe(method: HttpMethod, path: string, meta: RouteDescriptor): this
```

Attach OpenAPI metadata to a route. Use the same path string as the route itself. Repeated calls merge, and later keys win. `generateOpenApi(app, options)` returns the document, and `ingenium.openapiHandler(options)` serves it:

```ts
app.get('/users/:id', (ctx) => users.find(ctx.params.id))
app.describe('GET', '/users/:id', {
  summary: 'Get a user',
  responses: { 200: { description: 'The user', content: { 'application/json': { schema: { type: 'object', properties: { id: { type: 'string' } } } } } } },
})

app.get('/openapi.json', ingenium.openapiHandler({ info: { title: 'Users', version: '1.0.0' } }))
```

A `schema` is a JSON Schema object. A validator also works if it can convert itself: Zod 4.2 and later, or ArkType. In `describe()` the types do not know this, so you need a cast; in the route options (`body`, `query`, `params`, `response`) a validator is accepted as it is. For other validators pass a converter, for example for Zod 4.0 and 4.1 and for `zod/v4` in Zod 3.25:

```ts
import { z } from 'zod/v4'

ingenium.openapiHandler({
  info: { title: 'Users', version: '1.0.0' },
  toJsonSchema: (schema, io) => schema instanceof z.ZodType ? (z.toJSONSchema(schema, { io }) as OpenApiSchema) : undefined,
})
```

Without one, such a validator appears in the document as an empty schema with an `x-schema-source` marker. This is always the case for classic Zod 3 schemas. `io` is `'input'` for request bodies and `'output'` for responses. The other options are `servers`, `tags`, `security`, `tagsByPrefix`, `excludePaths`, `securitySchemes` and `componentSchemas`. Set `hidden: true` on a route to leave it out.

### Background jobs

```ts
app.queue<TData>(name: string, worker: QueueWorker<TData>): this
app.queue<TData>(name: string, opts: QueueOptions<TData>, worker: QueueWorker<TData>): this
```

Register a queue and its worker. Add jobs from a handler with `ctx.queue(name).add(data)`. A worker that throws gets the job again until its attempts are used up, and then the job moves to the dead-letter list.

```ts
app.queue<{ to: string }>('emails', { concurrency: 4, retries: 5 }, async (job) => {
  await sendEmail(job.data)
})

app.post('/signup', async (ctx) => {
  const { to } = await ctx.body.json(z.object({ to: z.string() }))
  await ctx.queue('emails').add({ to })
  return { ok: true }
})
```

| Option | Default | Notes |
|---|---|---|
| `concurrency` | `1` | Jobs processed at the same time. |
| `retries` | `3` | Total attempts, or `{ attempts, backoffMs }`. The default delays are 100 ms, 400 ms and so on, up to one hour. |
| `pollIntervalMs` | `1000`, or `0` for the memory store | How often an idle queue asks its store for work. This is how a replica finds jobs that another process added. `0` turns it off. |
| `store` | `new MemoryQueueStore()` | Use `RedisQueueStore` from [`ingenium-redis`](../../packages/ingenium-redis) to keep jobs across restarts and share them between processes. |
| `onFailed` | none | Called when a job runs out of attempts. Without it you get an `IngeniumQueueWarning`. Not called when the store is unreachable and the job has attempts left, because a store with redelivery hands it out again. |

Delivery is at least once, so a job can run twice. Make workers idempotent. `MemoryQueueStore` loses its jobs when the process exits.

### Cron

```ts
app.cron(spec: string, handler: CronHandler): this
app.cron(spec: string, opts: CronOptions, handler: CronHandler): this
```

Run a function on a five-field crontab schedule.

```ts
app.cron('*/15 * * * *', () => report())
app.cron('0 3 * * mon', { timezone: 'Europe/Amsterdam', name: 'weekly-report' }, () => report())
```

| Option | Default | Notes |
|---|---|---|
| `timezone` | `'UTC'` | An IANA name. An unknown one throws at registration. |
| `runOnStart` | `false` | Also run when the app starts, and again if it listens again after `close()`. |
| `overlap` | `'skip'` | When the previous run is still going: drop this one, or `'queue'` it (at most one waits). |
| `name` | the spec | Used in warnings. |

- If both day fields are restricted, the job runs when either matches. If either starts with `*`, both must match, so `0 0 */2 * 1` means Mondays that fall on an odd day.
- When the clock goes forward, a job at a fixed time inside the gap still runs. When it goes back, that job runs once. Intervals such as `*/15` follow elapsed time.
- Every process runs its own timers. With several replicas, take a lock in the handler or run the job in one of them.
- A handler that throws is reported as an `IngeniumCronWarning`.

Queues and timers start when the app is composed, so a script that only calls `app.compose()` starts them too. They stop on `close()`.

## `IngeniumErrorHandler`

```ts
type IngeniumErrorHandler = (err: unknown, ctx: IngeniumContext) => unknown | Promise<unknown>
```

Signature for `app.onError(...)`. The return value is sent unless a `ctx` writer was called. Throwing (or re-throwing the original error) delegates to the default boundary.
