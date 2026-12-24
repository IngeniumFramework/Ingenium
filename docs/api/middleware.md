# Built-in middleware

Everything below ships in the core `'ingenium'` package — no extra installs. Most are exposed as static helpers on the `ingenium` factory (`ingenium.json`, `ingenium.cors`, `ingenium.static`, `ingenium.sse`, `ingenium.rateLimit`, `ingenium.idempotency`, `ingenium.problemDetails`); a few are named exports (`sessionMiddleware`, `startKeepAlive`).

## Calling `next()`

Middleware that lets the request continue must `await next()` or `return next()`.

```ts
app.use(async (ctx, next) => {
  const start = Date.now()
  await next()
  ctx.set('x-response-time', `${Date.now() - start}ms`)
})
```

If you call `next()` without either, the framework thinks the middleware is done and ends the request, while the handler is still running. The client gets an empty or wrong response, and the handler may then write to a context that already belongs to another request. An error in the handler becomes an unhandled rejection. The same goes for callbacks: wrap `setTimeout(next, 100)` in a promise that you await.

To stop the request, write a response and return without calling `next()`. Call `next()` only once: a second call runs the handler again. With the environment variable `INGENIUM_DEBUG=1` it throws instead.

---

## `ingenium.json(opts?)` and `ingenium.urlencoded(opts?)`

```ts
ingenium.json(opts?: { limit?: number }): IngeniumMiddleware
ingenium.urlencoded(opts?: { limit?: number }): IngeniumMiddleware
```

**Both are zero-cost no-op stubs.** Body parsing in Ingenium is lazy — `ctx.body.json()` and `ctx.body.urlencoded()` parse on demand. These factories exist so existing Express migration code (`app.use(express.json())`) compiles and reads naturally without rewriting. The `limit` option is currently ignored; pass `maxBytes` directly to the body method instead. `maxRequestBytes` (2 MiB by default) still applies, so raise it too: `ingenium({ maxRequestBytes: 5_000_000 })`.

```ts
app.use(ingenium.json())                    // no-op
app.post('/users', async (ctx) => {
  const body = await ctx.body.json(undefined, 5_000_000)  // 5 MB cap here
  return body
})
```

---

## `ingenium.static(root, opts?)`

```ts
ingenium.static(root: string, opts?: StaticOptions): IngeniumMiddleware
```

Serve files from a directory.

### `StaticOptions`

```ts
interface StaticOptions {
  prefix?: string             // default ''; removed from the URL path before the file lookup
  index?: string | false      // default 'index.html' — serve when a directory is requested. false disables.
  maxAge?: number             // default 0; Cache-Control: max-age, in MILLISECONDS (Express convention)
  extensions?: string[]       // default [] — fallback extensions to try when path doesn't exist
  dotfiles?: 'allow' | 'deny' | 'ignore'  // default 'ignore' — call next()
  symlinks?: 'allow' | 'deny' // default 'deny': links below the root count as missing files
}
```

### Features

- **Weak ETags** of the form `W/"<size>-<mtime>"`.
- **Conditional GET** via `If-None-Match` and `If-Modified-Since` → 304.
- **`HEAD`** answers with the headers of the `GET`.
- **Range requests** — `Range: bytes=N-M` returns 206 with `Content-Range`, and 416 when the range lies outside the file. `If-Range` is honored. A malformed or multi-part range gets the whole file.
- **MIME negotiation** from extension via an internal map; unknown extensions fall back to `application/octet-stream`.
- **Path traversal protection** — `..` segments return 403. Encoded slashes (`%2F`), `//` and `/./` are not served, so a guard on `/private` cannot be bypassed with another spelling.
- **Symbolic links** are not followed by default (`symlinks: 'deny'`). A file is served only if its real location below the root is the path that was asked for. Anything else counts as a missing file, whether the link stays inside the root or leaves it, so it calls `next()`. The root itself may be a link and can be pointed elsewhere while the app runs. With `symlinks: 'allow'`, links are followed wherever they lead, so use it only for folders that nobody else can write to.
- **Stored names only.** On macOS and Windows too, a file is served only under the name it is stored with: same letter case, same Unicode form, no Windows short names. This does not hold with `symlinks: 'allow'`, which skips the check that enforces it.
- **Dotfile policy** — `'ignore'` (default) calls `next()` so routes can 404, `'deny'` returns 403, `'allow'` serves normally. With `symlinks: 'allow'` the policy also applies to the file a link leads to.

