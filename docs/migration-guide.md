# Express → Ingenium Migration Guide

Ingenium (`ingenium`) is a small, typed HTTP framework with an Express-shaped API and a lazy-composed middleware pipeline. Most Express code ports over by renaming `app` → `ingenium()` and dropping the `req, res, next` triple for a single `ctx`. There is **one intentional breaking change**: handlers return values instead of calling `res.send` / `res.json`. Whatever you `return` from a handler is reflected to the wire (object → JSON, string → text, or HTML if it starts with `<`, `Buffer` → octet-stream, `Readable` → stream, `undefined` → 204). You can still call `ctx.json(...)` etc. explicitly when you want control over status or headers.

---

## Automated migration: `ingenium migrate`

`ingenium-cli` does the mechanical half of the move. Run it in the folder of an
Express 4 or 5 app:

```sh
npx ingenium-cli migrate            # prints a report and a diff, writes nothing
npx ingenium-cli migrate --write    # applies the diff
```

It needs the `typescript` package to parse the project (plain JavaScript too) and takes
the one the project has installed. See [`docs/api/cli.md`](api/cli.md#ingenium-migrate-dir)
for the flags and exit codes.

The command works in two stages.

**Stage 1 is a rewrite that keeps your handlers as they are.** The app and its routers
are created by Ingenium, and every Express handler and middleware keeps running behind
the compat shim described [below](#express-style-middleware-via-the-compat-shim):

| Express | After `ingenium migrate --write` |
| --- | --- |
| `const app = express()` | `const app = ingenium()` |
| `express.Router()`, `Router()` | `ingenium.Router()` |
| `app.use(cors())`, `app.use(express.json())` | `app.use(expressCompat(cors()))`, `app.use(expressCompat(express.json()))` |
| `app.use(fn)` | `app.use(expressCompat(fn))`, or `app.use(expressBridge.handler(fn))` when `fn` uses `req.get()` or `res.cookie()` |
| `app.use('/assets', express.static(dir))` | `app.use('/assets', expressBridge.mount('/assets', express.static(dir)))` |
| `app.get('/users/:id', auth, show)` | `app.get('/users/:id', expressCompat(auth), expressBridge.handler(show))` |
| `app.use('/api', router)` | unchanged |
| `app.use(router)` | `app.use('/', router)` |
| `app.use(fn)` after the routes (a 404 handler, a static folder) | `expressBridge.fallback(app, fn)` |
| `app.use((err, req, res, next) => ...)` | `expressBridge.onError(app, (err, req, res, next) => ...)` |
| `app.listen(port, () => ...)` | `app.listen(port).then(() => ...)` |
| `app.disable('x-powered-by')`, `app.disable('etag')` | removed: Ingenium sends neither header |

`expressCompat` comes from `ingenium-compat` and wraps one middleware. `expressBridge`
is a file the command adds to your project, `express-bridge.cjs`, `.mjs` or `.ts`, next
to the files that use it. It holds the five things an Express app relies on that
`expressCompat` does not do:

- `handler()`: the last function of a route. `expressCompat` returns a middleware, which
  Ingenium does not accept as a route handler and which would call a `next` that a
  handler is not given. If the function calls `next()`, the request ends where it would
  in Express: at whatever is registered after the routes, or at the 404.
- `req.get()`, `req.header()`, `res.cookie()`, `res.clearCookie()` and `res.contentType()`,
  for the functions that use them.
- `mount()`: the mount path that Express removes from `req.url` before it calls
  `app.use('/assets', fn)`.
- `fallback()`: middleware registered after the routes. Ingenium runs `app.use()`
  middleware before the route, so this is run when no route answered instead.
- `onError()`: error middleware, which `expressCompat` refuses.

It is ordinary code that you can read and review. Delete it when nothing imports it any
more.

`express` stays in `package.json`, because `express.json()` and `express.static()` are
still in use. `ingenium` and `ingenium-compat` are added. Nothing is installed: run your
package manager afterwards.

**Stage 2 is the report**, which is also what you get from running the command again
later. It has four parts:

1. *Needs a manual change.* Code the command could not convert without changing what
   it does. It is left exactly as it was, which means it fails until you port it. The
   exit code is `3` while this list is not empty.
2. *Converted, but answers differently from Express.* See the
   [list below](#what-ingenium-migrate-does-not-preserve).
3. *Converted without being checked.* Middleware that is not in the
   [support table](express-middleware-support.md#the-table), and handlers
   the command could not read (they come out of a function call, or `req` is passed on
   to other code).
4. *Stage 2.* Every handler and middleware that is still behind the shim, with the
   section of this guide that shows its native form. Port them one at a time: replace
   `expressBridge.handler((req, res) => ...)` by `(ctx) => ...` and nothing else has to
   change. The list gets shorter with every run.

The rest of this guide is the reference for stage 2.

### What `ingenium migrate` leaves for you

Each of these is reported with its file and line and is not rewritten.

| Code | What it found |
| --- | --- |
| `REQ_UNSUPPORTED_MEMBER`, `RES_UNSUPPORTED_MEMBER` | A handler uses something the shim does not have: `res.render`, `res.sendFile`, `res.format`, `res.locals`, `req.accepts`, `req.is`, `req.app`, a property that middleware put on `res`. |
| `RES_TYPE_LOOKUP` | `res.type('png')`. The shim carries no MIME table: it knows `html`, `text`, `txt`, `css`, `json` and `xml`, and `js` as `text/javascript`, which is what Express 5 answers (Express 4 answers `application/javascript`). Write the full type. |
| `RES_COOKIE_SIGNED`, `RES_REDIRECT_BACK` | `res.cookie(..., { signed: true })`, and in Express 4 `res.redirect('back')`. |
| `REQ_REWRITE` | Code that changes `req.method`, `req.url`, `req.query` or `req.headers`. Behind the shim these are copies. |
| `UNSUPPORTED_MIDDLEWARE` | Middleware that the [support table](express-middleware-support.md#the-table) lists as not supported: `method-override`, `hpp` and `express-mongo-sanitize`, which exist to rewrite the request, and `errorhandler`, which is error middleware. |
| `ROUTER_REQ_URL`, `ROUTER_MOUNTED_MIDDLEWARE` | `req.url`, `req.path` or `req.baseUrl` inside a router, and `express.static()` inside a router. Express removes the mount path of the router; Ingenium does not. |
| `NEXT_ROUTE` | `next('route')` and `next('router')`. |
| `ENDLESS_RESPONSE` | A handler that keeps an event stream open with `res.write()`. Use `ingenium.sse()`. |
| `ROUTE_PATH`, `USE_PATH` | A path that is not a plain string with `:name` params: a regular expression, an array, `*`, `:id?`, `:id(\d+)`. Express 4, Express 5 and Ingenium each write these differently. |
| `ROUTE_ALL`, `ROUTE_METHOD` | `app.all()`, `app.del()`. |
| `DUPLICATE_ROUTE` | The same method and path twice. Express answers with the first, Ingenium with the last. |
| `PARAM_NAME_CONFLICT` | `/users/:id` next to `/users/:userId/orders`. Ingenium keeps one param name per position and refuses to start. |
| `MIDDLEWARE_AFTER_ROUTES` | `app.use(fn)` between routes. Express runs it for the routes below it only; Ingenium runs `app.use()` middleware for every route. |
| `ERROR_MIDDLEWARE_POSITION`, `ERROR_MIDDLEWARE_PATH`, `ROUTER_ERROR_MIDDLEWARE`, `ROUTE_ERROR_HANDLER` | Error middleware anywhere but at the end of the app. |
| `APP_SETTING`, `APP_MEMBER` | `app.set()`, `app.enable()`, `app.get('setting')`, `app.locals`, `app.param()`, `app.engine()`. |
| `APP_ESCAPES` | The app is handed to other code: `http.createServer(app)`, `supertest(app)`, `routes(app)`. An Ingenium app is not a `(req, res)` function. |
| `UNKNOWN_RECEIVER`, `CROSS_FILE_REGISTRATION` | Routes registered on an app that arrives as a parameter, a class field, or from another file. |
| `LISTEN_RESULT_USED`, `LISTEN_ARGS`, `LISTEN_CALLBACK` | `const server = app.listen(...)`. Express returns an `http.Server` at once; Ingenium returns a promise of `{ port, host, close }` and calls no callback. See [Graceful shutdown](#graceful-shutdown). |
| `CREATION`, `MOUNT_UNCONVERTED` | `express.Router({ strict: true })` or `{ caseSensitive: true }`, `express()` with arguments, a file that already uses the name `ingenium`, `expressCompat` or `expressBridge`. The router stays an Express router and is not mounted. |
| `USE_SHAPE`, `ROUTE_SHAPE` | A call the command cannot split or read, such as `app.use(a, b)` inside a larger expression. |
| `SYNTAX_ERROR` | A file that does not parse. It is skipped as a whole. |
| `LEFT_UNCONVERTED` | On a later run: Express code that is still registered on an Ingenium app. |

### What `ingenium migrate` does not preserve

A converted app answers the same as before, with the exceptions below. The command
prints each one that applies to your app. Those tied to a line are listed with it; the
others apply to the app as a whole.

| Code | Express | After the migration |
| --- | --- | --- |
| `X_POWERED_BY` | Sends `X-Powered-By: Express`. | No such header. |
| `ETAG` | `res.send()` and `res.json()` add an `ETag` and answer `If-None-Match` with 304. | No `ETag`; such a request gets the full 200. |
| `HEADER_CASE` | Header names as written: `X-Request-Id`. | Lower case: `x-request-id`. |
| `ROUTING_CASE` | `/Users` reaches a route registered as `/users`. | Route paths are case-sensitive. Paths of `app.use()` are not. |
| `ROUTING_SLASHES` | `//users` is a 404. | Empty segments are ignored: `//users` reaches `/users`. |
| `ROUTE_ORDER`, `ROUTE_PRECEDENCE` | The first route registered that matches wins: `/things/latest` after `/things/:id` is never reached. | The most specific path wins: `/things/latest` answers. |
| `ROUTE_NEXT` | A route's last handler that calls `next()` passes the request to later routes. | It goes to what is registered after the routes, or to the 404. |
| `MOUNT_OVERLAP` | Middleware of a router runs for the requests that reach the router. | It runs for every request below the mount path, also those answered by routes registered earlier. |
| `MERGE_PARAMS` | A router sees the params of its mount path only with `mergeParams`. | It always sees them. |
| `DEFAULT_404`, `METHOD_NOT_ALLOWED` | An HTML "Cannot GET /x" page; also for a path that exists with another method. `OPTIONS` gets a 200 with the allowed methods. | JSON `{ error, code }`; 405 with `Allow` for another method. Not if your app has its own 404 handler: that still answers. |
| `DEFAULT_ERROR` | An HTML error page for an error nobody handles. | JSON `{ error, code }`. |
| `ASYNC_ERRORS` | Express 4 leaves the request hanging when an `async` handler rejects. | The error reaches your error middleware. |
| `QUERY_PARSER` | Express 4 parses `?a[b]=1` to `{ a: { b: '1' } }`. | `{ 'a[b]': '1' }`. Repeated keys still give an array. |
| `PARAM_DECODE` | `/users/%zz` is a 400. | The handler gets `%zz`. |
| `BODY_LIMIT` | No limit beyond the body parser's. | Bodies over 2 MiB are refused with a 413 unless you pass `ingenium({ maxRequestBytes })`. |
| `REDIRECT_HEAD` | A `HEAD` request to a route that redirects gets the `Content-Length` of the page a `GET` would get. | No `Content-Length`. |
| `REDIRECT_BODY` | Express 5 sends a whole HTML page with a redirect, to a client that accepts HTML. | The one paragraph that Express 4 sends. Status and `Location` are the same. |
| `CONTENT_TYPE_CHARSET` | With `res.send()` of a string, a charset in the `Content-Type` is replaced by `utf-8`. A type that is not in lower case gets no charset from `res.set()`. `res.writeHead()` sends a type as written. | The charset you wrote is kept; a text type gets `; charset=utf-8` in all three cases. |
| `REQ_IPS` | `req.ips` is empty unless `trust proxy` is set. | It holds the address of the client. |
| `EMPTY_RESPONSE_HEADERS` | A 204 keeps a `Content-Length: 0` that code set (`cors` does, on preflight answers). | No `Content-Length` on a 204. |
| `CLEAR_COOKIE_OPTIONS` | Express 4 applies `maxAge` and `expires` given to `res.clearCookie()`. | Ignored, as in Express 5. |
| `RESPONSE_BUFFERED`, `RESPONSE_FRAMING` | `res.write()` and `res.writeHead()` send each piece as it is written, chunked. So does a compressed response. | The pieces are collected and sent with `Content-Length` when the response ends, or streamed once they pass 1 MiB. |
| `ERROR_HEADERS` | Error middleware finds the status and headers that the failed code had set, and they go out with its answer. | For Ingenium's own 404, 405 and 500, and for an error raised inside `app.use()` middleware, the status, `Content-*`, `ETag`, `Last-Modified`, `Cache-Control`, `Accept-Ranges` and `Location` of the abandoned response are dropped first. An error raised by a route and answered by your error middleware is not affected. |
| `ERROR_BOUNDARY_REPLIES` | `compression` sees every response. | Not Ingenium's own 404, 405 and 500, and not what error middleware writes for an error raised inside `app.use()` middleware: those are not compressed and carry no `Vary: Accept-Encoding`. |
| `MIDDLEWARE_CAVEAT` | | The package works behind the shim with the caveat that its row in the [support table](express-middleware-support.md#the-table) names. The report quotes it. |

### What `ingenium migrate` cannot see

- An app or router is followed by the name it is assigned to, with the scope rules of
  the language, and through relative imports. An app that is passed to a function
  (`routes(app)`), kept on `this`, or built by a factory is reported, not converted.
- A handler is read where it is defined in the same file or in a file it is imported
  from by a relative path. A handler that is the result of a call is wrapped unread and
  listed under "converted without being checked".
- Only files below the folder you name are read. Links are not followed. `node_modules`,
  `dist`, `build`, `out`, `coverage` and folders that start with a dot are skipped, as are
  files without a `.js`, `.cjs`, `.mjs`, `.ts`, `.cts` or `.mts` extension (`bin/www`).
- Two routes that overlap across files are not compared (`ROUTE_ORDER`).
- TypeScript types are not checked. `app.listen(process.env.PORT || 3000)` runs, and
  fails `tsc`, because Ingenium's `listen` takes a number.

---

## Hello world

```ts
// Express
import express from 'express'
const app = express()
app.get('/', (req, res) => {
  res.send('hello')
})
app.listen(3000)
```

```ts
// Ingenium
import { ingenium } from 'ingenium'
const app = ingenium()
app.get('/', (ctx) => 'hello')
await app.listen(3000)
```

---

## Path params

```ts
// Express
app.get('/users/:id', (req, res) => {
  res.json({ id: req.params.id })
})
```

```ts
// Ingenium — params are typed via ExtractParams<'/users/:id'>
app.get('/users/:id', (ctx) => ({ id: ctx.params.id }))
```

Optional params and wildcards work too:

```ts
app.get('/users/:id?', (ctx) => ctx.params.id ?? 'list')
app.get('/files/*path',  (ctx) => ctx.params.path)
```

`/users/:id?` serves both `/users` and `/users/42`. Param values are URL-decoded, as
in Express.

---

## Query strings

```ts
// Express
app.get('/search', (req, res) => {
  res.json({ q: req.query.q })
})
```

```ts
// Ingenium — ctx.query is a URLSearchParams with an extra parse(schema)
app.get('/search', (ctx) => ({ q: ctx.query.get('q') }))
```

There are no nested objects as in `?a[b]=1`. A repeated key gives an array with
`ctx.query.getAll('tag')` or `ctx.query.parse(schema)`.

If you need the raw string, use `ctx.rawQuery`.

---

## Request body parsing

JSON:

```ts
// Express
app.use(express.json())
app.post('/users', (req, res) => {
  res.json(req.body)
})
```

```ts
// Ingenium — parsing is lazy; ingenium.json() is a no-op stub for compat.
app.post('/users', async (ctx) => {
  const body = await ctx.body.json()
  return body
})
```

URL-encoded forms:

```ts
// Express
app.use(express.urlencoded({ extended: true }))
app.post('/form', (req, res) => res.json(req.body))
```

```ts
// Ingenium
app.post('/form', async (ctx) => ctx.body.urlencoded())
```

Validate while parsing (Zod or any `{ parse(input): T }`):

```ts
import { z } from 'zod'
const Schema = z.object({ name: z.string() })

app.post('/users', async (ctx) => {
  const user = await ctx.body.json(Schema, /* maxBytes */ 64 * 1024)
  return user
})
```

A failed parse throws `IngeniumValidationError` with a `fields` map. Without a schema
the result has type `unknown`.

Bodies are limited to 100 kB per call (the second argument raises that) and 2 MiB for
the whole app (`ingenium({ maxRequestBytes })`).

---

## Response helpers

```ts
// Express
res.status(201).json({ ok: true })
res.type('text/plain').send('hi')
res.send('<h1>hi</h1>')          // express auto-detects html
res.redirect(302, '/login')
```

```ts
// Ingenium
ctx.json({ ok: true }, 201)
ctx.text('hi')
ctx.html('<h1>hi</h1>')
ctx.redirect('/login')           // default 302
ctx.status(418).json({ teapot: true })
ctx.set('X-Trace', 't-123')
```

Or just return:

```ts
app.get('/a', (ctx) => ({ ok: true }))           // → 200 application/json
app.get('/b', (ctx) => 'hello')                  // → 200 text/plain
app.get('/c', (ctx) => '<h1>hi</h1>')            // → 200 text/html
app.get('/d', (ctx) => Buffer.from([1, 2, 3]))   // → 200 octet-stream
app.get('/e', (ctx) => undefined)                // → 204 No Content, unless you set another status
```

---

## Middleware (sync and async)

```ts
// Express
app.use((req, res, next) => {
  req.startedAt = Date.now()
  next()
})

app.use(async (req, res, next) => {
  req.user = await loadUser(req.headers.authorization)
  next()
})
```

```ts
// Ingenium — single signature, and next() must be awaited or returned
app.use(async (ctx, next) => {
  ctx.state.startedAt = Date.now()
  await next()
})

app.use(async (ctx, next) => {
  ctx.state.user = await findUser(ctx.headers.authorization)
  await next()
})
```

**Do not port a bare `next()` call.** Without `await` or `return` the request ends
while the handler is still running. See
[Calling `next()`](./api/middleware.md#calling-next).

`app.use('/admin', mw)` covers `/admin` and everything below it, as in Express, but
`ctx.path` stays the full path: there is no stripped `req.url`.

Per-request scratch space lives on `ctx.state` (typed as `Record<string, unknown>`).

---

## Routers

```ts
// Express
import { Router } from 'express'
const users = Router()
users.get('/', (req, res) => res.json([]))
users.get('/:id', (req, res) => res.json({ id: req.params.id }))
app.use('/users', users)
```

```ts
// Ingenium
import { Router } from 'ingenium'
const users = Router()
users.get('/',    (ctx) => [])
users.get('/:id', (ctx) => ({ id: ctx.params.id }))
app.use('/users', users)
```

Routers can mount routers:

```ts
const v1 = Router()
v1.use('/users', users)
app.use('/api/v1', v1)        // → /api/v1/users, /api/v1/users/:id
```

---

## Error handling

Express uses a 4-arg middleware:

```ts
// Express
app.use((err, req, res, next) => {
  res.status(500).json({ error: err.message })
})
```

Ingenium has a dedicated `onError`:

```ts
// Ingenium
import { IngeniumError, IngeniumValidationError } from 'ingenium'

app.onError((err, ctx) => {
  if (err instanceof IngeniumValidationError) {
    return ctx.json({ error: err.message, fields: err.fields }, 422)
  }
  if (err instanceof IngeniumError) throw err  // re-throw to default boundary
  ctx.json({ error: 'internal' }, 500)
})
```

Re-throwing falls back to the default JSON error boundary
(`{ error, code, fields? }`). You can also return a value, which is sent with the
status of the error.

---

## 404 handling

Unmatched routes throw `IngeniumNotFoundError`, which the default boundary
serializes as a 404. To customize:

```ts
import { IngeniumNotFoundError } from 'ingenium'

app.onError((err, ctx) => {
  if (err instanceof IngeniumNotFoundError) {
    return ctx.html('<h1>nope</h1>', 404)
  }
  throw err
})
```

---

## Static files

```ts
// Express
app.use(express.static('./public'))
```

```ts
// Ingenium
app.use(ingenium.static('./public'))
```

`ingenium.static(root, opts?)` ships with `HEAD`, conditional GET,
range requests, MIME detection from extension, and a configurable directory
index (default `index.html`). Options include `prefix`, `index`, `maxAge` (milliseconds,
matching Express's convention), `extensions`, and `dotfiles` (`'allow' |
'deny' | 'ignore'`, default `'ignore'`).

```ts
app.use('/assets', ingenium.static('./public', {
  prefix: '/assets',
  maxAge: 60_000,
  extensions: ['html'],
  dotfiles: 'deny',
}))
```

`prefix` is needed when you mount under a path. Express removes the mount path before
the lookup; Ingenium does not.

---

## Express-style middleware via the compat shim

Most Express middleware runs unchanged through the compat shim. It hands the
middleware a `req` and `res` that are real Node streams on top of the
`IngeniumContext`.

```ts
import { ingenium } from 'ingenium'
import { expressCompat } from 'ingenium-compat'
import cors from 'cors'
import helmet from 'helmet'

const app = ingenium()
app.use(expressCompat(cors({ origin: 'https://example.com' })))
app.use(expressCompat(helmet()))
```

The [support table](./express-middleware-support.md) lists 26 packages, each
compared with real Express by a test: 16 work (among them `cors`, `helmet`,
`body-parser`, `cookie-parser`, `multer`, `express-rate-limit` and `passport` with
`passport-local` and `passport-jwt`), 9 work with a stated caveat (among them
`express-session`, `compression`, `morgan` and `serve-static`). What a middleware
puts on `req`, such as `req.user`, is on `ctx.state` as well. How the shim works is
in [COMPATIBILITY.md](../packages/ingenium-compat/COMPATIBILITY.md).

Middleware that depends on Express itself (`req.app`, `res.render`, `next('route')`)
does not work.

Once you have migrated, consider the native versions:

| Express | Ingenium |
| --- | --- |
| `cors` | `ingenium.cors()` |
| `express.static`, `serve-static` | `ingenium.static()` |
| `express-rate-limit` | `ingenium.rateLimit()` |
| `express-session` | `sessionMiddleware()` |
| `cookie-parser` | `ctx.cookies` |
| `body-parser`, `multer` | `ctx.body` |
| `csurf` | `ingenium.csrf()`, see below |
| `passport` with JWT or API keys | [`ingenium-auth`](../packages/ingenium-auth) |

---

## Things that look the same but aren't

- **Handler return values are wire output.** Returning a string from a
  handler in Express does nothing; in Ingenium it sends a 200 response.
  If you don't want this, call `ctx.json(...)` / `ctx.text(...)` and let
  the function return `undefined`.
- **Async middleware is the only kind.** There is no callback `next(err)`
  pattern — throw, or `await next()` and inspect after. Sync middleware
  still works (you don't have to mark it `async`), but `next()` always
  returns a `Promise<void>`.
- **`ingenium.json()` and `ingenium.urlencoded()` are no-op stubs.** Body parsing is
  lazy via `ctx.body.json()` / `ctx.body.urlencoded()`. The functions
  exist so `app.use(express.json())` lines port mechanically; they don't
  install a parser, configure limits, or mutate `ctx.body`. Pass
  `maxBytes` to the body method instead.
- **No `next('route')` semantics.** Ingenium doesn't have Express's
  router-skip control flow. Use early `return` from a handler, branch
  inside one route, or split into separate routers.
- **Lazy composition, not frozen-after-listen.** You can `app.get(...)`
  after `app.listen(...)` and the next request will see it (a dirty flag
  triggers recomposition). Useful for tests; avoid in hot paths.

---

## CSRF protection (`csurf` → `ingenium.csrf`)

Express's `csurf` package was deprecated by its maintainer in 2022 and never
had a clean replacement in the Express ecosystem. Ingenium ships
`ingenium.csrf(opts)` natively.

```ts
// Express + the (deprecated) csurf package
import csurf from 'csurf'
app.use(csurf({ cookie: true }))

app.get('/form', (req, res) => res.send(`<form>
  <input type="hidden" name="_csrf" value="${req.csrfToken()}">
</form>`))
```

```ts
// Ingenium
import { ingenium } from 'ingenium'

app.use(ingenium.csrf({
  secret: process.env.CSRF_SECRET!,    // required for cookie storage
  cookie: { secure: process.env.NODE_ENV === 'production' },   // default true
}))

app.get('/form', (ctx) => `<form method="post">
  <input type="hidden" name="_csrf" value="${ctx.state.csrfToken}">
</form>`)
```

Unlike `csurf`, the default reader does not look at the body. It checks the
`X-CSRF-Token` and `X-XSRF-Token` headers and `?_csrf=`. For plain HTML forms, add a
[`value` reader](api/csrf.md#reading-the-current-token).

Two storage modes — `'cookie'` (default; double-submit with HMAC, no
session needed) and `'session'` (synchronizer pattern; pair with
`sessionMiddleware`). Failures throw `IngeniumCsrfError` (HTTP 403). See
[docs/api/csrf.md](api/csrf.md) for the full surface.

---

## Plugins

Express has no formal plugin system — middleware is the only extension
point, and shared state has to be smuggled through `app.locals` or by
mutating `req`. Ingenium ships an explicit one.

A plugin is just a function that receives the app and (optionally)
options: `app.register(plugin, opts?)`. Plugins can register lifecycle
hooks (`onRoute`, `onCompose`, `onRequest`, `onResponse`, `onError`) and
add typed properties to every `ctx` via `app.decorate(name, factory)`
(lazy, computed on first read) or `app.decorateRequest(name, factory)`
(eager, computed at request start). Without plugins none of this
runs.

See [`docs/plugins.md`](./plugins.md) for the full surface, lifecycle
ordering, the `decorate` vs `decorateRequest` cost trade-off, and the
module-augmentation pattern that makes decorated properties show up in
TypeScript intellisense.

---

## Graceful shutdown

Express convention is to wire nothing: when the orchestrator
(Kubernetes, systemd, PM2, ECS, Fly, …) sends `SIGTERM`, the Node
process dies on the spot. In-flight requests are killed mid-write,
keep-alive sockets are dropped without `Connection: close`, and DB pools
never get a chance to flush. Most production Express apps quietly leak
five-nines availability this way.

Ingenium ships a tiny helper you call once after `listen()`:

```ts
import { ingenium, gracefulShutdown } from 'ingenium'

const app = ingenium()
// ... routes ...
const server = await app.listen(3000)

gracefulShutdown(server, {
  onShutdown: async () => {
    await db.end()      // close pools, flush logs
  },
})
```

On `SIGTERM` / `SIGINT` the helper:

1. Stops accepting new connections, stops cron timers, and waits for requests and
   queue jobs in progress.
2. Destroys connections that are still open after `gracefulTimeoutMs` (default
   **10_000 ms**).
3. Awaits your `onShutdown` hook. No request needs the database any more.
4. Exits with code 0, or 1 if a step failed.

If a second `SIGTERM` arrives during these steps (impatient operator,
double Ctrl+C), the helper bails immediately with `process.exit(1)`.

Options:

| Option              | Default                    | Notes                                                     |
| ------------------- | -------------------------- | --------------------------------------------------------- |
| `gracefulTimeoutMs` | `10_000`                   | Hard cap before sockets are destroyed.                    |
| `signals`           | `['SIGTERM', 'SIGINT']`    | Any `NodeJS.Signals[]`.                                   |
| `onShutdown`        | `undefined`                | Awaited cleanup hook. Throwing exits with code 1.         |
| `logger`            | `console.log`              | Lifecycle messages.                                       |

The helper returns an unsubscribe function (`() => void`) that removes
the signal listeners — useful in tests and in apps that hot-reload.

Need to drain the server programmatically (without a signal)? Call
`server.close({ gracefulTimeoutMs: 5_000 })` directly — same draining
semantics, no signal handlers attached.
