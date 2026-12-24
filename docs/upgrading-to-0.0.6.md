# Upgrading to 0.0.6

0.0.6 is a hardening release. It closes several security holes, and some of
those fixes change behaviour that an app may rely on. This page lists every
breaking change with the edit it needs. The full list of changes is in the
[changelog](../CHANGELOG.md#006---2026-12-23).

0.0.6 has security holes of its own. Install 0.0.7 or later instead, and read
[Upgrading to 0.0.7](./upgrading-to-0.0.7.md) after this page.

## Before you start

- **Upgrade all `ingenium*` packages in one step.** `ingenium-bun` 0.0.6 relies
  on core 0.0.6 to cap uploads of unknown length, and `ingenium-redis` 0.0.6
  relies on it to pick up jobs that another process enqueued.

  ```sh
  npm install ingenium@0.0.6
  # and, if you use them:
  npm install ingenium-auth@0.0.6 ingenium-redis@0.0.6 ingenium-compat@0.0.6
  ```

- **Run your type checker, then start the app once.** Most of the changes below
  show up there: a compile error, or a message at startup that names the bad
  setting.
- **Read the changes that neither step reports.** They are
  [middleware order](#middleware-runs-in-registration-order),
  [prefix scoping](#prefixed-middleware-covers-every-request-under-the-prefix),
  [routing](#more-paths-match-a-route),
  [`onError` return values](#apponerror-return-values-are-sent),
  [signed cookies](#signed-cookies-from-earlier-versions-read-as-null),
  [trust proxy](#forwarded-headers-count-only-from-a-trusted-peer),
  [CSRF tokens after login](#csrf-tokens-end-with-the-session-id),
  [idempotency keys](#idempotency-keys-are-checked),
  [static paths](#static-files-refuse-ambiguous-paths) and
  [Redis queues](#redis-queue-jobs-can-be-delivered-again).

## Imports and types

### JWT and API-key auth moved to `ingenium-auth`

The core package no longer exports `jwtMiddleware`, `verifyJwt`, `fetchJwks`,
`clearJwksCache`, `apiKeyMiddleware`, `IngeniumJwtKeyAlgMismatchError` or their
types, and `ingenium.jwt()` and `ingenium.apiKey()` are gone.

```sh
npm install ingenium-auth@0.0.6
```

```ts
// Before
import { ingenium, jwtMiddleware } from 'ingenium'

const app = ingenium()
app.use(jwtMiddleware({ secret: process.env.JWT_SECRET! }))
app.use('/partner', ingenium.apiKey({ keys: [process.env.PARTNER_KEY!] }))
```

```ts
// After
import { ingenium } from 'ingenium'
import { apiKeyMiddleware, jwtMiddleware } from 'ingenium-auth'

const app = ingenium()
app.use(jwtMiddleware({ secret: process.env.JWT_SECRET! }))
app.use('/partner', apiKeyMiddleware({ keys: [process.env.PARTNER_KEY!] }))
```

`ingenium-auth` is also stricter about its settings. See
[JWT and API-key settings](#jwt-and-api-key-settings).

### `ctx.params` lists the params of the path

App and scope verbs now infer params from the path, as `Router` already did. An
unknown name is a compile error. Nothing changes at runtime.

```ts
// Before: compiled, and was undefined at runtime
app.get('/users/:id', (ctx) => ({ id: ctx.params.userId }))
```

```ts
// After
app.get('/users/:id', (ctx) => ({ id: ctx.params.id }))
```

On a route with params, casting to a bare `IngeniumContext` no longer compiles.
Cast to `typeof ctx` instead:

```ts
// Before
app.get('/posts/:id/edit', (ctx) => {
  const token = (ctx as IngeniumContext & { csrfToken(): string }).csrfToken()
  return { token }
})
```

```ts
// After
app.get('/posts/:id/edit', (ctx) => {
  const token = (ctx as typeof ctx & { csrfToken(): string }).csrfToken()
  return { token }
})
```

### `app.ws` is typed only after `enableWebSockets(app)`

`enableWebSockets` is now an assertion function. Calling it on a `const app` is
enough. Code that receives the app from elsewhere has to say so in its type.

```ts
// Before
function registerSockets(app: IngeniumApp) {
  app.ws('/echo', (socket) => socket.on('message', (m) => socket.send(m)))
}
```

```ts
// After
import type { WebSocketApp } from 'ingenium'

function registerSockets(app: WebSocketApp) {
  app.ws('/echo', (socket) => {
    socket.on('message', (m) => socket.send(m))
  }, { origin: true })
}
```

A custom `origin` verifier must return, or resolve to, exactly `true`. Any other
value refuses the connection.

### Call `ctx.queue`, do not destructure it

`ctx.queue` is a method now, which keeps apps with queues on the fast path.

```ts
// Before
app.post('/signup', async (ctx) => {
  const { queue } = ctx
  await queue('emails').add({ to: 'ada@example.com' })
})
```

```ts
// After
app.post('/signup', async (ctx) => {
  await ctx.queue('emails').add({ to: 'ada@example.com' })
})
```

## Middleware and routing

### Middleware runs in registration order

Before 0.0.6, all middleware without a path ran before any middleware with a
path, whatever order you registered it in. Now the order in your code is the
order at runtime. Anything a prefixed middleware depends on must be registered
above it.

```ts
// Before: worked, because the session middleware jumped the queue
app.use('/api', requireUser)
app.use(sessionMiddleware({ secret: process.env.SESSION_SECRET! }))
```

```ts
// After
app.use(sessionMiddleware({ secret: process.env.SESSION_SECRET! }))
app.use('/api', requireUser)
```

This also means that a guard registered above `ingenium.static(...)` now
protects the files below its prefix, which it did not do before.

### Prefixed middleware covers every request under the prefix

`app.use('/admin', guard)` now compares `/admin` with the path of the request.
Before, it compared it with the pattern of the matched route, so a request that
was served by a route such as `/:section/:page` skipped the guard. Spellings such
as `/ADMIN` and `/%61dmin` count as `/admin` too.

**Middleware with a `:param` in its prefix now starts to run.** Before, it ran only
for routes that spell the param exactly the same way. Now the param matches any
segment of the path, literal routes included:

```ts
app.use('/users/:userId', loadUser)

app.get('/users/:id', (ctx) => ({ id: ctx.params.id })) // Before: skipped. After: runs
app.get('/users/me', () => ({ me: true }))              // Before: skipped. After: runs
```

So `app.use('/:tenant/admin', auth)` runs for `/acme/admin`, whichever route serves
it. Look through these prefixes before you upgrade, because a guard can now refuse
requests that it used to let through. A constraint narrows the prefix:

```ts
app.use('/users/:userId(\\d+)', loadUser) // runs for /users/42, not for /users/me
```

An optional param matches with and without a value. Middleware on `/users/:id?` now
covers `/users` and everything below it, and `/:lang?` covers the whole app.

Otherwise no edit is needed, unless you relied on middleware being skipped. In that
case, give it a narrower prefix.

A `*` or `?` inside a segment throws, because such a prefix never matched anything:

```ts
// Before: the guard never ran
app.use('/admin*', requireAdmin)
```

```ts
// After: covers /admin and everything below it, but not /administrator
app.use('/admin', requireAdmin)
```

### More paths match a route

The router now follows the documented precedence for every set of routes
([ADR 0007](adr/0007-router-backtracking-and-optional-params.md)).

- With `/users/me/x` and `/users/:id/y`, a request for `/users/me/y` reaches the
  second route with `id` set to `me`. It was a 404.
- `/users/:id?` also serves `/users`, without an `id`. It was a 404. If you
  registered a separate `/users` route as a workaround, that route still wins.
- A `GET` route answers `HEAD`, unless you registered a `HEAD` handler. `HEAD`
  was a 405, and `HEAD` is now part of the `Allow` header.

If a literal name must never reach the less specific route, say so:

```ts
app.get('/users/me/x', () => ({ page: 'x' }))
app.get('/users/:id/y', (ctx) => {
  if (ctx.params.id === 'me') throw new IngeniumNotFoundError()
  return { id: ctx.params.id }
})
```

An optional param followed by a required one is ambiguous and throws when the
app composes its routes. Register the two forms:

```ts
// Before
app.get('/:lang?/:page', (ctx) => ({ page: ctx.params.page }))
```

```ts
// After
app.get('/:page', (ctx) => ({ page: ctx.params.page }))
app.get('/:lang/:page', (ctx) => ({ lang: ctx.params.lang, page: ctx.params.page }))
```

### `app.onError` return values are sent

A value returned from `onError` used to be ignored, and the client received an
empty `200`. It is now the response body, with the status of the error, or 500 if
the error has none. If you neither write nor return anything, the default error
response is sent instead of an empty `200`.

```ts
// Before: the returned object was dropped
app.onError((err, ctx) => {
  if (err instanceof IngeniumError) throw err
  ctx.json({ error: 'Something went wrong' }, 500)
  return { logged: true }
})
```

```ts
// After: write the response, or return it, but not both
app.onError((err) => {
  if (err instanceof IngeniumError) throw err
  return { error: 'Something went wrong' }
})
```

A response that you write with `ctx.json()` and friends still wins over the
returned value, so handlers that do both keep working.

### The app waits for async plugins and scopes

`app.register()` and async `app.scope()` registrars finish before the app answers
its first request, even if you did not await them. If one rejects, `listen()` and
every request fail with that error. Before, its routes and guards were silently
missing.

For a plugin that may fail, handle the error yourself:

```ts
try {
  await app.register(metricsPlugin)
} catch (err) {
  console.warn('running without metrics', err)
}
```

A plugin that awaits `app.listen()` or `app.inject()` now waits for itself. Move
that call out of the plugin.

## Settings that now throw at startup

These values were accepted before and switched a protection off, or made it do
something else than intended. They now throw when the app or the middleware is
created.

| Setting | Rejected values | Use instead |
| --- | --- | --- |
| `requestTimeoutMs` | `0`, negative, `NaN` | leave it out for no timeout |
| `maxRequestBytes`, `poolSize`, `queueDrainTimeoutMs` | negative, `NaN` | `0` and up |
| `cookieSecrets` | empty strings | at least one real secret |
| `trustProxy` | invalid addresses or CIDR blocks, fractional or negative hop counts, `'1'` | `1`, `'10.0.0.0/8'`, `'loopback'` |
| `rateLimit`: `windowMs`, `max` | `0`, negative, `NaN`, a fractional `max` | a positive number, or `skip` for no limit |
| `idempotency`: `ttlSeconds`; session: `maxAgeSeconds` | `NaN`, `0`, negative | a positive number |
| `cors`: `maxAge`; `static`: `maxAge` | `NaN`, `Infinity` | a finite number |
| `csrf`: `secret` | empty strings | a real secret |
| cookie `name`, `path`, `domain`, `sameSite`, `priority`, `maxAge`, `expires` | values that would break the header | valid attributes |
| `multipart()` limits and `maxBytes` arguments | negative, `NaN` | `0` and up |
| `startKeepAlive` interval | `0`, negative, `NaN` | 1 ms and up |
| `app.queue`: `concurrency`, `retries`, `backoffMs` | `NaN`, `Infinity` for `concurrency`, a `backoffMs` that is not a function | finite numbers |
| `app.cron`: `timezone` | unknown zones | an IANA name such as `'Europe/Paris'` |

The usual cause is a missing environment variable:

```ts
// Before: Number(undefined) is NaN, and the timeout was silently off
const app = ingenium({ requestTimeoutMs: Number(process.env.TIMEOUT_MS) })
```

```ts
// After
const app = ingenium({ requestTimeoutMs: Number(process.env.TIMEOUT_MS ?? 30_000) })
```

### JWT and API-key settings

`jwtMiddleware` throws when `audience` or `issuer` is present but `undefined`,
`null` or empty. Before, a missing environment variable switched the check off
without a word. `verifyJwt` does the same.

```ts
// Throws in 0.0.6 if JWT_AUDIENCE is not set, which is usually what you want
app.use(jwtMiddleware({
  secret: process.env.JWT_SECRET!,
  audience: process.env.JWT_AUDIENCE!,
}))
```

```ts
// If the audience really is optional, leave the key out
const audience = process.env.JWT_AUDIENCE
app.use(jwtMiddleware({
  secret: process.env.JWT_SECRET!,
  ...(audience ? { audience } : {}),
}))
```

Also rejected at startup: `clockSkewSeconds`, `maxAgeSeconds` and `jwksCacheMs`
that are negative or not finite, empty secrets of any type, and API keys that
are blank. The last one catches a trailing comma:

```ts
// Before: 'k1, '.split(',') added a key that consists of one space
app.use(apiKeyMiddleware({ keys: process.env.API_KEYS!.split(',') }))
```

```ts
// After
app.use(apiKeyMiddleware({
  keys: process.env.API_KEYS!.split(',').map((key) => key.trim()).filter(Boolean),
}))
```

These tokens and keys are refused at request time, with the usual 401:

- Tokens signed with an RSA key shorter than 2048 bits, tokens with a `crit`
  header, and tokens over 64 KiB.
- JWKS entries that are not meant for signatures, or whose `alg` differs from the
  token's.
- A plain `http:` `jwksUrl` on localhost when `NODE_ENV` is `production`. If you run
  a sidecar that serves the keys, set `allowInsecureLocalJwks: true`. Never do so
  when a request or a tenant can influence the URL.
- JWKS hosts that resolve to a private address. For an issuer on a private
  network, load the key yourself:

```ts
app.use(jwtMiddleware({
  algorithms: ['RS256'],
  secret: async (header) => loadPublicKey(header.kid),
}))
```

## Sessions, cookies and proxies

### Signed cookies from earlier versions read as `null`

The signature of `ctx.cookies.set(name, value, { signed: true })` now covers the
cookie name, so that a value signed for one cookie cannot be used as another.
Cookies signed by 0.0.5 and earlier do not verify any more, and
`ctx.cookies.get(name, { signed: true })` returns `null` for them.

There is no code to change if you already treat `null` as "not set". Users who
hold such a cookie need a new one, for example by signing in again. Cookies of
`sessionMiddleware` and `csrfMiddleware` use their own signatures and stay valid.

### CSRF tokens end with the session id

With `csrf({ storage: 'session' })`, a token now belongs to the session id it was
issued for. `session.regenerate()`, which you call on login, voids it. Pages that
are rendered after the login need no change. A single-page app that keeps its
token must take the new one:

```ts
// Before: the page kept using the token it had
app.post('/login', async (ctx) => {
  await ctx.session.regenerate()
  return { ok: true }
})
```

```ts
// After
app.post('/login', async (ctx) => {
  await ctx.session.regenerate()
  return { ok: true, csrfToken: ctx.state.csrfToken }
})
```

Tokens in existing sessions are replaced on the next request, so a form that is
open during the upgrade gets one 403.

### Session stores of your own should implement `replace` and `rename`

Both methods are optional. They close the window in which a request that is still
running saves a session that the user has just logged out of. Without them the
window is smaller than in 0.0.5, but still there. The memory store and
`RedisSessionStore` have both. See
[`SessionStore`](api/middleware.md#sessionstore).

### Forwarded headers count only from a trusted peer

With a `trustProxy` list, keyword or function, `X-Forwarded-Proto` and
`X-Forwarded-Host` used to be believed from any client. They are now ignored
unless the connecting peer is trusted, as `X-Forwarded-For` already was.

If `ctx.protocol` turns into `http` behind your load balancer, or a redirect to
HTTPS starts to loop, the address of the load balancer is missing from the list:

```ts
// Before: the balancer at 10.0.3.7 was not covered, and its headers still counted
const app = ingenium({ trustProxy: 'loopback' })
```

```ts
// After
const app = ingenium({ trustProxy: ['loopback', '10.0.0.0/8'] })
```

When several proxies append to these headers, the entry added by the outermost
trusted proxy is used, not the first one in the list. `trustProxy: true` still
takes the first one.

A peer whose address is unknown, because it disconnected at once, is now
`0.0.0.0` instead of `127.0.0.1`.

### Rate limits group IPv6 clients by /64

One IPv6 customer usually controls a whole /64 network, so the default key now
covers that network. Set `ipv6Subnet: 128` to count single addresses.

## Request bodies, files and responses

### Idempotency keys are checked

If a key arrives again with a different query string or body, the request is
refused with 422 and the code `IDEMPOTENCY_KEY_REUSED`. Before, the client got
the stored response of the other request. Clients should create one key per
operation. To return to the old behaviour:

```ts
app.use(ingenium.idempotency({ verifyRequest: false }))
```

If a request runs into `requestTimeoutMs` but its handler completes later, a retry
gets a 409 with the code `IDEMPOTENCY_OUTCOME_UNKNOWN`. Before, the handler ran a
second time. The work is done but its response is lost, so clients should look up
the result instead of repeating the request. If the handler failed, a retry runs
as usual.

### Static files refuse ambiguous paths

A path that contains `..` is a 403, even if it stays inside the root. Paths with
an encoded slash (`%2F`), `//` or `/./` are not served, and neither is a name in
the wrong letter case on macOS and Windows. Links that a browser follows are not
affected, except for wrong letter case.

To serve a folder below a URL prefix, use the new `prefix` option. The path given
to `app.use` was never removed from the file path:

```ts
// Looks for ./public/assets/logo.svg, before and after
app.use('/assets', ingenium.static('./public'))
```

```ts
// Looks for ./public/logo.svg
app.use('/assets', ingenium.static('./public', { prefix: '/assets' }))
```

A `Cache-Control` header that earlier middleware has set is now kept. If you set a
global default such as `no-cache` above `static`, your files get that value
instead of `maxAge`.

### Form bodies have no prototype

`ctx.body.urlencoded()` returns an object without a prototype, as
`ctx.body.multipart()` already did.

```ts
// Before
app.post('/subscribe', async (ctx) => {
  const form = await ctx.body.urlencoded()
  return { subscribed: form.hasOwnProperty('email') }
})
```

```ts
// After
app.post('/subscribe', async (ctx) => {
  const form = await ctx.body.urlencoded()
  return { subscribed: Object.hasOwn(form, 'email') }
})
```

An upload that is cut off, or that does not match its `Content-Length`, now
rejects with a 400. Before, it could hang or arrive as if it were complete.

### Slow event-stream clients are disconnected

A client that falls more than 4 MiB behind on an `sse(ctx)` stream is
disconnected, because the backlog was kept in memory without a limit. `send()`
returns `false` when the client is behind. Raise the limit if your events are
large:

```ts
app.get('/events', (ctx) => {
  const stream = sse(ctx, { maxBufferedBytes: 16 * 1024 * 1024 })
  stream.send({ event: 'ready', data: 'ok' })
})
```

Events are only sent once the handler has returned. Start a long-running producer
without awaiting it.

### Clients that stop reading are disconnected

A client that takes nothing of a waiting response for 120 seconds is disconnected.
Slow handlers, quiet event streams and slow but steady downloads are not affected.
A download that the user pauses is. If you serve such downloads, raise the limit:

```ts
const app = ingenium({
  transport: new NodeAdapter({ responseStallTimeoutMs: 600_000 }), // 0 disables
})
```

The HTTP/2 adapters have the same option. They count progress in steps of 64 KB, so a
client that needs longer than the timeout for 64 KB is disconnected as well.

### `ctx.body.stream()` is not the Node request

It used to return the `IncomingMessage` for some requests, and code could read
`headers` or `socket` from it. It is a plain `Readable` now. Use `ctx.headers` and
`ctx.ip`.

If you pipe the stream, prefer `pipeline()`. It rejects when the upload breaks off:

```ts
// Before: never resolves if the client disconnects
app.post('/upload', async (ctx) => {
  const file = createWriteStream('/tmp/upload')
  ctx.body.stream().pipe(file)
  await once(file, 'finish')
  return { ok: true }
})
```

```ts
// After
import { pipeline } from 'node:stream/promises'

app.post('/upload', async (ctx) => {
  await pipeline(ctx.body.stream(), createWriteStream('/tmp/upload'))
  return { ok: true }
})
```

### HTTP/2 has limits

`Http2Adapter` and `Http2cAdapter` now allow 100 concurrent requests per
connection, close a connection after 120 seconds without a request, and give a
client 300 seconds to send a body. Change them if you need to:

```ts
const transport = new Http2cAdapter({
  maxConcurrentStreams: 250,
  sessionIdleTimeoutMs: 600_000,
  requestTimeoutMs: 0, // no limit, for very long uploads
})
const app = ingenium({ transport })
```

## Shutdown and background jobs

### `onShutdown` runs after the server has drained

`gracefulShutdown` used to call `onShutdown` first, so requests that were still
running lost their database. It now runs last, also when closing the server
failed. Remove workarounds such as a delay before closing the pool. Code that has
to run first, for example to fail a readiness probe, belongs in a signal handler
of its own:

```ts
// Before
gracefulShutdown(server, {
  onShutdown: async () => {
    ready = false
    await db.close()
  },
})
```

```ts
// After
process.once('SIGTERM', () => { ready = false })
gracefulShutdown(server, { onShutdown: () => db.close() })
```

### Redis queue jobs can be delivered again

If a worker process dies, its jobs return to the queue after
`visibilityTimeoutMs` (default 5 minutes). They used to be lost. A job can
therefore run twice, so workers must be idempotent. The lease is extended while a
job runs, so long jobs are fine as long as they do not block the event loop.

```ts
app.queue<{ orderId: string }>('receipts', {
  store: new RedisQueueStore({
    client: redis,
    prefix: 'ingenium:queue:receipts:',
    visibilityTimeoutMs: 60_000, // 0 restores the old behaviour
  }),
}, async (job) => {
  if (await receiptAlreadySent(job.data.orderId)) return
  await sendReceipt(job.data.orderId)
})
```

Old and new processes can share a queue during a rolling deploy. Jobs that were
already stuck before the upgrade are not recovered.

If Redis cannot be reached when a job fails with attempts left, `onFailed` is not
called any more, because the job is delivered again.

### Cron schedules follow Vixie cron

- A step such as `*/2` in the day-of-month or day-of-week field no longer counts
  as a restriction, so both day fields must match. `0 0 */2 * 1` now means
  "Mondays that fall on an odd day". It used to mean "odd days, and every Monday".
  If you want the old meaning, write the days out:

  ```ts
  // Before
  app.cron('0 0 */2 * 1', report)
  ```

  ```ts
  // After
  app.cron('0 0 1-31/2 * 1', report)
  ```

- When clocks change, a job at a fixed time runs once. It used to be skipped in
  spring and to run twice in autumn.

## Companion packages

### `ingenium-compat`: errors from Express middleware

A 4xx error from an Express middleware, for example `body-parser` on malformed
JSON, now arrives in `app.onError` as an `IngeniumError` with the right status.
It was a 500. The original error is in `cause`.

```ts
// Before
app.onError((err, ctx) => {
  if (err instanceof SyntaxError) return ctx.json({ error: 'Bad JSON' }, 400)
  throw err
})
```

```ts
// After
app.onError((err, ctx) => {
  if (err instanceof IngeniumError && err.cause instanceof SyntaxError) {
    return ctx.json({ error: 'Bad JSON' }, 400)
  }
  throw err
})
```

Keys in `ctx.state` that share a name with something on the request, such as `ip`,
`headers` or `query`, are no longer copied onto `req`. Rename them.

### `ingenium-cli`

The 0.0.5 CLI did not start when installed from npm; 0.0.6 does. Project names
must follow the npm naming rules, and unknown options exit with code 2.

### OpenAPI documents

The extension fields `x-rift-optional` and `x-rift-wildcard` are now called
`x-ingenium-optional` and `x-ingenium-wildcard`. Optional path params are marked
`required: true`, as OpenAPI demands. Update tools that read these fields.