```ts
app.use(ingenium.static('./public'))

app.use('/assets', ingenium.static('./public', {
  prefix: '/assets',        // /assets/app.css → ./public/app.css
  maxAge: 60_000,
  extensions: ['html'],
  dotfiles: 'deny',
}))
```

Unlike in Express, `app.use('/assets', ...)` does not change the path the middleware sees. Without `prefix`, `/assets/app.css` is looked up at `./public/assets/app.css`.

**Put guards on folders, not on single files.** With `extensions` or a directory index, one file has two URLs: `/report` and `/report.html`, or `/docs/` and `/docs/index.html`. `app.use('/report.html', auth)` covers only one of them, `app.use('/reports', auth)` everything in the folder.

Invalid options throw a `TypeError` when the middleware is created.

If earlier middleware has set `Cache-Control`, that value stays and `maxAge` is not used. A guard that sets `private, no-store` therefore keeps its files out of shared caches.

---

## `ingenium.cors(opts?)`

```ts
ingenium.cors(opts?: CorsOptions): IngeniumMiddleware
```

Handle simple requests and preflights. `Vary: Origin` is set whenever the answer depends on the origin, also for requests that are refused or have no `Origin`, so that shared caches keep them apart.

### `CorsOptions`

```ts
interface CorsOptions {
  origin?: CorsOrigin                   // default '*'
  methods?: string[]                    // default GET HEAD PUT PATCH POST DELETE
  allowedHeaders?: string[]             // default: mirror Access-Control-Request-Headers
  exposedHeaders?: string[]             // default: header omitted
  credentials?: boolean                 // default false; throws at construction with origin '*' or true
  maxAge?: number                       // default: header omitted (preflight cache seconds)
  optionsSuccessStatus?: number         // default 204
}

type CorsOrigin =
  | boolean                             // true = reflect; false = disable
  | string                              // exact match, or '*' for wildcard
  | string[]                            // allowlist, exact match
  | RegExp                              // tested against request Origin
  | CorsOriginFn

type CorsOriginFn = (origin: string, ctx: IngeniumContext) =>
  boolean | string | Promise<boolean | string>
```

Preflight (`OPTIONS` with `Access-Control-Request-Method`) is handled inline: the middleware writes the negotiated response and does NOT call `next()`. Simple requests get the appropriate `Access-Control-*` headers stamped before the chain continues.

```ts
app.use(ingenium.cors({
  origin: ['https://app.example.com', 'https://admin.example.com'],
  credentials: true,
  exposedHeaders: ['x-trace-id'],
  maxAge: 3600,
}))
```

- With `credentials: true` you must name the origins. Reflecting any origin would let every site read your users' data.
- Anchor a `RegExp` and escape its dots: `/^https:\/\/[a-z0-9-]+\.example\.com$/`. An unanchored one also matches look-alike hosts such as `example.com.other.test`, and warns in development.
- `Origin: null` (sandboxed frames, local files) is never matched by `true` or a `RegExp`. List `'null'` in an array if you need it.

---

## `ingenium.sse(ctx, opts?)` and `startKeepAlive(stream, intervalMs?)`

```ts
import { sse, startKeepAlive } from 'ingenium'
// or via the factory: ingenium.sse(ctx)

function sse(ctx: IngeniumContext, options?: SseOptions): SseStream
function startKeepAlive(stream: SseStream, intervalMs?: number): () => void
```

### `SseOptions`

```ts
interface SseOptions {
  maxBufferedBytes?: number   // default 4 MiB; Infinity disables
}
```

Events for a client that reads too slowly are kept in memory. Once more than `maxBufferedBytes` are waiting, the next event disconnects that client and emits an `IngeniumSseBackpressureWarning`. An `EventSource` reconnects by itself.

Nothing is sent before the handler returns, so events that you send inside the handler do not count, up to 16 times the limit. Start a long-running producer without awaiting it, as in the example below. Do not wait inside the handler for `send()` to return `true`.

### `SseStream`

```ts
interface SseStream {
  send(event: SseEvent | string): boolean   // false: the client is behind or gone
  comment(text: string): void
  close(): void
  readonly closed: boolean
}
```

