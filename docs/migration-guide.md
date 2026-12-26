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

**The command is experimental, and it refuses more than it converts.** It rewrites only
what it can show stays as strict as it was. An app built in a factory function or
registered on from several files, middleware registered between routes, and wildcard or
pattern routes are left exactly as they were: the command lists them and exits with `3`.
Most existing apps have at least one of these, so read the first run as a list of what
to move by hand, with the mechanical part done where that was safe.

It needs the `typescript` package to parse the project (plain JavaScript too) and takes
the one the project has installed. See [`docs/api/cli.md`](api/cli.md#ingenium-migrate-dir)
for the flags, the exit codes, and what the command reads, writes and executes.

### The rule the command keeps

**The migrated app may be stricter than the original. It is never more permissive
unless the report says so under "Needs a manual change" and the command exits with `3`.**

Express runs middleware and routes in the order they were registered. Ingenium runs
`app.use()` middleware first and then picks a route by its path. A rewrite that does not
account for that turns `app.use(requireAuth)` into something that runs too late, or not
at all. So the command converts a piece of code only when it can show that every
middleware still runs before everything it ran before in Express, and that the request
reaches it in the same form. Where it cannot show that, the code is left exactly as it
was, it is listed with its file and line, and the exit code is `3`.

Three consequences are worth knowing before you start:

- **Code that is left alone does not run on Ingenium.** An Express function registered
  on an Ingenium app fails with an error on the first request (a 500). It never lets a
  request through. The exit code `3` means: this app is not ready to deploy.
- **An app the command cannot follow stays Express as a whole.** That is the case when
  the app is given another name, returned from a function (`createApp()`), handed to
  code of your project (`routes(app)`), has routes added inside a function, a callback
  or another file, is given something in `app.use()` that the command cannot read, such
  as the result of a call (`app.use(makeRouter())`), or has a route under a wildcard or
  a pattern (`app.get('*', ...)`). Nothing is half converted; the report names the line
  and every reason it found. The same goes for a router, and for the app
  that mounts a router which stays Express.
- **"Stricter" is visible too.** A request that Express answered can get an error from
  the migrated app. Every such case the command knows of is in the report and in the
  [list below](#what-ingenium-migrate-does-not-preserve).

### Stage 1: the rewrite

The app and its routers are created by Ingenium, and every Express handler and
middleware keeps running behind the compat shim described
[below](#express-style-middleware-via-the-compat-shim):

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
| `app.use(fn)` with nothing but other such functions and error middleware after it (a 404 handler, a static folder at the end) | `expressBridge.fallback(app, fn)` |
| `app.use((err, req, res, next) => ...)` | `expressBridge.onError(app, (err, req, res, next) => ...)` |
| `app.listen(port, () => ...)` | `app.listen(port).then(() => ...)` |
| `app.disable('x-powered-by')`, `app.disable('etag')` | removed: Ingenium sends neither header |

A function is wrapped only when the command has read it: it is written in the call, or
defined in the project under the name that is used. Middleware from a package is wrapped
only when the package is in the
[support table](express-middleware-support.md#the-table). Anything else in a route
stays as it is and is listed. Anything else in `app.use()` could be a router, so there
it keeps the app Express.

`expressCompat` comes from `ingenium-compat` and wraps one middleware. `expressBridge`
is a file the command adds to your project, `express-bridge.cjs`, `.mjs` or `.ts`, next
to the files that use it. It holds what an Express app relies on and `expressCompat`
does not do:

- `handler()`: the last function of a route. `expressCompat` returns a middleware, which
  Ingenium does not accept as a route handler and which would call a `next` that a
  handler is not given. If the function calls `next()`, the request ends where it would
  in Express: at whatever is registered after the routes, or at the 404.
- Two refusals that Express makes before a route runs and Ingenium's router does not.
  A path with an empty segment (`//admin/users`) gets the 404, and a `:param` that
  cannot be decoded (`/users/%zz`) gets a 400. Both are checked by `handler()`.
- `req.get()`, `req.header()`, `res.cookie()`, `res.clearCookie()` and `res.contentType()`,
  for the functions that use them.
- `mount()`: the mount path that Express removes from `req.url` before it calls
  `app.use('/assets', fn)`.
- `fallback()`: middleware registered after everything else. Ingenium runs `app.use()`
  middleware before the route, so this is run when no route answered instead.
- `onError()`: error middleware, which `expressCompat` refuses.

It is ordinary code that you can read and review. Its first line carries a digest of
the rest. If you edit the file, later runs leave it alone, say so (`BRIDGE_EDITED`) and
exit with `3`, because the file may then lack what a newer version of the command relies
on. Delete it when nothing imports it any more.

`express` stays in `package.json`, because `express.json()` and `express.static()` are
still in use. `ingenium` and `ingenium-compat` are added. Nothing is installed: run your
package manager afterwards.

### Stage 2: the report

The report is also what you get from running the command again later. It has four
parts:

1. *Needs a manual change.* Code the command could not convert without changing what
   it does, or could not read. It is left exactly as it was, which means it fails until
   you port it. The exit code is `3` while this list is not empty.
2. *Converted, but answers differently from Express.* See the
   [list below](#what-ingenium-migrate-does-not-preserve). Nothing in this part lets a
   request through that Express stopped.
3. *Converted without being checked.* A handler that ends the request itself and hands
   `res` to code the command did not read, or calls a method of `res` by a computed
   name. If that turns out to be something the shim lacks, the request fails with an
   error.
4. *Stage 2.* Every handler and middleware that is still behind the shim, with the
   section of this guide that shows its native form. Port them one at a time: replace
   `expressBridge.handler((req, res) => ...)` by `(ctx) => ...` and nothing else has to
   change. The list gets shorter with every run.

Porting a handler to `ctx` takes it out of the bridge, and with that out of the two
refusals above: Ingenium's own router sends `//admin/users` to the route for
`/admin/users`, and hands a native handler `%zz` as the text of the param. If a proxy
or firewall rule in front of the app matches on the path, make sure it treats
`//admin` like `/admin` before you port.

The rest of this guide is the reference for stage 2.

### What `ingenium migrate` leaves for you

Each of these is reported with its file and line, is not rewritten, and sets the exit
code to `3`.

**Order: the command cannot show that a guard still runs first.**

| Code | What it found |
| --- | --- |
| `MIDDLEWARE_AFTER_ROUTES` | `app.use(fn)` or `router.use(fn)` with routes, routers or a static folder on both sides of it. Express runs it for what comes after it only. Ingenium has two places, before every route and after all of them, and neither keeps both halves. |
| `ROUTE_PRECEDENCE` | A route that Ingenium would answer where Express answers with an earlier one: `/admin/:page` followed by `/admin/secrets`, in one file or across files and routers. The first is often a guard. The later route is left alone. |
| `DUPLICATE_ROUTE` | The same method and path twice. Express answers with the first, Ingenium with the last. |
| `ROUTE_ALL`, `ROUTE_METHOD` | `app.all(path, ...)` and `app.route(path).all(...)` with a plain path, and `app.del()`. (`app.all('*', guard)` keeps the app Express, see `CREATION`.) |
| `HANDLER_LIST` | In a route: `app.get(path, ...guards, handler)`, or a list of handlers behind a name. How many functions there are is known only when the code runs, so they cannot be wrapped one by one. |
| `UNVERIFIED_HANDLER` | In a route: a function the command cannot read. It is the result of a call (`requireRole('admin')`), a value that is reassigned, a parameter, or something imported from outside the folder. |
| `UNVERIFIED_MIDDLEWARE` | In a route: middleware from a package that is not in the [support table](express-middleware-support.md#the-table). If you have checked it, wrap it yourself with `expressCompat()`. |
| `CREATION`, `MOUNT_UNCONVERTED` | An app or router that stays Express as a whole. The line is the one that creates it, and the message gives the reason and where it is. The reasons: it is given another name, put into an object or an array, returned from a function or handed to code of the project; something is registered on it from another file, or inside a function, a loop or a callback; `use()` is given something the command cannot read (one of the three entries above, which in `use()` may be a router); a route path that is not a plain string with `:name` params (a regular expression, an array, `*`, `:id?`, `:id(\d+)`), or a `use()` path that is not a plain string without params (Express 4, Express 5 and Ingenium each read these differently, and on Ingenium a guard written as `app.get('/admin/*', requireAuth)` would silently never run); it mounts a router that stays Express, or is mounted on something that does; it mounts a router with middleware of its own after routes under the same path (in Express that middleware runs for what the earlier routes did not answer, in Ingenium it would run for them too); it is an app mounted on another app; a file that imports it could not be read; `express.Router({ strict: true })` or `{ caseSensitive: true }`; `express()` with arguments; a router that is never mounted where the command can see it; a file that already uses the name `ingenium`, `expressCompat` or `expressBridge`. |
| `UNKNOWN_RECEIVER` | Routes registered on an app that arrives as a parameter or a class field. |
| `APP_ESCAPES` | The app is handed to a server: `http.createServer(app)`, `supertest(app)`. An Ingenium app is not a `(req, res)` function. Use `app.listen()`, or `app.inject()` in tests. |
| `ERROR_MIDDLEWARE_POSITION`, `ERROR_MIDDLEWARE_PATH`, `ROUTER_ERROR_MIDDLEWARE`, `ROUTE_ERROR_HANDLER` | Error middleware anywhere but at the end of the app. |
| `USE_SHAPE`, `ROUTE_SHAPE` | A call the command cannot split or read, such as `app.use(a, b)` inside a larger expression. |

**The request: the code would see, or change, something else than in Express.**

| Code | What it found |
| --- | --- |
| `PATH_DECISION` | Code that decides something from `req.path`, `req.url`, `req.originalUrl` or `req.baseUrl`: a comparison, `startsWith()`, `includes()`, a regular expression, a `switch`, or handing the path to a function the command cannot read. This also goes for a function among the options of a middleware (`rateLimit({ skip: (req) => ... })`). Such a check sees the path as the client sent it, while the router does not, so `if (req.path.startsWith('/admin')) requireAuth(...)` can be walked around. Mount the middleware on the prefix instead, `app.use('/admin', guard)`, which is matched the way routes are. |
| `ADDRESS_DECISION` | Code that decides something from `req.ip`, `req.ips` or the address of the socket. Express, listening on every interface, reports an IPv4 client as `::ffff:203.0.113.7`. Ingenium listens on `127.0.0.1` unless `listen()` is given a host and reports `203.0.113.7` there. A list written for one form does not match the other. |
| `HOSTNAME_DECISION` | Code that decides something from `req.hostname` in another way than comparing it with one plain name. Express and the shim give the same name for a well-formed `Host` header, `[::1]` with the brackets included. A malformed one (an IPv6 address without brackets, a name with two colons) is cut at a different colon, so a name on a list can match under one and not the other. `req.hostname === 'example.com'` is converted. |
| `REQ_REWRITE` | Middleware that changes `req.method`, `req.url`, `req.originalUrl`, `req.path`, `req.baseUrl`, `req.query`, `req.params` or `req.headers`. Behind the shim every function gets its own copy of these, so what runs next sees what the client sent: a sanitizer is lost. Changes to `req.body` and properties you add (`req.user`) do carry over and are converted. |
| `RES_REWRITE` | Middleware that replaces a part of `res`, such as `res.json = ...` to filter what is sent. Every function gets its own `res`, so the replacement is lost. |
| `REQ_ESCAPES`, `RES_ESCAPES`, `DYNAMIC_MEMBER` | `req` is handed to code the command cannot read, collected with `...rest`, or read with a computed name, so the command cannot tell whether any of the above happens. The same for `res` in middleware that passes the request on. |
| `REQ_UNSUPPORTED_MEMBER`, `RES_UNSUPPORTED_MEMBER` | A handler uses something the shim does not have: `res.render`, `res.sendFile`, `res.format`, `res.locals`, `req.accepts`, `req.is`, `req.app`, `req.xhr`, a property that middleware put on `res`. |
| `UNSUPPORTED_MIDDLEWARE` | Middleware that the [support table](express-middleware-support.md#the-table) lists as not supported: `method-override`, `hpp` and `express-mongo-sanitize`, which exist to rewrite the request, and `errorhandler`, which is error middleware. |
| `ROUTER_REQ_URL`, `ROUTER_MOUNTED_MIDDLEWARE` | `req.url`, `req.path` or `req.baseUrl` inside a router, and `express.static()` inside a router. Express removes the mount path of the router; Ingenium does not. |
| `NEXT_ROUTE` | `next('route')` and `next('router')`. |

**Everything else.**

| Code | What it found |
| --- | --- |
| `RES_TYPE_LOOKUP` | `res.type('png')`. The shim carries no MIME table: it knows `html`, `text`, `txt`, `css`, `json` and `xml`, and `js` as `text/javascript`, which is what Express 5 answers (Express 4 answers `application/javascript`). Write the full type. |
| `RES_COOKIE_SIGNED`, `RES_REDIRECT_BACK` | `res.cookie(..., { signed: true })`, and in Express 4 `res.redirect('back')`. |
| `ENDLESS_RESPONSE` | A handler that keeps an event stream open with `res.write()`. Use `ingenium.sse()`. |
| `PARAM_NAME_CONFLICT` | `/users/:id` next to `/users/:userId/orders`. Ingenium keeps one param name per position and refuses to start. |
| `APP_SETTING`, `APP_MEMBER` | `app.set()`, `app.enable()`, `app.get('setting')`, `app.locals`, `app.param()`, `router.param()`, `app.engine()`. |
| `LISTEN_RESULT_USED`, `LISTEN_ARGS`, `LISTEN_CALLBACK` | `const server = app.listen(...)`. Express returns an `http.Server` at once; Ingenium returns a promise of `{ port, host, close }` and calls no callback. See [Graceful shutdown](#graceful-shutdown). |
| `SYNTAX_ERROR`, `NOT_ANALYSED` | A file that does not parse, or that the command could not analyse (an expression nested thousands deep, for example). It is skipped as a whole, the run goes on, and every app or router that the file imports stays Express. |
| `BRIDGE_EDITED` | `express-bridge.*` is not what the command wrote. It is not overwritten. Move your changes aside, delete the file and run again. |
| `LEFT_UNCONVERTED` | On a later run: Express code that is still registered on an Ingenium app. |

### What `ingenium migrate` does not preserve

A converted app answers the same as before, with the exceptions below. None of them
lets a request through that Express stopped. The command prints each one that applies
to your app. Those tied to a line are listed with it; the others apply to the app as a
whole.

| Code | Express | After the migration |
| --- | --- | --- |
| `LISTEN_HOST` | `app.listen(port)` listens on every interface. | Ingenium listens on `127.0.0.1` only, so other machines, and the port mapping of a container, no longer reach the app. Pass the host to keep serving them: `app.listen(port, '0.0.0.0')`. |
| `X_POWERED_BY` | Sends `X-Powered-By: Express`. | No such header. |
| `ETAG` | `res.send()` and `res.json()` add an `ETag` and answer `If-None-Match` with 304. | No `ETag`; such a request gets the full 200. |
| `HEADER_CASE` | Header names as written: `X-Request-Id`. | Lower case: `x-request-id`. |
| `ROUTING_CASE` | `/Users` reaches a route registered as `/users`. | Route paths are case-sensitive: `/Users` gets the 404. Paths of `app.use()` still ignore case, so a guard mounted on `/admin` also runs for `/ADMIN`. |
| `ROUTING_SLASHES` | `//users` is a 404, with one exception: a doubled slash exactly where a router is mounted (`/api//users`) is answered. | Every path with an empty segment gets the 404 from a converted route, the exception included. |
| `ROUTE_NEXT` | A route's last handler that calls `next()` passes the request to later routes. | It goes to what is registered after the routes, or to the 404. |
| `MERGE_PARAMS` | A router sees the params of its mount path only with `mergeParams`. | It always sees them. |
| `DEFAULT_404`, `METHOD_NOT_ALLOWED` | An HTML "Cannot GET /x" page; also for a path that exists with another method. `OPTIONS` gets a 200 with the allowed methods. | JSON `{ error, code }`; 405 with `Allow` for another method, `OPTIONS` included. Not if your app has its own 404 handler: that still answers. |
| `DEFAULT_ERROR` | An HTML error page for an error nobody handles. | JSON `{ error, code }`. |
| `ASYNC_ERRORS` | Express 4 leaves the request hanging when an `async` handler rejects. | The error reaches your error middleware. |
| `QUERY_PARSER` | Express 4 parses `?a[b]=1` to `{ a: { b: '1' } }`. | `{ 'a[b]': '1' }`. Repeated keys still give an array. |
| `BODY_LIMIT` | No limit beyond the body parser's. | Bodies over 2 MiB are refused with a 413 unless you pass `ingenium({ maxRequestBytes })`. |
| `REDIRECT_HEAD` | A `HEAD` request to a route that redirects gets the `Content-Length` of the page a `GET` would get. | No `Content-Length`. |
| `REDIRECT_BODY` | Express 5 sends a whole HTML page with a redirect, to a client that accepts HTML. | The one paragraph that Express 4 sends. Status and `Location` are the same. |
| `CONTENT_TYPE_CHARSET` | With `res.send()` of a string, a charset in the `Content-Type` is replaced by `utf-8`. A type that is not in lower case gets no charset from `res.set()`. `res.writeHead()` sends a type as written. | The charset you wrote is kept; a text type gets `; charset=utf-8` in all three cases. |
| `REQ_ADDRESS_FORM`, `REQ_IPS` | `req.ip` is `::ffff:203.0.113.7` for an IPv4 client, because Express listens on every interface. `req.ips` is empty unless `trust proxy` is set. | `req.ip` is `203.0.113.7` while Ingenium listens on an IPv4 address, which is its default. `req.ips` holds the address of the client. This is for code that prints or stores the address; code that decides by it is not converted (`ADDRESS_DECISION`). |
| `REQ_HOSTNAME_FORM` | A malformed `Host` header (an IPv6 address without brackets, a name with two colons) is cut at its first colon. | It is cut at its last colon. A well-formed header gives the same name. |
| `EMPTY_RESPONSE_HEADERS` | A 204 keeps a `Content-Length: 0` that code set (`cors` does, on preflight answers). | No `Content-Length` on a 204. |
| `CLEAR_COOKIE_OPTIONS` | Express 4 applies `maxAge` and `expires` given to `res.clearCookie()`. | Ignored, as in Express 5. |
| `RESPONSE_BUFFERED`, `RESPONSE_FRAMING` | `res.write()` and `res.writeHead()` send each piece as it is written, chunked. So does a compressed response. | The pieces are collected and sent with `Content-Length` when the response ends, or streamed once they pass 1 MiB. |
| `ERROR_HEADERS` | Error middleware finds the status and headers that the failed code had set, and they go out with its answer. | For Ingenium's own 404, 405 and 500, and for an error raised inside `app.use()` middleware, the status, `Content-*`, `ETag`, `Last-Modified`, `Cache-Control`, `Accept-Ranges` and `Location` of the abandoned response are dropped first. An error raised by a route and answered by your error middleware is not affected. |
| `ERROR_BOUNDARY_REPLIES` | `compression` sees every response. | Not Ingenium's own 404, 405 and 500, and not what error middleware writes for an error raised inside `app.use()` middleware: those are not compressed and carry no `Vary: Accept-Encoding`. |
| `MIDDLEWARE_CAVEAT` | | The package works behind the shim with the caveat that its row in the [support table](express-middleware-support.md#the-table) names. The report quotes it. |

### What `ingenium migrate` cannot see

The command reads source text. It does not run the app and it does not use type
information. What follows from that:

- An app or router is followed by the name it is assigned to, with the scope rules of
  the language, and through relative imports. Anything else makes the app stay Express
  (see `CREATION` above). In practice many real apps are built in a factory function or
  spread over files that each get the app passed in. For those the command converts
  nothing and says why; the move is then a manual one, with this guide.
- A handler is read where it is defined in the same file or in a file it is imported
  from by a relative path. A function is found by its name: one that is replaced at run
  time through a property (`handlers.show = other`) is read as it was declared.
- Options of a middleware are read when they are written in the call or in a `const`
  of the same file. Options that arrive through a variable the command cannot read
  (`rateLimit(config.limits)`) are not, and a function in them that decides by
  `req.path` is not found.
- The packages in the support table were compared with Express for what they do, not
  for every option. One that is configured to act on some paths only does so on the
  path as the client sent it.
- What is in front of the app: a proxy, a firewall or a gateway with rules on the path
  or on the address of the client. The command keeps converted routes as strict as
  Express about the path (`ROUTING_SLASHES`); it cannot check the rules themselves.
- Only files below the folder you name are read. Links are not followed. `node_modules`,
  `dist`, `build`, `out`, `coverage` and folders that start with a dot are skipped, as are
  files without a `.js`, `.cjs`, `.mjs`, `.ts`, `.cts` or `.mts` extension (`bin/www`).
  Express code in such a file is not converted and not reported.
- TypeScript types are not checked. `app.listen(process.env.PORT || 3000)` runs, and
  fails `tsc`, because Ingenium's `listen` takes a number.

Run your own tests against the migrated app before you deploy it, the tests of
authentication and authorization first.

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
- **`app.listen(port)` listens on `127.0.0.1`, not on every interface.** Express
  listens on every interface, so an app moved into a container, or reached from
  another machine, stops answering until you pass the host:
  `app.listen(port, '0.0.0.0')`. An address check changes with it: Express on
  every interface reports an IPv4 client as `::ffff:203.0.113.7`, Ingenium on an
  IPv4 host as `203.0.113.7`.
- **A route path is one string.** `app.get(/^\/admin/, ...)` and
  `app.get(['/a', '/b'], ...)` throw a `TypeError` at registration. Register each
  path on its own and use `:name` and `*name` segments.
- **The most specific route answers, not the first one registered.**
  `app.get('*', requireAuth)` in front of other routes guards nothing here: a
  request for `/admin/users` goes to the `/admin/users` route and never reaches
  the wildcard. Put a guard in `app.use()` or on a prefix.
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
