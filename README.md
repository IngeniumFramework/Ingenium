# Ingenium

> A typed HTTP framework for Node.js 20+ and Bun 1.1+ that keeps the shape of Express.

Ingenium changes three things about Express: routes are matched in a trie instead of a linear scan, types are built in (params come from the path, bodies from a schema), and request contexts are pooled instead of allocated per request. The rest should feel familiar: `app.get`, `app.use`, mountable routers, and middleware that runs in the order you register it. The core package has no runtime dependencies.

**Status: alpha (0.0.x).** The API can still change before 0.1.0. It suits side projects and internal tools today. For anything else, pin an exact version and read the [changelog](https://github.com/IngeniumFramework/Ingenium/blob/main/CHANGELOG.md) before upgrading.

Not every part is equally settled:

| Area | State |
|---|---|
| Routing, context, middleware, body parsing, errors, plugins, scopes | alpha: this is the API that 0.1.0 will freeze |
| Static files, CORS, CSRF, sessions, rate limiting, idempotency, SSE, `ingenium-auth`, the Redis session, rate-limit and idempotency stores | alpha |
| Express compatibility shim | alpha, tested against [this list of middleware](https://github.com/IngeniumFramework/Ingenium/blob/main/docs/express-middleware-support.md) |
| Route schemas, route contracts and the typed client | experimental, new in 0.0.8 |
| Request IDs, access log, `ingenium-otel` | experimental, new in 0.0.8 |
| `ingenium migrate` | experimental, new in 0.0.8 |
| Background jobs, cron and the Redis queue store | experimental |
| HTTP/2 transports, WebSockets | experimental |
| Bun adapter | experimental |

Experimental means less exercised, and free to change or go in any 0.0.x release.

---

## Table of contents

- [Show me the code](#show-me-the-code)
- [Install](#install)
- [Why Ingenium](#why-ingenium)
- [Coming from Express](#coming-from-express)
- [How it works](#how-it-works)
  - [Packages and transports](#packages-and-transports)
  - [Request lifecycle](#request-lifecycle)
  - [Lazy compose and the dirty bit](#lazy-compose-and-the-dirty-bit)
  - [Request timeout guard](#request-timeout-guard)
  - [Graceful shutdown](#graceful-shutdown)
- [Core concepts](#core-concepts)
  - [App and Router](#app-and-router)
  - [IngeniumContext](#ingeniumcontext)
  - [Middleware](#middleware)
  - [Body parsing](#body-parsing)
  - [Schema validation](#schema-validation)
  - [Typed client](#typed-client)
  - [Response reflection](#response-reflection)
  - [Errors](#errors)
  - [Plugins](#plugins)
  - [Scopes](#scopes)
  - [Trust proxy](#trust-proxy)
  - [Cookies](#cookies)
- [Production setup](#production-setup)
- [Built-in middleware](#built-in-middleware)
  - [Static files](#static-files)
  - [CORS](#cors)
  - [Server-Sent Events](#server-sent-events)
  - [Rate limiting](#rate-limiting)
  - [CSRF](#csrf)
  - [Sessions](#sessions)
  - [Idempotency keys](#idempotency-keys)
  - [Problem details](#problem-details)
- [Content negotiation](#content-negotiation)
- [Background jobs](#background-jobs)
- [Cron scheduling](#cron-scheduling)
- [OpenAPI 3.1 generation](#openapi-31-generation)
- [Sinatra-style top level](#sinatra-style-top-level)
- [Transports](#transports)
  - [Node http](#node-http)
  - [Bun](#bun)
  - [HTTP/2](#http2)
  - [WebSocket](#websocket)
- [Express compatibility shim](#express-compatibility-shim)
- [CLI scaffolder](#cli-scaffolder)
- [Testing with inject](#testing-with-inject)
- [Packages](#packages)
- [Examples and reference app](#examples-and-reference-app)
- [Design records](#design-records)
- [Repo layout](#repo-layout)
- [Development](#development)
- [Known gaps](#known-gaps)
- [Contributing](#contributing)
- [License](#license)

---

## Show me the code

```ts
import { ingenium } from 'ingenium'

const app = ingenium()

app.use(async (ctx, next) => {
  const start = Date.now()
  await next()
  console.log(`${ctx.method} ${ctx.path} ${Date.now() - start}ms`)
})

app.get('/', () => 'hello')
app.get('/users/:id', (ctx) => ({ id: ctx.params.id }))
app.post('/echo', async (ctx) => ctx.body.json())

const server = await app.listen(3000)
console.log(`listening on http://localhost:${server.port}`)
```

That is a full server. Return a value and Ingenium [turns it into a response](#response-reflection); call `ctx.json(...)` when you want to set the status yourself. `ctx.params.id` is typed from the path string, so `ctx.params.idd` is a compile error.

---

## Install

```sh
npm install ingenium
```

Add a companion package when you need it:

```sh
npm install ingenium-auth            # JWT and API-key middleware
npm install ingenium-compat          # run Express middleware
npm install ingenium-redis redis     # shared stores for more than one instance
npm install ingenium-bun             # Bun.serve transport
npm install ingenium-otel @opentelemetry/api   # OpenTelemetry tracing (experimental)
npm install ws                       # WebSocket support (optional peer dependency)

npx ingenium-cli new my-api          # scaffold a project
```

**Requirements:** Node.js 20 or newer, or Bun 1.1 or newer with `ingenium-bun`. The library packages ship ESM, CommonJS and type declarations.

---

## Why Ingenium

| | Express | Ingenium |
|---|---|---|
| Route lookup | tries each route in order | radix trie, static before `:param` before `*wildcard`, with backtracking |
| Types | separate `@types/express`, `req.body` is `any` | built in, bodies typed from a schema |
| Per-request objects | new `req` and `res` every time | contexts are reused from a pool |
| Middleware chain | walked per request | composed once per route, recomposed only after a change |
| Body parsing | parser middleware runs before the handler | runs when the handler asks: `await ctx.body.json()` |
| Default body limit | 100 KB (`body-parser`) | 100 KB per read, 2 MiB for the whole app |
| Bun | through Bun's Node compatibility | native `Bun.serve` adapter |

There are no benchmark numbers here on purpose. The [benchmarks folder](https://github.com/IngeniumFramework/Ingenium/tree/main/benchmarks) has scenarios against Express, Fastify and Hono that you can run on your own hardware.

---

## Coming from Express

An Express app:

```js
import express from 'express'
const app = express()

app.use(express.json())

app.use((req, res, next) => {
  req.startedAt = Date.now()
  next()
})

app.get('/users/:id', (req, res) => {
  res.json({ id: req.params.id })
})

app.post('/users', (req, res) => {
  res.status(201).json(req.body)
})

const router = express.Router()
router.get('/health', (req, res) => res.json({ ok: true }))
app.use('/api', router)

app.use((err, req, res, next) => {
  res.status(500).json({ error: 'internal' })
})

app.listen(3000)
```

The same app in Ingenium:

```ts
import { ingenium, IngeniumError } from 'ingenium'
const app = ingenium()

app.use(ingenium.json()) // does nothing, kept so migrated code reads the same

app.use(async (ctx, next) => {
  ctx.state.startedAt = Date.now()
  await next()
})

app.get('/users/:id', (ctx) => ({ id: ctx.params.id }))

app.post('/users', async (ctx) => {
  ctx.json(await ctx.body.json(), 201)
})

const router = ingenium.Router()
router.get('/health', () => ({ ok: true }))
app.use('/api', router)

app.onError((err, ctx) => {
  if (err instanceof IngeniumError) throw err // 404, 400 and so on keep their status
  ctx.json({ error: 'internal' }, 500)
})

await app.listen(3000)
```

What differs in practice:

1. **Handlers may return values.** `return obj` is `ctx.json(obj)`. A handler that returns nothing, writes nothing and sets no status answers 204, where Express would hang.
2. **Body parsing is lazy.** There is no `ctx.body` object to read fields from. Call `await ctx.body.json()` in the handler.
3. **Middleware is `(ctx, next)`, and `next` returns a promise.** Always `await next()`. There is no `next(err)`: throw instead.
4. **Per-request data goes on `ctx.state`,** or on a typed [decorator](#plugins).
5. **`ctx.path` stays the full path inside a mounted router.** Express strips the mount prefix from `req.url`; Ingenium does not.
6. **A more specific route wins regardless of registration order.** `/users/me` beats `/users/:id` even when it is registered second.
7. **`app.listen(port)` binds `127.0.0.1`.** Pass `'0.0.0.0'` in a container.

The [migration guide](https://github.com/IngeniumFramework/Ingenium/blob/main/docs/migration-guide.md) covers the rest, and the [compat shim](#express-compatibility-shim) runs existing Express middleware.

---

## How it works

### Packages and transports

Your app imports the core. Every companion package builds on the core and never the other way round, and the core talks to the network through one replaceable transport.

```mermaid
flowchart LR
  app["Your app"] --> core

  subgraph companions["Companion packages"]
    auth["ingenium-auth<br/>JWT and API keys"]
    compat["ingenium-compat<br/>runs Express middleware"]
    redis["ingenium-redis<br/>session, idempotency,<br/>rate-limit and queue stores"]
    bun["ingenium-bun<br/>BunAdapter"]
    otel["ingenium-otel<br/>OpenTelemetry tracing"]
  end

  cli["ingenium-cli<br/>project scaffolder"] -. "generates" .-> app

  auth -- "middleware" --> core
  compat -- "middleware" --> core
  redis -- "store interfaces" --> core
  bun -- "Transport interface" --> core
  otel -- "request observer" --> core

  core["ingenium<br/>router, context pool, middleware,<br/>plugins, jobs, cron, OpenAPI"]
  core --> transport{{"Transport"}}

  subgraph transports["Transports"]
    node["NodeAdapter (default)<br/>HTTP/1.1, WebSocket through ws"]
    h2["Http2Adapter<br/>h2 over TLS"]
    h2c["Http2cAdapter<br/>cleartext h2"]
    bunserve["BunAdapter<br/>Bun.serve"]
  end

  transport --> node
  transport --> h2
  transport --> h2c
  transport --> bunserve
```

### Request lifecycle

A request borrows a context from the pool, is matched in the trie, and runs one precomposed chain. Apps without hooks, decorators, a request timeout or `trustProxy` take the fast path, which skips those steps entirely. Anything thrown on either path ends in the same error boundary.

```mermaid
flowchart TD
  request(["Request"]) --> size{{"Declared body size over<br/>maxRequestBytes?"}}
  size -- "yes" --> tooLarge["413, no context used"]
  size -- "no" --> acquire["Take a context from the pool"]
  acquire --> dirty{{"App dirty?"}}
  dirty -- "yes" --> compose["Compose routes"]
  dirty -- "no" --> fast{{"Any hooks, decorators,<br/>requestTimeoutMs<br/>or trustProxy?"}}
  compose --> fast

  fast -- "no: fast path" --> match{{"Route match<br/>in the trie"}}
  fast -- "yes: full path" --> onRequest["Apply trustProxy,<br/>then onRequest hooks"]
  onRequest --> decorators["Decorators"]
  decorators --> match

  match -- "found" --> middleware["Matching app.use()<br/>middleware, in<br/>registration order"]
  middleware --> inline["Route middleware"]
  inline --> handler["Handler"]
  handler --> reflect["Reflect the return value,<br/>unless a response was written"]
  reflect --> onResponse["onResponse hooks<br/>(full path)"]

  match -- "no match" --> fallback["Matching app.use()<br/>middleware, for example<br/>static files"]
  fallback --> answered{{"Response written?"}}
  answered -- "yes" --> onResponse
  answered -- "no" --> miss["Throw 404,<br/>or 405 with Allow"]

  onResponse --> write["Transport writes the response"]
  write --> release(["Context returns to the pool"])

  miss --> onError
  handler -. "any step throws" .-> onError["onError hooks observe<br/>(full path)"]
  onError --> custom{{"app.onError handler<br/>gives a response?"}}
  custom -- "yes" --> write
  custom -- "no handler, or it throws,<br/>writes nothing or takes longer<br/>than requestTimeoutMs" --> boundary["Default boundary:<br/>{ error, code }"]
  boundary --> write
```

Three details that the graph cannot show:

- Middleware wraps what follows it, so code after `await next()` runs on the way back out. A middleware that does not call `next()` ends the chain there.
- `onResponse` runs only when nothing threw or timed out. To observe every request, use a middleware with `try`/`finally`, or add an `onError` hook.
- `onRequest` runs before decorators exist and before the route is known, so `ctx.params` and decorated properties are not available in it.

### Lazy compose and the dirty bit

Registering a route, middleware, plugin or hook only appends to a journal and marks the app dirty. The trie and the composed handlers are built once, by `listen()`, `inject()` or the first request, and again only if you register something later. That is why tests can add routes after `listen()`.

```mermaid
stateDiagram-v2
  state "Dirty: journal has changes" as Dirty
  state "Clean: requests skip composition" as Clean
  state "Composing: callers share one run" as Composing {
    state "Wait for async scopes" as Scopes
    state "Run onCompose hooks" as Hooks
    state "Build trie and handlers, run onRoute hooks" as Build
    state "Swap in the result, set dispatch flags" as Swap
    state "Start cron jobs and queue workers" as Start
    [*] --> Scopes
    Scopes --> Hooks
    Hooks --> Build
    Build --> Swap
    Swap --> Start
    Start --> [*]
  }

  [*] --> Dirty: ingenium()
  Dirty --> Composing: listen(), inject() or a request
  Composing --> Clean: done
  Composing --> Dirty: a scope or hook fails
  Clean --> Dirty: register more
```

`app.compose()` builds immediately and synchronously. It skips the first two steps (async scopes and `onCompose` hooks), so prefer `listen()` or `inject()` when you use either.

### Request timeout guard

JavaScript cannot cancel a running promise, so code that exceeds `requestTimeoutMs` keeps going after the client has its 503. Each dispatch therefore carries an epoch number in `AsyncLocalStorage`. When the timer wins, the context moves to a new epoch, late writes from the old one are dropped, and the context is never reused.

```mermaid
sequenceDiagram
  participant C as Client
  participant A as App
  participant G as Timeout guard
  participant H as Hooks, middleware, handler
  participant X as Context

  C->>A: request
  A->>G: dispatch
  G->>X: remember the epoch, wrap the response writers
  G->>H: run inside AsyncLocalStorage(epoch)

  alt they finish first
    H->>X: ctx.json(...)
    H-->>G: done
    G->>X: restore the writers
    A-->>C: response
    A->>X: reset and return to the pool
  else timer fires first
    G->>X: advance the epoch, mark as timed out
    G-->>A: throw IngeniumTimeoutError
    A->>A: onError hooks and app.onError, at most requestTimeoutMs more
    A-->>C: 503 REQUEST_TIMEOUT, or the response of app.onError
    A->>X: discard, never pooled again
    Note over H: still running
    H->>X: late ctx.json(...)
    X-->>H: epochs differ, write dropped with a warning
  end
```

The guard covers `onRequest` hooks, middleware, the handler and `onResponse` hooks. `onError` hooks and `app.onError` get one more period of `requestTimeoutMs`, also when the original failure was not a timeout; after that the client gets the default error response. The guard does not stop side effects such as a database write that is already under way.

### Graceful shutdown

`gracefulShutdown` turns a signal into an orderly exit. The server stops taking work, requests and jobs in flight get until their deadlines, and `onShutdown` runs last, so your handlers can still use the database while they finish.

```mermaid
flowchart TD
  signal(["SIGTERM or SIGINT"]) --> close["server.close()"]
  close --> crons["Stop cron timers"]
  crons --> sockets["Refuse new connections,<br/>close idle ones"]
  crons --> queues["Queues stop taking jobs"]

  sockets --> drained{{"Requests done within<br/>gracefulTimeoutMs?"}}
  drained -- "yes" --> socketsDone["Transport closed"]
  drained -- "no" --> destroy["Destroy the<br/>remaining sockets"]
  destroy --> socketsDone

  queues --> jobs{{"Running jobs done within<br/>queueDrainTimeoutMs?"}}
  jobs -- "yes" --> queuesDone["Stop waiting for jobs"]
  jobs -- "no" --> warn["IngeniumQueueDrainWarning"]
  warn --> queuesDone

  socketsDone --> hook["onShutdown():<br/>close databases and clients"]
  queuesDone --> hook
  hook --> ok{{"Did every step succeed?"}}
  ok -- "yes" --> exit0(["exit 0"])
  ok -- "no" --> exit1(["exit 1"])

  signal -. "second signal while<br/>shutting down" .-> force(["exit 1 at once"])
```

```ts
import { ingenium, gracefulShutdown } from 'ingenium'

const db = { close: async () => {} } // your database client

const app = ingenium()
const server = await app.listen(3000)

gracefulShutdown(server, {
  gracefulTimeoutMs: 10_000,       // default
  signals: ['SIGTERM', 'SIGINT'],  // default
  onShutdown: () => db.close(),    // runs after the drain, even if closing failed
})
```

- Both deadlines default to 10 seconds. `queueDrainTimeoutMs` is an [app option](#app-and-router).
- `onShutdown` has no deadline of its own. Keep it short, or your orchestrator will kill the process.
- HTTP/2 sessions receive GOAWAY and WebSocket clients receive close code 1001, both under the same deadline.
- `server.close()` without `gracefulTimeoutMs` waits for open requests as long as they take.

---

## Core concepts

### App and Router

```ts
import { ingenium, Router } from 'ingenium'

const app = ingenium({ poolSize: 1024 })

app.get('/', () => 'home')
app.put('/items/:id', (ctx) => ({ replaced: ctx.params.id }))
app.method('DELETE', '/items/:id', (ctx) => ({ deleted: ctx.params.id }))

// Several verbs on one path
app.route('/notes')
  .get(() => [])
  .post(async (ctx) => ctx.json(await ctx.body.json(), 201))

// Mountable routers, which can mount routers themselves
const health = Router()
health.get('/live', () => ({ ok: true }))
const api = Router()
api.use('/health', health)
app.use('/api', api) // GET /api/health/live

// Middleware: global, under a prefix, or for one route
app.use(async (ctx, next) => { ctx.set('x-powered-by', 'ingenium'); await next() })
app.use('/admin', async (ctx, next) => {
  if (ctx.headers.authorization === undefined) ctx.halt(401)
  await next()
})
app.get('/audit', async (ctx, next) => { ctx.state.audited = true; await next() }, () => 'ok')

const server = await app.listen(3000, '0.0.0.0')
await server.close({ gracefulTimeoutMs: 10_000 })
```

**Path syntax**

| Pattern | Matches |
|---|---|
| `'/users/:id'` | one segment |
| `'/users/:id?'` | `/users/42` and `/users`; `id` is absent in the second case |
| `'/users/:id(\\d+)'` | one segment that fully matches the expression (tested after URL decoding) |
| `'/files/*path'` | everything below `/files/` |

At each level a static segment wins over `:param`, which wins over `*wildcard`. If the preferred branch leads nowhere, the matcher backtracks to the next one. A `GET` route also answers `HEAD`. A path that exists under other methods answers 405 with an `Allow` header.

An unconstrained `:param` is URL-decoded, so it can contain `/` or `..`. Constrain or check it before using it in a file path.

**App options**

| Option | Default | |
|---|---|---|
| `transport` | `new NodeAdapter()` | see [Transports](#transports) |
| `poolSize` | `1024` | contexts kept for reuse; more concurrent requests still work |
| `requestTimeoutMs` | none | see [Request timeout guard](#request-timeout-guard) |
| `maxRequestBytes` | `2_097_152` (2 MiB) | ceiling for any request body, enforced by the transport |
| `trustProxy` | `false` | see [Trust proxy](#trust-proxy) |
| `cookieSecrets` | none | see [Cookies](#cookies) |
| `queueDrainTimeoutMs` | `10_000` | how long `close()` waits for running jobs |

Invalid values throw when the app is created.

### IngeniumContext

```ts
interface IngeniumContext<Params = Record<string, string>> {
  // Request
  method: HttpMethod
  url: string                           // path and query string
  path: string
  rawQuery: string
  query: IngeniumQuery                  // URLSearchParams plus query.parse(schema)
  params: Params
  headers: IncomingHttpHeaders          // lowercase names
  body: IngeniumBody
  cookies: IngeniumCookies
  state: Record<string, unknown>        // per-request scratch space

  // Network, resolved through trustProxy
  ip: string
  ips: readonly string[]
  protocol: 'http' | 'https'
  secure: boolean
  hostname: string
  remoteAddress: string                 // the socket peer, never a header
  baseProtocol: 'http' | 'https'        // the socket itself

  // Response status and headers
  status(code: number): this
  set(name: string, value: string | string[]): this
  setHeader(name: string, value: string | string[]): this
  getHeader(name: string): string | string[] | undefined

  // Response body
  json(body: unknown, status?: number): void
  text(body: string, status?: number): void
  html(body: string, status?: number): void
  send(body: Buffer | string, status?: number): void
  redirect(location: string, status?: number): void   // 302 by default
  stream(readable: Readable, contentType?: string): void
  jsonWithEtag(body: unknown, opts?: JsonEtagOptions): void
  halt(status: number, body?: string | Record<string, unknown>): never

  // Content negotiation
  accepts(...types: string[]): string | false | string[]
  acceptsCharsets(...charsets: string[]): string | false | string[]
  acceptsLanguages(...langs: string[]): string | false | string[]
  acceptsEncodings(...encodings: string[]): string | false | string[]
  format(handlers: FormatHandlers): Promise<void>
  fresh: boolean
  stale: boolean

  // Background jobs
  queue<TData = unknown>(name: string): JobHandle<TData>
}
```

`ctx` belongs to one request. Do not keep a reference after the response: a pooled context is reset and handed to another request. Copy out the values you need.

`ctx.set()` rejects CR, LF and NUL in header values, and `ctx.json()` throws `IngeniumUnserializableError` for circular structures and BigInt. `safeJsonStringify` is exported for lenient output.

### Middleware

```ts
import { ingenium, type IngeniumMiddleware } from 'ingenium'

const timing: IngeniumMiddleware = async (ctx, next) => {
  const start = performance.now()
  await next()
  ctx.set('server-timing', `app;dur=${(performance.now() - start).toFixed(1)}`)
}

const app = ingenium()
app.use(timing)
app.get('/', () => 'hello')
```

This is the Koa model. The response is buffered on `ctx` until the chain finishes, so headers can still be set after `await next()`. `app.before(fn)` and `app.after(fn)` are shorthands for filters that never need to call `next()`.

**Guard by prefix, not by reading the path.** `ctx.path` is the path as the client sent it, and the router is more lenient than a string comparison: `//admin/x` reaches the route `/admin/x`. A middleware that decides with `ctx.path.startsWith('/admin')` can be bypassed that way. `app.use('/admin', guard)` and `app.scope('/admin', ...)` hold for every spelling the router accepts. See [routing.md](https://github.com/IngeniumFramework/Ingenium/blob/main/docs/api/routing.md#guard-by-prefix-not-by-reading-the-path).

### Body parsing

```ts
import { ingenium } from 'ingenium'

const app = ingenium({ maxRequestBytes: 10 * 1024 * 1024 })

app.post('/json', async (ctx) => ctx.body.json())
app.post('/text', async (ctx) => ctx.body.text())
app.post('/form', async (ctx) => ctx.body.urlencoded())
app.post('/raw', async (ctx) => ({ bytes: (await ctx.body.buffer(1_000_000)).length }))

app.post('/upload', async (ctx) => {
  const { fields, files } = await ctx.body.multipart({
    maxFileSize: 5 * 1024 * 1024,
    allowedMimePrefixes: ['image/'],
  })
  return { fields: Object.keys(fields), files: Object.keys(files) }
})

app.post('/proxy', (ctx) => {
  ctx.stream(ctx.body.stream(), 'application/octet-stream')
})
```

- Each read has a limit of 100,000 bytes unless you pass one: `json(schema?, maxBytes?)`, `text(maxBytes?)`, `buffer(maxBytes?)`, `urlencoded(maxBytes?, maxFields?)`. The app-wide `maxRequestBytes` applies on top and also covers `stream()`.
- A body over the limit fails with 413 while it is being read, not after it was buffered.
- `json`, `text`, `buffer` and `urlencoded` share one buffer, so you can call them more than once. `stream` and `multipart` consume the body.
- `ingenium.json()` and `ingenium.urlencoded()` exist only so that migrated Express code reads naturally. They do nothing.

### Schema validation

`ctx.body.json(schema)` and `ctx.query.parse(schema)` accept any [Standard Schema](https://standardschema.dev) validator (Zod, Valibot, ArkType and others), anything with `safeParse`, or a plain object with `parse`.

```ts
import { ingenium } from 'ingenium'
import { type } from 'arktype'
import { z } from 'zod'

const app = ingenium()

const User = z.object({ name: z.string(), email: z.string().email() })
app.post('/zod', async (ctx) => {
  const user = await ctx.body.json(User) // { name: string; email: string }
  return ctx.json({ created: user.email }, 201)
})

const Point = type({ x: 'number', y: 'number' })
app.post('/arktype', async (ctx) => ctx.body.json(Point))

const Name = {
  parse(input: unknown): { name: string } {
    if (typeof input !== 'object' || input === null || !('name' in input)) {
      throw new Error('name is required')
    }
    return { name: String(input.name) }
  },
}
app.post('/custom', async (ctx) => ctx.body.json(Name))

const Page = z.object({ page: z.coerce.number().int().min(1).default(1) })
app.get('/list', (ctx) => ctx.query.parse(Page))
```

A failure throws `IngeniumValidationError` (422) with a `fields` map. Nested paths are joined with dots, as in `user.email`. Without a schema, `ctx.body.json()` returns `unknown`.

#### Route schemas

The same validators can go in the route's options. They then validate the request before the handler runs, type `ctx.valid`, fill the OpenAPI document, and check the JSON the handler sends.

```ts
const User = z.object({ id: z.number(), name: z.string() })

app.post(
  '/users',
  { body: z.object({ name: z.string().min(1) }), response: { 201: User } },
  async (ctx) => {
    const row = await db.users.insert(ctx.valid.body) // { name: string }
    return ctx.json(row, 201) // sent as { id, name }, whatever else `row` has
  },
)
```

- `params`, `query` and `body` run after the route's middleware, so a guard answers before the body is parsed.
- `response` sends the validator's output. A field that the schema does not list does not leave, and a body that does not match is a 500 instead of a leak.
- This costs one validation per response. `filterResponse: false` keeps the schema for types and documentation only.

The rules for status codes and what is not checked are in [docs/api/route-schemas.md](https://github.com/IngeniumFramework/Ingenium/blob/main/docs/api/route-schemas.md).

### Typed client

Describe a route as data with `defineRoute`, implement it on the server, and call it from a front end with the same types. The client entry point, `ingenium/client`, has no Node dependencies.

```ts
// contracts.ts, shared by server and front end
import { z } from 'zod'
import { defineRoute } from 'ingenium/client'

export const getUser = defineRoute('GET', '/users/:id', {
  response: z.object({ id: z.number(), name: z.string() }),
})
```

```ts
// server
app.implement(getUser, (ctx) => db.users.find(ctx.params.id))

// front end
import { createClient } from 'ingenium/client'
const api = createClient({ getUser }, { baseUrl: 'https://api.example.com' })

const res = await api.getUser({ params: { id: '42' } })
if (res.ok) res.data.name // string
```

A non-2xx answer is a result with `ok: false` and `data: unknown`, not an exception. See [docs/api/client.md](https://github.com/IngeniumFramework/Ingenium/blob/main/docs/api/client.md). This part is new in 0.0.8 and experimental.

### Response reflection

| Returned value | Response |
|---|---|
| `undefined` or `null` | 204, or the status you set, no body |
| string starting with `<` | `text/html` |
| any other string | `text/plain` |
| `Buffer` or `Uint8Array` | `application/octet-stream` |
| `Readable` | streamed |
| anything else (object, array, number, boolean) | `application/json` |

Otherwise the status is 200 unless you set one with `ctx.status()`. If a writer such as `ctx.json()` or `ctx.redirect()` was already called, the return value is ignored.

A string built from user input that starts with `<` is sent as HTML. Use `ctx.text()` when the content is not yours.

### Errors

```ts
import { ingenium, IngeniumError, IngeniumNotFoundError, IngeniumValidationError } from 'ingenium'

const app = ingenium()

app.get('/users/:id', (ctx) => {
  if (ctx.params.id === '0') throw new IngeniumNotFoundError('No such user')
  if (ctx.params.id === '1') ctx.halt(403, { error: 'forbidden' })
  return { id: ctx.params.id }
})

app.onError((err, ctx) => {
  if (err instanceof IngeniumValidationError) {
    return ctx.json({ message: err.message, fields: err.fields }, 422)
  }
  if (err instanceof IngeniumError) throw err // leave it to the default boundary
  console.error(err)
  ctx.json({ error: 'internal' }, 500)
})
```

| Class | Status |
|---|---|
| `IngeniumBadRequestError` | 400 |
| `IngeniumUnauthorizedError` | 401 |
| `IngeniumCsrfError` | 403 |
| `IngeniumNotFoundError` | 404 |
| `IngeniumMethodNotAllowedError` | 405, sets `Allow` |
| `IngeniumPayloadTooLargeError` | 413 |
| `IngeniumValidationError` | 422, has `fields` |
| `IngeniumHeaderInjectionError`, `IngeniumUnserializableError` | 500 |
| `IngeniumTimeoutError` | 503 |

All of them extend `IngeniumError`. The default boundary answers `{ error, code, fields? }` with the matching status. Any other error becomes a 500 with code `INTERNAL_ERROR`, and its message is hidden when `NODE_ENV` is `production`.

### Plugins

```ts
import { ingenium, IngeniumUnauthorizedError, type IngeniumPlugin } from 'ingenium'

interface User { id: string }

declare module 'ingenium' {
  interface IngeniumContext {
    user: Promise<User> // the factory below is async
    requestId: string
  }
}

const auth: IngeniumPlugin<{ tokens: Map<string, User> }> = (app, opts) => {
  // Lazy: runs on the first read of ctx.user, then keeps the value for this request
  app.decorate('user', async (ctx) => {
    const token = ctx.headers.authorization?.split(' ')[1]
    const user = token === undefined ? undefined : opts.tokens.get(token)
    if (user === undefined) throw new IngeniumUnauthorizedError()
    return user
  })

  // Eager: runs for every request, before the route is matched
  app.decorateRequest('requestId', () => crypto.randomUUID())

  app.hooks.onResponse((ctx) => {
    console.log(ctx.requestId, ctx.method, ctx.path)
  })
}

const app = ingenium()
await app.register(auth, { tokens: new Map([['s3cret', { id: 'u1' }]]) })

app.get('/me', async (ctx) => {
  const user = await ctx.user
  return { id: user.id }
})
```

The hooks are `onRoute`, `onCompose`, `onRequest`, `onResponse` and `onError`; the [request lifecycle](#request-lifecycle) and [compose](#lazy-compose-and-the-dirty-bit) graphs show where each one runs. A plugin that adds hooks or decorators moves the app to the full path. More in the [plugin guide](https://github.com/IngeniumFramework/Ingenium/blob/main/docs/plugins.md).

### Scopes

```ts
import { ingenium, type IngeniumMiddleware, type IngeniumPlugin } from 'ingenium'

const requireKey: IngeniumMiddleware = async (ctx, next) => {
  if (ctx.headers['x-api-key'] === undefined) ctx.halt(401)
  await next()
}

const metrics: IngeniumPlugin<void> = (target) => {
  target.get('/metrics', () => ({ uptime: process.uptime() }))
}

const app = ingenium()

app.scope('/api/v2', async (scope) => {
  scope.use(requireKey)            // only below /api/v2
  await scope.register(metrics)    // GET /api/v2/metrics
  scope.get('/users', () => [])    // GET /api/v2/users
})
```

Middleware and routes are confined to the prefix. Hooks and decorators are not: they stay global even when registered inside a scope, and a decorator registered there prints a warning in development.

### Trust proxy

```ts
import { ingenium } from 'ingenium'

const app = ingenium({ trustProxy: 'loopback' })

app.get('/whoami', (ctx) => ({
  ip: ctx.ip,             // client address from X-Forwarded-For
  protocol: ctx.protocol, // X-Forwarded-Proto
  hostname: ctx.hostname, // X-Forwarded-Host, else Host
}))
```

Forwarding headers are ignored unless the socket peer is trusted, because any client can send them.

| Value | Trusts |
|---|---|
| `false` (default) | nothing: `ctx.ip` is the socket peer |
| `'loopback'` | 127.0.0.0/8 and ::1 |
| `'linklocal'` | 169.254.0.0/16 and fe80::/10 |
| `'uniquelocal'` | 10/8, 172.16/12, 192.168/16 and fc00::/7 |
| `'10.0.0.0/8'` | an address or CIDR range |
| `['loopback', '10.0.0.0/8']` | several of the above |
| `2` | that many proxies in front of the app |
| `(ip, hop) => boolean` | whatever you decide |
| `true` | everyone: the leftmost entry wins, so clients can forge it |

### Cookies

```ts
import { ingenium } from 'ingenium'

const app = ingenium({ cookieSecrets: [process.env.COOKIE_SECRET!] })

app.get('/prefs', (ctx) => {
  const theme = ctx.cookies.get('theme') ?? 'light'
  ctx.cookies.set('seen', '1', { maxAge: 86_400, httpOnly: true, sameSite: 'lax' })
  return { theme }
})

app.post('/remember/:id', (ctx) => {
  ctx.cookies.set('uid', ctx.params.id, { signed: true, httpOnly: true, secure: true })
})

app.get('/remembered', (ctx) => ({ uid: ctx.cookies.get('uid', { signed: true }) }))
```

`get` returns `null` when the cookie is missing or its signature does not verify. `all()` returns every cookie unverified, and `clear(name, opts?)` expires one; pass the same `path` and `domain` you set it with. Signatures are HMAC-SHA-256 over the name and the value. The first entry of `cookieSecrets` signs and every entry verifies, so you can rotate secrets. Use at least 32 random bytes.

---

## Production setup

A bearer-token API behind a reverse proxy:

```ts
import { ingenium, gracefulShutdown } from 'ingenium'
import { jwtMiddleware } from 'ingenium-auth'

const db = { close: async () => {} } // your database client

const app = ingenium({
  trustProxy: 'loopback',            // the proxy runs on the same host
  requestTimeoutMs: 30_000,
  maxRequestBytes: 1024 * 1024,
})

app.get('/health', () => ({ ok: true }))

app.use(ingenium.problemDetails({ typeBaseUrl: 'https://api.example.com/errors/' }))
app.use(ingenium.cors({ origin: 'https://app.example.com', credentials: true }))
app.use(ingenium.rateLimit({ windowMs: 60_000, max: 100 }))
app.use('/v1', jwtMiddleware({
  secret: [],                        // no local keys, use the JWKS endpoint
  algorithms: ['RS256'],
  jwksUrl: 'https://example.auth0.com/.well-known/jwks.json',
  issuer: 'https://example.auth0.com/',
  audience: 'https://api.example.com',
}))
app.use('/v1', ingenium.idempotency())

app.post('/v1/orders', async (ctx) => ctx.json(await ctx.body.json(), 201))

const server = await app.listen(Number(process.env.PORT ?? 3000), '0.0.0.0')
gracefulShutdown(server, { onShutdown: () => db.close() })
```

Middleware runs in this order for each request, so `problemDetails` comes first to format errors from the others. All `app.use()` middleware applies to `/health` too, although that route is registered above it; put `skip` or a prefix on a middleware to exempt a path.

Browser apps that log in with a cookie need [sessions](#sessions) and [CSRF](#csrf) instead of the JWT middleware.

**More than one instance:** the default stores live in process memory, so each instance counts and remembers on its own. [`ingenium-redis`](https://github.com/IngeniumFramework/Ingenium/tree/main/packages/ingenium-redis) has a store for each of them:

```ts
import { ingenium, sessionMiddleware } from 'ingenium'
import {
  RedisIdempotencyStore, RedisQueueStore, RedisRateLimitStore, RedisSessionStore,
} from 'ingenium-redis'
import { createClient } from 'redis'

const client = createClient({ url: process.env.REDIS_URL ?? 'redis://localhost:6379' })
await client.connect()

const app = ingenium()
const store = new RedisRateLimitStore({ client })
app.use(ingenium.rateLimit({ windowMs: 60_000, max: 100, store }))
app.use('/login', ingenium.rateLimit({ name: 'login', windowMs: 900_000, max: 5, store })) // counts on its own
app.use(sessionMiddleware({
  secret: process.env.SESSION_SECRET!,
  store: new RedisSessionStore({ client }),
}))
app.use(ingenium.idempotency({ store: new RedisIdempotencyStore({ client }) }))

app.queue<{ to: string }>(
  'emails',
  { store: new RedisQueueStore({ client, prefix: 'myapp:emails:' }) }, // one prefix per queue
  async (job) => { console.log('sending to', job.data.to) },
)
```

The [deployment guide](https://github.com/IngeniumFramework/Ingenium/blob/main/docs/deployment.md) covers containers, proxies and process managers.

---

## Built-in middleware

### Static files

```ts
import { ingenium } from 'ingenium'

const app = ingenium()
app.use(ingenium.static('./public', {
  index: 'index.html',   // default, false to disable
  maxAge: 60_000,        // milliseconds, sent as Cache-Control: public, max-age=60
  extensions: ['html'],  // /about also tries about.html
  dotfiles: 'ignore',    // default; or 'allow' or 'deny'
}))
app.use(ingenium.static('./assets', { prefix: '/assets' }))
```

Supports `HEAD`, weak ETags, `If-None-Match`, `If-Modified-Since` and single byte ranges. Paths that leave the root answer 403. Symbolic links below the root count as missing files by default (`symlinks: 'allow'` changes that). A file that does not exist falls through to your routes. To serve under a URL prefix, use the `prefix` option: `ctx.path` is not rewritten by `app.use('/assets', ...)`.

### CORS

```ts
import { ingenium } from 'ingenium'

const app = ingenium()
app.use(ingenium.cors({
  origin: ['https://app.example.com', 'https://admin.example.com'],
  credentials: true,
  allowedHeaders: ['content-type', 'x-trace-id'], // default: whatever the preflight asks for
  exposedHeaders: ['x-trace-id'],
  maxAge: 3600,
}))
```

`origin` can also be a single string, a RegExp, `true` (reflect any origin) or an async function. The default is `'*'`. Combining `credentials: true` with `'*'` or `true` throws at startup, because it would let every site act as the logged-in user. Anchor a RegExp with `^` and `$`. Preflights are answered with 204 without reaching your routes.

### Server-Sent Events

```ts
import { ingenium, sse, startKeepAlive } from 'ingenium'

const app = ingenium()

app.get('/events', (ctx) => {
  const stream = sse(ctx)
  startKeepAlive(stream, 15_000)

  let n = 0
  const timer = setInterval(() => {
    if (stream.closed) return clearInterval(timer) // the client left
    stream.send({ event: 'tick', id: String(n), data: { n } })
    if (++n === 10) stream.close()
  }, 1000)
})
```

`send()` takes a string or `{ event, id, retry, data }` and returns `false` when the client reads more slowly than you write. A client that falls more than 4 MiB behind is disconnected (`maxBufferedBytes`).

### Rate limiting

```ts
import { ingenium } from 'ingenium'

const app = ingenium({ trustProxy: 'loopback' })
app.use(ingenium.rateLimit({
  windowMs: 60_000,
  max: 100,
  skip: (ctx) => ctx.path === '/health',
}))
```

Fixed window, in memory by default. The default key is `ctx.ip`, with IPv6 clients grouped by /64. It never reads `X-Forwarded-For` on its own, so **behind a proxy you must set [`trustProxy`](#trust-proxy)**; otherwise all clients share the proxy's address and one budget. Use `keyGenerator` to limit by account or API key. Responses carry `X-RateLimit-Limit`, `-Remaining` and `-Reset`, and a 429 adds `Retry-After`.

### CSRF

```ts
import { ingenium } from 'ingenium'

declare module 'ingenium' {
  interface IngeniumContext { csrfToken(): string }
}

const app = ingenium()
app.use(ingenium.csrf({
  secret: process.env.CSRF_SECRET!,
  // Plain HTML forms cannot send a header, so also look in the form body
  value: async (ctx) => {
    const header = ctx.headers['x-csrf-token']
    if (typeof header === 'string') return header
    return (await ctx.body.urlencoded())._csrf
  },
}))

app.get('/form', (ctx) => ctx.html(`
  <form method="POST" action="/submit">
    <input type="hidden" name="_csrf" value="${ctx.csrfToken()}">
    <button>Submit</button>
  </form>`))

app.post('/submit', async (ctx) => {
  const form = await ctx.body.urlencoded() // the token was valid
  return { ok: true, fields: Object.keys(form) }
})
```

Without a `value` function, the token is read from the `X-CSRF-Token` or `X-XSRF-Token` header or the `_csrf` query parameter, which is what a JavaScript client needs. A missing or wrong token answers 403 with code `CSRF_FAILED`.

The default storage is a signed double-submit cookie. The cookie is `Secure` by default, so for local development over plain HTTP set `cookie: { secure: false }`. If you already use sessions, prefer `storage: 'session'` after `sessionMiddleware`. The [CSRF docs](https://github.com/IngeniumFramework/Ingenium/blob/main/docs/api/csrf.md) compare the two.

### Sessions

```ts
import { ingenium, sessionMiddleware, type Session } from 'ingenium'
import { z } from 'zod'

declare module 'ingenium' {
  interface IngeniumContext { session: Session }
}

const app = ingenium()
app.use(sessionMiddleware({
  secret: [process.env.SESSION_SECRET!], // put a new secret first to rotate
  maxAgeSeconds: 7 * 86_400,             // default
  cookie: { sameSite: 'lax' },
}))

const Login = z.object({ user: z.string(), password: z.string() })

app.post('/login', async (ctx) => {
  const { user, password } = await ctx.body.json(Login)
  if (password !== 'correct horse') ctx.halt(401) // check a password hash here
  await ctx.session.regenerate()                  // new id, prevents session fixation
  ctx.session.set('user', user)
  return { ok: true }
})

app.get('/me', (ctx) => ({ user: ctx.session.get('user') ?? null }))

app.post('/logout', async (ctx) => {
  await ctx.session.destroy()
  return { ok: true }
})
```

The cookie holds only a signed random id; the data stays in the store. A session is saved, and the cookie sent, only after something was written to it. Pair cookie sessions with [CSRF protection](#csrf).

### Idempotency keys

```ts
import { ingenium } from 'ingenium'

const app = ingenium()
app.use(ingenium.idempotency({ ttlSeconds: 86_400 }))

app.post('/payments', async (ctx) => {
  await ctx.body.json()
  return ctx.json({ paymentId: crypto.randomUUID() }, 201)
})
```

When a client repeats a `POST`, `PATCH` or `DELETE` with the same `Idempotency-Key` header, it gets the stored response and the handler does not run again. The same key with a different query string or body answers 422 `IDEMPOTENCY_KEY_REUSED`.

Keys are separated by the `Authorization` header. Requests without one are not cached, because clients could not be told apart; pass `scope` to identify them another way. Server errors, 408, 425 and 429 are never stored.

### Problem details

```ts
import { ingenium, IngeniumNotFoundError } from 'ingenium'

const app = ingenium()
app.use(ingenium.problemDetails({ typeBaseUrl: 'https://api.example.com/errors/' }))
app.get('/', () => { throw new IngeniumNotFoundError('No such page') })
```

Errors are sent as `application/problem+json` (RFC 9457, formerly 7807) instead of the default `{ error, code }`. The `type` is derived from the error code, here `https://api.example.com/errors/not-found`. Register it before the middleware whose errors it should format.

---

## Content negotiation

```ts
import { ingenium } from 'ingenium'

const app = ingenium()

app.get('/report', (ctx) => ctx.format({
  json: () => ({ total: 3 }),
  html: () => '<h1>Total: 3</h1>',
  text: () => 'Total: 3',
}))

app.get('/language', (ctx) => ({ lang: ctx.acceptsLanguages('en', 'nl') || 'en' }))

app.get('/data', (ctx) => ctx.jsonWithEtag({ total: 3 }))
```

`ctx.format` picks the best match for `Accept`, sets `Vary: Accept`, and answers 406 when nothing fits and there is no `default` handler. `ctx.accepts('json', 'html')` returns the best match or `false`. `ctx.jsonWithEtag` adds an ETag and answers 304 when the client already has the content.

## Background jobs

```ts
import { ingenium } from 'ingenium'

const app = ingenium()

app.queue<{ to: string }>('emails', {
  concurrency: 4, // default 1
  retries: 3,     // total attempts, default 3
  onFailed: (job) => console.error('gave up on', job.data.to),
}, async (job) => {
  console.log('sending to', job.data.to) // throw to retry
})

app.post('/signup', async (ctx) => {
  await ctx.queue<{ to: string }>('emails').add({ to: 'ada@example.com' })
  return ctx.json({ ok: true }, 202) // the email is sent in the background
})
```

Jobs run in the same process, with exponential backoff between attempts (100 ms, then 400 ms, and so on). A job that uses up its attempts moves to a dead-letter list. The default store is memory, so pending jobs are lost when the process ends; `RedisQueueStore` from `ingenium-redis` keeps them.

## Cron scheduling

```ts
import { ingenium } from 'ingenium'

const app = ingenium()

app.cron('*/15 * * * *', () => console.log('every 15 minutes'))
app.cron('0 9 * * 1', { timezone: 'America/Los_Angeles' }, ({ firedAt }) => {
  console.log('Monday morning report', firedAt)
})
```

Five fields: minute, hour, day of month, month, day of week. The timezone defaults to UTC. A run that is still going when the next is due causes that one to be skipped (`overlap: 'queue'` keeps one waiting instead). Schedules start with the app and run in every instance, so with several instances guard the work with a lock.

## OpenAPI 3.1 generation

```ts
import { ingenium, generateOpenApi } from 'ingenium'

const app = ingenium()
app.get('/users/:id', (ctx) => ({ id: ctx.params.id }))
app.describe('GET', '/users/:id', { summary: 'Fetch one user' })

app.get('/openapi.json', ingenium.openapiHandler({
  info: { title: 'Users API', version: '1.0.0' },
  tagsByPrefix: { '/users': 'users' },
  excludePaths: ['/openapi.json'],
}))

// Or build the document yourself, for example in a build script
const spec = generateOpenApi(app, { info: { title: 'Users API', version: '1.0.0' } })
console.log(Object.keys(spec.paths)) // [ '/users/{id}', '/openapi.json' ]
```

Paths, methods and path parameters come from your routes; `app.describe` adds the rest. Schemas from Zod 4.2+ and ArkType are converted to JSON Schema automatically. For other validators pass a `toJsonSchema` function; without one, the document gets an `x-schema-source` marker where the schema should be.

## Sinatra-style top level

```ts
import { get, post, listen } from 'ingenium'

get('/', () => 'hi')
get('/users/:id', (ctx) => ({ id: ctx.params.id }))
post('/echo', async (ctx) => ctx.body.json())

await listen(3000)
```

These functions act on one shared default app. All verbs plus `use`, `onError`, `before`, `after` and `listen` are available. Use `ingenium()` when you need options or more than one app.

---

## Transports

`app.listen(port, host?)` binds `127.0.0.1` on every transport unless you pass a host.

### Node http

The default. It writes to the context straight from `IncomingMessage` and back to `ServerResponse`, without converting to web `Request` and `Response` objects.

### Bun

```ts
import { ingenium } from 'ingenium'
import { BunAdapter } from 'ingenium-bun'

const app = ingenium({ transport: new BunAdapter() })
app.get('/', () => 'hello from Bun')
await app.listen(3000)
```

Runs on `Bun.serve`; routes and middleware stay the same. WebSockets are not supported on this transport yet.

### HTTP/2

```ts
import { ingenium, Http2Adapter, Http2cAdapter } from 'ingenium'
import { readFileSync } from 'node:fs'

// h2 over TLS, which browsers need
const app = ingenium({
  transport: new Http2Adapter({
    cert: readFileSync('cert.pem'),
    key: readFileSync('key.pem'),
    allowHttp1: true, // also serve HTTP/1.1 clients
  }),
})
await app.listen(8443)

// Cleartext h2, for traffic behind a proxy
const internal = ingenium({ transport: new Http2cAdapter() })
await internal.listen(8080)
```

Both limit a client to 100 concurrent streams, close idle sessions after 120 seconds and allow 300 seconds to send a body (`maxConcurrentStreams`, `sessionIdleTimeoutMs`, `requestTimeoutMs`).

### WebSocket

```sh
npm install ws
npm install -D @types/ws
```

```ts
import { ingenium, enableWebSockets } from 'ingenium'

const app = ingenium()
enableWebSockets(app) // adds app.ws and app.upgradeWith, also to the type

app.ws('/echo', (socket) => {
  socket.on('message', (data, isBinary) => socket.send(data, { binary: isBinary }))
}, { origin: true })

await app.listen(3000)
```

Browsers do not apply CORS to WebSockets, so the `origin` option is what stops other sites from connecting with your users' cookies. `true` means the same host; a list or a function also works. `app.use()` middleware does not run for WebSockets, so check in the handler who is connecting. Messages are limited to 1 MiB unless you set `maxPayload`. `app.upgradeWith((httpServer) => ...)` hands over the HTTP server to another library such as socket.io. WebSockets need the Node transport.

---

## Express compatibility shim

```sh
npm install ingenium-compat cors helmet
```

```ts
import { ingenium } from 'ingenium'
import { expressCompat } from 'ingenium-compat'
import cors from 'cors'
import helmet from 'helmet'

const app = ingenium()
app.use(expressCompat(cors({ origin: 'https://app.example.com' })))
app.use(expressCompat(helmet()))
app.get('/', () => 'hello')
```

`expressCompat` gives `(req, res, next)` middleware a real `Readable` and `Writable` backed by the Ingenium context. What a middleware puts on `req` (`req.user`, `req.body`, `req.session`) is on `ctx.state` as well.

The [support table](https://github.com/IngeniumFramework/Ingenium/blob/main/docs/express-middleware-support.md) lists 26 packages. Each row is backed by a test that runs the same middleware on real Express 4 and on Ingenium through the shim and compares the responses.

| Status | Packages |
|---|---|
| Works (16) | `cors`, `helmet`, `body-parser` and the `express.json()` family, `cookie-parser`, `multer`, `express-fileupload`, `express-rate-limit`, `express-slow-down`, `serve-favicon`, `response-time`, `connect-timeout`, `vhost`, `passport`, `passport-local`, `passport-jwt` |
| Works, with a stated caveat (9) | `express.static`, `serve-static`, `express-session`, `cookie-session`, `compression`, `morgan`, `pino-http`, `express-validator`, `http-proxy-middleware` |
| Not supported (2) | `method-override` (its rewrite of the method does not reach the router), error-handling middleware such as `errorhandler` (use `app.onError`) |

The main limits: a middleware cannot rewrite the request for the router (`req.url`, `req.method`), a mount path is not stripped from `req.url`, and error and 404 replies are written after the wrapped chain returns, so they are not compressed or logged with a status. How the shim works is in [COMPATIBILITY.md](https://github.com/IngeniumFramework/Ingenium/blob/main/packages/ingenium-compat/COMPATIBILITY.md). For new code the built-in equivalents avoid the extra layer.

To move a whole Express app, `npx ingenium-cli migrate` (experimental) rewrites it to run on Ingenium with your handlers unchanged behind the shim, and prints what is left to port and what answers differently. Nothing is written without `--write`. It converts only what it can show stays as strict as it was: an app built in a factory function, middleware registered between routes, and wildcard or pattern routes are left as they are, and the command exits with `3` and a list. Expect that on most existing apps. See the [migration guide](https://github.com/IngeniumFramework/Ingenium/blob/main/docs/migration-guide.md#automated-migration-ingenium-migrate).

---

## CLI scaffolder

```sh
npm install -g ingenium-cli

ingenium new my-api               # logger, JSON, sub-router, error handler
ingenium new my-api --minimal     # a few lines of hello world
ingenium new my-api --bun         # uses BunAdapter
ingenium new my-api --force       # write into a non-empty folder: replaces template files, keeps the rest
```

Needs Node.js 20 or newer. The CLI itself has no dependencies.

---

## Testing with inject

`app.inject()` sends a request through the whole app, hooks and error boundary included, without opening a port.

```ts
import { ingenium } from 'ingenium'
import { expect, it } from 'vitest'

const app = ingenium()
app.post('/users', async (ctx) => ctx.json(await ctx.body.json(), 201))

it('creates a user', async () => {
  const res = await app.inject({ method: 'POST', url: '/users', body: { name: 'Ada' } })
  expect(res.status).toBe(201)
  expect(res.json()).toEqual({ name: 'Ada' })
})
```

A plain object or array body is sent as JSON; strings and buffers are sent as they are. `inject()` does not go through a transport, so test socket behaviour, such as shutdown or HTTP/2, against a real port with `app.listen(0)`.

---

## Packages

| Package | What it is |
|---|---|
| [`ingenium`](https://github.com/IngeniumFramework/Ingenium/tree/main/packages/ingenium) | the framework |
| [`ingenium-auth`](https://github.com/IngeniumFramework/Ingenium/tree/main/packages/ingenium-auth) | `jwtMiddleware` (HMAC, RSA, EC, JWKS) and `apiKeyMiddleware` |
| [`ingenium-compat`](https://github.com/IngeniumFramework/Ingenium/tree/main/packages/ingenium-compat) | `expressCompat` for Express middleware |
| [`ingenium-redis`](https://github.com/IngeniumFramework/Ingenium/tree/main/packages/ingenium-redis) | Redis stores for sessions, idempotency, rate limits and queues |
| [`ingenium-bun`](https://github.com/IngeniumFramework/Ingenium/tree/main/packages/ingenium-bun) | `BunAdapter` for `Bun.serve` |
| [`ingenium-otel`](https://github.com/IngeniumFramework/Ingenium/tree/main/packages/ingenium-otel) | `tracing()`: one OpenTelemetry span per request (experimental) |
| [`ingenium-cli`](https://github.com/IngeniumFramework/Ingenium/tree/main/packages/ingenium-cli) | `ingenium new` and `ingenium migrate` |

The full API is in [API.md](https://github.com/IngeniumFramework/Ingenium/blob/main/API.md) and [docs/api](https://github.com/IngeniumFramework/Ingenium/tree/main/docs/api).

---

## Examples and reference app

| | |
|---|---|
| [`examples/learn`](https://github.com/IngeniumFramework/Ingenium/tree/main/examples/learn) | **Start here.** Eight small servers, one concept each |
| [`examples/basic`](https://github.com/IngeniumFramework/Ingenium/tree/main/examples/basic) | params, bodies, static files, errors, shutdown |
| [`examples/migrate-from-express`](https://github.com/IngeniumFramework/Ingenium/tree/main/examples/migrate-from-express) | the same app in Express and in Ingenium |
| [`examples/with-plugin`](https://github.com/IngeniumFramework/Ingenium/tree/main/examples/with-plugin) | an auth plugin with hooks, decorators and typing |
| [`examples/with-bun`](https://github.com/IngeniumFramework/Ingenium/tree/main/examples/with-bun) | the Bun transport |
| [`apps/notes-api`](https://github.com/IngeniumFramework/Ingenium/tree/main/apps/notes-api) | a realistic service: token auth, Pino logging, SQLite full-text search, Zod validation, integration tests |

Run the reference app from the repository root:

```sh
npm install
npm run dev -w ingenium-app-notes-api
```

---

## Design records

The [architecture decision records](https://github.com/IngeniumFramework/Ingenium/tree/main/docs/adr) explain the choices that are hard to change:

1. [Radix trie router](https://github.com/IngeniumFramework/Ingenium/blob/main/docs/adr/0001-radix-trie-router.md)
2. [Lazy composition with a dirty bit](https://github.com/IngeniumFramework/Ingenium/blob/main/docs/adr/0002-lazy-composition-with-dirty-bit.md)
3. [Handler return-value reflection](https://github.com/IngeniumFramework/Ingenium/blob/main/docs/adr/0003-handler-return-value-reflection.md)
4. [Context pool](https://github.com/IngeniumFramework/Ingenium/blob/main/docs/adr/0004-context-pool.md)
5. [Scope of the Express shim](https://github.com/IngeniumFramework/Ingenium/blob/main/docs/adr/0005-express-compat-shim-scope.md)
6. [Param constraints](https://github.com/IngeniumFramework/Ingenium/blob/main/docs/adr/0006-param-constraints.md)
7. [Router backtracking and optional params](https://github.com/IngeniumFramework/Ingenium/blob/main/docs/adr/0007-router-backtracking-and-optional-params.md)

---

## Repo layout

```
Ingenium/
├── packages/
│   ├── ingenium/               the framework
│   ├── ingenium-auth/          JWT and API keys
│   ├── ingenium-bun/           Bun.serve transport
│   ├── ingenium-cli/           project scaffolder
│   ├── ingenium-compat/        Express middleware shim
│   ├── ingenium-otel/          OpenTelemetry tracing (experimental)
│   └── ingenium-redis/         Redis stores
├── apps/notes-api/             reference application
├── examples/                   learn, basic, migrate-from-express, with-plugin, with-bun
├── benchmarks/                 scenarios/v2 runs each server in its own process
├── docs/
│   ├── adr/                    design records 0001 to 0007
│   ├── api/                    API reference by topic
│   ├── deployment.md
│   ├── migration-guide.md
│   ├── plugins.md
│   └── roadmap.md
├── API.md, CHANGELOG.md, CONTRIBUTING.md, SECURITY.md
└── CLAUDE.md                   guide for coding agents
```

---

## Development

```sh
git clone https://github.com/IngeniumFramework/Ingenium.git
cd Ingenium
npm install

npm run typecheck
npm test
npm run build --workspace packages/ingenium

cd benchmarks && npm run bench:hello-v2
```

CI runs the type check and the tests on Node.js 20, 22 and 24, on Linux and Windows.

---

## Known gaps

- The API is alpha and can change between 0.0.x releases.
- Hooks and decorators are global, even inside `app.scope()`.
- A constrained param such as `':id(\\d+)'` is checked at runtime but typed `string`, not `number`.
- WebSockets work on the Node transport only.
- `RedisQueueStore` and the other Redis stores follow the `redis` (node-redis) client; other clients need a small wrapper.

See the [roadmap](https://github.com/IngeniumFramework/Ingenium/blob/main/docs/roadmap.md) for plans.

---

## Contributing

Read [CONTRIBUTING.md](https://github.com/IngeniumFramework/Ingenium/blob/main/CONTRIBUTING.md) first, and the matching [design record](#design-records) before changing something it covers. Report vulnerabilities as described in [SECURITY.md](https://github.com/IngeniumFramework/Ingenium/blob/main/SECURITY.md), not in a public issue.

---

## License

[MIT](https://github.com/IngeniumFramework/Ingenium/blob/main/LICENSE)