Calling `sse(ctx)` sets `Cache-Control: no-cache`, `Connection: keep-alive`, `X-Accel-Buffering: no`, then wires a `PassThrough` into `ctx.stream(..., 'text/event-stream; charset=utf-8')`. The returned stream gives you frame-level control.

### `SseEvent`

```ts
interface SseEvent {
  data: string | object   // strings are written verbatim; objects are JSON-encoded
  event?: string          // 'event:' field
  id?: string             // 'id:' field
  retry?: number          // 'retry:' field, milliseconds
}
```

Multi-line `data` is split per spec — each `\n` produces a separate `data:` line in the frame.

### `startKeepAlive(stream, intervalMs = 15_000)`

Send a `:keepalive` comment frame every `intervalMs` ms (above 0, at most 2,147,483,647; anything else throws a `RangeError`). Returns a cancel function. The interval timer is `unref()`'d so it never holds the event loop alive on its own; it also self-cancels when `stream.closed` becomes true.

```ts
app.get('/events', (ctx) => {
  const stream = ingenium.sse(ctx)
  const cancel = startKeepAlive(stream, 15_000)

  let n = 0
  const t = setInterval(() => {
    if (stream.closed) { clearInterval(t); cancel(); return }
    stream.send({ event: 'tick', id: String(n), data: { n: n++ } })
  }, 1000)
})
```

---

## `ingenium.rateLimit(opts?)`

```ts
ingenium.rateLimit(opts?: RateLimitOptions): RateLimitMiddleware
```

Fixed-window in-memory rate limiter. Each key is allowed at most `max` requests per `windowMs`. Over-limit responses return 429 with `Retry-After` and a JSON body. Passing responses get `X-RateLimit-Limit`, `X-RateLimit-Remaining`, `X-RateLimit-Reset` (unix seconds).

### `RateLimitOptions`

```ts
interface RateLimitOptions {
  windowMs?: number                                       // default 60_000
  max?: number                                            // default 100
  keyGenerator?: (ctx: IngeniumContext) => string | Promise<string>   // default: ctx.ip, IPv6 grouped
  ipv6Subnet?: number                                     // default 64
  skip?: (ctx: IngeniumContext) => boolean | Promise<boolean>         // default: never skip
  store?: RateLimitStore                                  // default: in-process MemoryStore
  name?: string                                           // default: made from windowMs and max
}

interface RateLimitMiddleware extends IngeniumMiddleware {
  reset(key: string): Promise<void>                       // clear one client's counter
}

interface RateLimitStore {
  hit(key: string, windowMs: number): Promise<{ count: number; resetAt: number }>
  reset(key: string): Promise<void>
}
```

The default `MemoryStore` is exported as `RateLimitMemoryStore` for tests. Its cleanup interval is `unref()`'d so it never holds the event loop alive. Swap in a Redis-backed store (or any other) when running multiple replicas — the store interface is Promise-returning so distributed implementations fit cleanly.

### Several limiters

A limiter without a `store` has counters of its own. In a store that you pass in, each limiter keeps its counters under its `name`, so several limiters can share one store or one Redis:

```ts
const store = new RateLimitMemoryStore()   // or a RedisRateLimitStore

app.use(ingenium.rateLimit({ windowMs: 60_000, max: 1000, store }))

const loginLimit = ingenium.rateLimit({
  name: 'login',
  windowMs: 15 * 60_000,
  max: 5,
  store,
  keyGenerator: async (ctx) => (await ctx.body.json(LoginSchema)).name,
})
app.use('/login', loginLimit)

app.post('/login', async (ctx) => {
  const credentials = await ctx.body.json(LoginSchema)
  const user = await checkPassword(credentials)
  await loginLimit.reset(credentials.name)   // a successful login clears the counter
  return { id: user.id }
})
```

- The default name is made from `windowMs` and `max`. Limiters that have both in common need a `name` each. Without one they count together, and you get an `IngeniumRateLimitWarning` only if they use the same store object.
- Use the same `name` on every replica.
- `limiter.reset(ctx)` clears the counter of the client behind a request, by running it through the limiter's `keyGenerator`. `limiter.reset(key)` takes a key exactly as that generator returns it; with the default generator that is not `ctx.ip` for IPv6 clients, which are counted per network, so pass the context there. `store.reset(key)` does not know the limiter's name and clears nothing.

### Behind a proxy

Clients are told apart by `ctx.ip`. Behind a reverse proxy that is the address of the proxy, so all clients share one limit until you set [`trustProxy`](./context.md#network-info):

```ts
const app = ingenium({ trustProxy: 'loopback' })   // the proxy runs on this machine

app.use(ingenium.rateLimit({
  windowMs: 60_000,
  max: 100,
  skip: (ctx) => ctx.path === '/health',
}))
```

- IPv6 clients are grouped by their `/64` network, because one customer usually has a whole `/64`. `ipv6Subnet` changes the size. Addresses that stand for one IPv4 client (`::ffff:0:0/96`, NAT64 `64:ff9b::/96`, 6to4 `2002::/16`) are counted by that IPv4 address. If your network uses a NAT64 prefix of its own, all clients behind it share one limit until you pass a `keyGenerator`. A custom `keyGenerator` such as `(ctx) => ctx.ip` loses the grouping.
- To limit by user, return the user id from `keyGenerator`. Do not return a header that the client can choose. Keys longer than 256 characters are hashed.
- `windowMs` must be a positive number and `max` a positive integer; anything else throws at construction. For no limit, use `skip`.

---

## `ingenium.idempotency(opts?)`

```ts
ingenium.idempotency(opts?: IdempotencyOptions): IngeniumMiddleware
```

Lets clients retry safely. The first response to a request with an `Idempotency-Key` header is stored, and a repeat with the same key gets that response again without running the handler. Requests without the header pass through.

```ts
interface IdempotencyOptions {
  header?: string                          // default 'Idempotency-Key'
  store?: IdempotencyStore                 // default in-process IdempotencyMemoryStore
  ttlSeconds?: number                      // default 86_400 (24 h)
  scope?: (ctx: IngeniumContext) => string | Promise<string>   // default: the Authorization header
  methods?: readonly HttpMethod[]          // default POST, PATCH, DELETE
  cacheable?: (statusCode: number) => boolean   // default 2xx, 3xx, 4xx except 408, 425, 429
  verifyRequest?: boolean                  // default true
}
```

- `scope` keeps the keys of different callers apart. Without an `Authorization` header there is no default scope and nothing is stored. With cookie sessions, return the user id. Never return a constant, or one user can receive another's response.
- `/pay`, `/pay/` and `//pay` are one route, so they share a key. The path is compared as the router reads it.
- `methods` accepts any letter case. An empty list, or a `header` that is not a header name, throws a `TypeError`.
- A key that comes back with a different query string or body gets a 422 `IDEMPOTENCY_KEY_REUSED`. A body that the handler streamed or parsed as multipart is not compared.
- If the handler completes after `requestTimeoutMs`, its response is lost. A retry then gets a 409 `IDEMPOTENCY_OUTCOME_UNKNOWN` until the TTL ends, so that the work is not done twice. If the handler threw, or passed an error status to `ctx.json()` or `ctx.halt()`, a retry runs normally.
- Concurrent requests with the same key wait for the first one, within one process. Two replicas can still run the same key at the same moment.

```ts
app.use('/payments', ingenium.idempotency({ scope: (ctx) => String(ctx.state.userId) }))
```

Use a shared store, such as the one in [`ingenium-redis`](../../packages/ingenium-redis), when you run several replicas.

---

## `ingenium.problemDetails(opts?)`

```ts
ingenium.problemDetails(opts?: ProblemDetailsOptions): IngeniumMiddleware
```

Send errors as RFC 7807 `application/problem+json`: `type`, `title`, `status`, `detail` and `instance`. Register it first, so that it sees errors from all other middleware. The 404 and 405 for requests that match no route do not pass through middleware as errors and keep the default JSON shape.

| Option | Default | Notes |
|---|---|---|
| `typeBaseUrl` | `'about:blank'` | Prefix for `type`; the error code is appended, as in `https://api.example.com/errors/not-found`. |
| `includeStack` | `false` | Adds the stack trace. Do not use it in production. |
| `instance` | `ctx.path` | Return `undefined` to leave the field out. |

```ts
app.use(ingenium.problemDetails({ typeBaseUrl: 'https://api.example.com/errors/' }))
```

---

## `sessionMiddleware(opts)`

```ts
import { sessionMiddleware, type Session } from 'ingenium'

function sessionMiddleware(opts: SessionOptions): IngeniumMiddleware
```

Cookie-backed session middleware. HMAC-SHA256-signed session ids (18 random bytes / 144 bits), `crypto.timingSafeEqual` verification, secret rotation, in-process default store.

### `SessionOptions`

```ts
interface SessionOptions {
  secret: string | string[]              // index 0 signs; all entries verify (rotation)
  cookieName?: string                    // default 'ingenium.sid'
  maxAgeSeconds?: number                 // default 604_800 (7 days)
  rolling?: boolean                      // default false; refresh expiry on every request
  saveUninitialized?: boolean            // default false; also save sessions nobody wrote to
  cookie?: SessionCookieOptions
  store?: SessionStore                   // default in-process SessionMemoryStore
}

interface SessionCookieOptions {
  domain?: string
  path?: string                          // default '/'
  httpOnly?: boolean                     // default true
  sameSite?: 'lax' | 'strict' | 'none'   // default 'lax'
  secure?: boolean                       // default: on when NODE_ENV is 'production'
}
```

A session is saved, and its cookie sent, once a handler writes to it. `saveUninitialized: true` saves every new session, which lets anonymous traffic fill the store.

A `secure` cookie is only sent over HTTPS. `maxAgeSeconds` must be a positive number.

### `Session` (attached as `ctx.session`)

```ts
interface Session {
  readonly id: string
  readonly data: Readonly<Record<string, unknown>>
  get<T = unknown>(key: string): T | undefined
  set(key: string, value: unknown): void
  delete(key: string): void
  destroy(): Promise<void>
  regenerate(): Promise<void>     // new id, same data — use after privilege change
}
```

Mutations (`set`, `delete`, `destroy`, `regenerate`) mark the session dirty so the middleware persists changes after the handler returns.

If the user logged out while the request was running, `regenerate()` does not bring the session back: `get()` returns `undefined` for the old values, and only keys that this request added are saved. With `csrf({ storage: 'session' })`, `regenerate()` also [voids the CSRF token](./csrf.md#session).

### `SessionStore`

```ts
interface SessionStore {
  get(id: string): Promise<Record<string, unknown> | null>
  set(id: string, data: Record<string, unknown>, ttlSeconds: number): Promise<void>
  destroy(id: string): Promise<void>
  touch?(id: string, ttlSeconds: number): Promise<void | boolean>   // optional, used by rolling sessions
  replace?(id: string, data: Record<string, unknown>, ttlSeconds: number): Promise<boolean>   // recommended
  rename?(oldId: string, newId: string, data: Record<string, unknown>, ttlSeconds: number): Promise<boolean>   // recommended
}
```

`replace` overwrites a session only if it still exists and tells whether it did. Implement it atomically (in Redis: `SET ... XX`), so that a request that is still running when the user logs out cannot save the session again.

`rename` backs `regenerate()`. If `oldId` still exists, it removes it, stores the data under `newId` and resolves to `true`; otherwise it stores nothing and resolves to `false`. Let the removal decide: use the count that `DEL` returns in Redis, or the affected rows of an `UPDATE` in SQL.

Both are optional. Without them the middleware checks with `get` first, and a logout that lands between the check and the write is missed.

**Remember renames for about a minute.** A logout that arrives while another request of the same session runs `regenerate()` carries the old id. For it to work, `rename` should store `oldId -> newId` in the same atomic step, and `destroy(oldId)` should follow that trail, over several renames if needed. `get(oldId)` must still find nothing. `SessionMemoryStore` and `RedisSessionStore` do this. For up to a minute after `regenerate()`, a cookie with the old id can therefore end the session, but never read it.

`touch` may resolve to `false` for a session that is gone.

The default `SessionMemoryStore` is exported for tests. Swap in Redis/Postgres for clustered deployments — implementations must be safe to call concurrently for distinct ids; per-id ordering is the caller's concern.

### Module-augmentation pattern for typed `ctx.session`

```ts
import { sessionMiddleware, type Session } from 'ingenium'

declare module 'ingenium' {
  interface IngeniumContext {
    session: Session
  }
}

const app = ingenium()
app.use(sessionMiddleware({
  secret: process.env.SESSION_SECRET!,
}))

app.post('/login', async (ctx) => {
  const user = await checkPassword(await ctx.body.json(LoginSchema))
  await ctx.session.regenerate()              // fresh id against fixation
  ctx.session.set('userId', user.id)
  return { ok: true }
})

app.post('/logout', async (ctx) => {
  await ctx.session.destroy()
  return { ok: true }
})
```
