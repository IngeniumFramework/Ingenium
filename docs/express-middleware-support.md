# Express middleware support

Which Express middleware works behind [`expressCompat()`](./api/compat.md), at
which version, and where it behaves differently from Express.

Nothing in this table is a claim made by reading the middleware's source. Every
row is backed by a test that mounts the same middleware stack and the same
routes on a real Express app and on an Ingenium app through the shim, starts
both on real sockets, sends both the same requests and compares status, headers
and body. Where the shim differs from Express on purpose, a test whose name
starts with `caveat:` or `not supported:` pins the difference, so the table
cannot drift from the code without a test failing.

- **Reference:** `express` 4.22.3. Express 5 was not compared.
- **Tests:** [`packages/ingenium-compat/test/differential/`](../packages/ingenium-compat/test/differential).
  The harness is [`pair.ts`](../packages/ingenium-compat/test/differential/pair.ts).
- **Versions** are the ones in `package-lock.json`.
  [`support-table.test.ts`](../packages/ingenium-compat/test/support-table.test.ts)
  fails when a version in this table is not the installed one, or when a test
  named here no longer exists.

## Security: a guard that reads the path

**Mount a wrapped guard on a prefix. Do not let it decide by reading
`req.path`, `req.url` or `req.originalUrl`.**

Ingenium's router serves `//admin/secret` (and other spellings with empty
segments) as the route `/admin/secret`. A wrapped middleware sees the path as
the client sent it: the shim does not normalise it. So this guard, which is
safe under Express, is not safe here:

```ts
// Refuses /admin/secret. Lets //admin/secret through to the same handler.
app.use(expressCompat((req, res, next) => {
  if (req.path.startsWith('/admin') && !req.user) return res.sendStatus(401)
  next()
}))
```

Under Express the request for `//admin/secret` passes the guard too, and then
finds no route (404). Under Ingenium it finds the route.

Let the framework do the matching instead. It compares a prefix with the
request in every spelling: empty segments, percent-escapes, dot segments and
letter case.

```ts
app.use('/admin', expressCompat((req, res, next) => {
  if (!req.user) return res.sendStatus(401)
  next()
}))
```

The same applies to a list of protected or of public paths that a middleware
compares with `req.path`. Both halves are pinned by
[`security-path-guard.test.ts`](../packages/ingenium-compat/test/security-path-guard.test.ts):
three path-reading guards are bypassed, and the prefix-mounted guard holds for
the same requests.

## Status

- **Works**: no difference from Express was found.
- **Works, with a caveat**: what the middleware is for works. The caveat says
  what does not match.
- **Not supported**: do not use it through the shim. The row says what happens
  if you do, and what to use instead.

Read [What applies to every middleware](#what-applies-to-every-middleware) as
well: those limits are not repeated in each row.

## The table

| Package | Version | Status | What to know | Tests |
|---|---|---|---|---|
| `cors` | 2.8.6 | Works | Simple requests, preflight, a refused origin, `credentials`, `exposedHeaders`, `maxAge`, `preflightContinue`. Native alternative: `ingenium.cors()`. | [`headers.test.ts`](../packages/ingenium-compat/test/differential/headers.test.ts): `cors` |
| `helmet` | 8.3.1 | Works | Every default header, custom CSP directives, disabled parts. helmet 9 needs Node 22 and was not tested. | [`headers.test.ts`](../packages/ingenium-compat/test/differential/headers.test.ts): `helmet` |
| `body-parser` | 2.4.0 | Works | JSON, urlencoded (nested), text, raw, gzip-encoded bodies, charsets, and the 400, 413 and 415 answers. `req.body` is `ctx.state.body`. `maxRequestBytes` of the app still applies. Native alternative: `ctx.body.json()` and friends. | [`body.test.ts`](../packages/ingenium-compat/test/differential/body.test.ts): `body-parser` |
| `express` (`express.json`, `express.urlencoded`, `express.text`, `express.raw`) | 4.22.3 | Works | The parsers Express 4 ships, which are `body-parser` 1.20.9. Same cases as the row above. | [`body.test.ts`](../packages/ingenium-compat/test/differential/body.test.ts): `express.json, express.urlencoded, express.text, express.raw (built in)` |
| `express` (`express.static`) | 4.22.3 | Works, with a caveat | `serve-static` 1.16.3. Same caveats as the `serve-static` row. | [`files-proxy.test.ts`](../packages/ingenium-compat/test/differential/files-proxy.test.ts): `express.static (built in)` |
| `cookie-parser` | 1.4.7 | Works | `req.cookies`, JSON cookies, signed cookies, a forged signature. They are `ctx.state.cookies` and `ctx.state.signedCookies`. Native alternative: `ctx.cookies`. | [`sessions.test.ts`](../packages/ingenium-compat/test/differential/sessions.test.ts): `cookie-parser` |
| `express-session` | 1.19.0 | Works, with a caveat | Cookie only when Express sets one, `saveUninitialized`, `rolling`, `maxAge`, a custom name, `secure` behind a trusted proxy, `session.regenerate()`, and a session changed by a route that then throws. **Caveat:** after `session.destroy()` Express deletes `req.session`; `ctx.state.session` keeps the destroyed object until the request is over (it is not stored again). Native alternative: `sessionMiddleware`. | [`sessions.test.ts`](../packages/ingenium-compat/test/differential/sessions.test.ts): `express-session`, `session.regenerate() and session.destroy() in a route` |
| `cookie-session` | 2.1.1 | Works, with a caveat | The cookie and its signature match Express byte for byte, and `ctx.state.session = null` clears it. **Caveat:** its `cookies` dependency writes `Set-Cookie` through `http.OutgoingMessage.prototype.setHeader`, around `res`. The shim supports that by leaning on Node internals, checks at startup that it still works, and warns (`IngeniumCompatWarning`) on a Node version where it does not. | [`sessions.test.ts`](../packages/ingenium-compat/test/differential/sessions.test.ts): `cookie-session` |
| `compression` | 1.8.2 | Works, with a caveat | gzip, brotli and deflate by `Accept-Encoding`, the `threshold`, non-compressible types, `no-transform`, HEAD, empty bodies. **Caveat:** an error reply or a "not found" reply is not compressed and has no `Vary: Accept-Encoding`. See [Replies written by the error boundary](#replies-written-by-the-error-boundary). | [`response.test.ts`](../packages/ingenium-compat/test/differential/response.test.ts): `compression`, `caveat: error and "not found" replies are written after the middleware has returned, uncompressed` |
| `morgan` | 1.12.1 | Works, with a caveat | Same log lines as under Express, `:res[content-length]` included, also around `compression`. **Caveats:** (1) a request that fails, or that no route answers, is logged with `-` for the status and for every `:res[...]` token. (2) Mounted after `compression` instead of before it, `:res[content-length]` is the length before compression, where Express prints `-`. | [`response.test.ts`](../packages/ingenium-compat/test/differential/response.test.ts): `morgan`, `caveat: a request that fails, or that no route answers, is logged without a status`, `caveat: mounted inside compression, it logs the length before compression` |
| `pino-http` | 11.0.0 | Works, with a caveat | `ctx.state.log`, `ctx.state.id`, `genReqId` and the "request completed" line match. **Caveat:** a request that fails is logged as "request errored" and one that no route answers as "request aborted", both with `statusCode: null`. | [`response.test.ts`](../packages/ingenium-compat/test/differential/response.test.ts): `pino-http`, `caveat: a request that fails, or that no route answers, is logged with no status` |
| `multer` | 2.5.0 | Works | Memory storage: `single`, `array`, `none`, text fields. `req.file` and `req.files` are `ctx.state.file` and `ctx.state.files`. A `MulterError` has no HTTP status, so it is a 500 under both frameworks unless the app translates it. Native alternative: `ctx.body.multipart()`. | [`body.test.ts`](../packages/ingenium-compat/test/differential/body.test.ts): `multer` |
| `express-fileupload` | 1.6.0 | Works | `req.files`, `req.body`, and 413 from `abortOnLimit`. | [`body.test.ts`](../packages/ingenium-compat/test/differential/body.test.ts): `express-fileupload` |
| `express-validator` | 7.3.2 | Works, with a caveat | `body()`, `query()`, `param()`, `header()`, `cookie()` and `validationResult(ctx.state)`. A sanitized `req.body` is what the handler reads in `ctx.state.body`. **Caveat:** a sanitized `req.query` or `req.params` (`toInt()`, `trim()`) does not reach `ctx.query` and `ctx.params`. Validation is unaffected. Native alternative: a schema on the route. | [`body.test.ts`](../packages/ingenium-compat/test/differential/body.test.ts): `express-validator`, `caveat: a sanitized query or route param does not reach ctx.query and ctx.params` |
| `method-override` | 3.0.0 | Not supported | It runs without an error and changes nothing: the route was chosen before any middleware ran, so `POST` with `X-HTTP-Method-Override: DELETE` still reaches the `POST` route. There is no native equivalent; send the real method. | [`body.test.ts`](../packages/ingenium-compat/test/differential/body.test.ts): `method-override`, `not supported: the override is not applied, and the original method is routed` |
| `express-rate-limit` | 8.7.6 | Works | Limits, 429 with the draft-7 and draft-8 `RateLimit` headers and the legacy ones, `skip`, a custom `handler`, clients told apart behind a trusted proxy (IPv6 by /56). `req.ip` is `ctx.ip`, so the app's `trustProxy` decides it. The library's own check of Express's `trust proxy` setting finds no setting to check. Native alternative: `ingenium.rateLimit()`. | [`rate-limit.test.ts`](../packages/ingenium-compat/test/differential/rate-limit.test.ts): `express-rate-limit` |
| `express-slow-down` | 3.1.1 | Works | Requests past `delayAfter` are delayed by the same amount as under Express. `req.slowDown` is `ctx.state.slowDown`. | [`rate-limit.test.ts`](../packages/ingenium-compat/test/differential/rate-limit.test.ts): `express-slow-down` |
| `serve-static` | 2.2.1 | Works, with a caveat | Types, `ETag`, `Last-Modified`, `Cache-Control`, ranges, conditional requests, HEAD, directory index and redirect, dotfiles, traversal, files above 1 MiB (streamed). **Caveats:** (1) mounted under a prefix (`app.use('/assets', ...)`) it finds nothing, because the prefix is not stripped from `req.url`; strip it in a three-line wrapper, as the last test of the row does, or use `ingenium.static(dir, { prefix: '/assets' })`. (2) An unsatisfiable range is a 416 on both, without the `Content-Range: bytes */<size>` that Express repeats. | [`files-proxy.test.ts`](../packages/ingenium-compat/test/differential/files-proxy.test.ts): `serve-static`, `caveat: mounted under a prefix, the prefix is not stripped from req.url`, `mounted under a prefix, it works when the app strips the prefix itself` |
| `serve-favicon` | 2.5.1 | Works | The icon, its caching headers, 304, 405 and `Allow`. | [`files-proxy.test.ts`](../packages/ingenium-compat/test/differential/files-proxy.test.ts): `serve-favicon` |
| `http-proxy-middleware` | 3.0.11 | Works, with a caveat | Method, path, query, headers and body go upstream; status, headers (repeated `Set-Cookie` too) and body come back, streamed above 1 MiB; `pathFilter`, `changeOrigin`, `xfwd`, `on.proxyRes`; 504 when the upstream drops the connection. **Caveat:** HTTP requests only. WebSocket upgrades do not pass through middleware and were not tested. Version 4 needs Node 22 and was not tested. | [`files-proxy.test.ts`](../packages/ingenium-compat/test/differential/files-proxy.test.ts): `http-proxy-middleware` |
| `passport` | 0.7.0 | Works | `initialize()`, `session()`, `authenticate()` with redirects, without them and with a custom callback; `failureMessage`; the session id is regenerated at login; a user that no longer exists is logged out. In a handler, `req.login`, `req.logout`, `req.isAuthenticated` and `req.user` are `ctx.state.login`, `ctx.state.logout`, `ctx.state.isAuthenticated` and `ctx.state.user`, and work when called there. | [`passport.test.ts`](../packages/ingenium-compat/test/differential/passport.test.ts): `passport with passport-local and express-session`, `passport with a redirecting (OAuth-shaped) strategy` |
| `passport-local` | 1.0.0 | Works | With `express-session` through the shim. Last released in 2014; tested because a session login is what Passport is mostly used for. | [`passport.test.ts`](../packages/ingenium-compat/test/differential/passport.test.ts): `passport with passport-local and express-session` |
| `passport-jwt` | 4.0.1 | Works | A valid bearer token; a missing, forged, expired or unknown one is a 401. No session is created. Native alternative: [`ingenium-auth`](../packages/ingenium-auth). | [`passport.test.ts`](../packages/ingenium-compat/test/differential/passport.test.ts): `passport-jwt` |
| `response-time` | 2.3.4 | Works | `X-Response-Time` on every reply, error replies included. | [`headers.test.ts`](../packages/ingenium-compat/test/differential/headers.test.ts): `response-time` |
| `connect-timeout` | 1.9.1 | Works | 503 when the route is too slow, `ctx.state.timedout`, and what the slow route writes afterwards is dropped. Native alternative: `requestTimeoutMs`. | [`response.test.ts`](../packages/ingenium-compat/test/differential/response.test.ts): `connect-timeout` |
| `errorhandler` | 1.5.2 | Not supported | It is an error-handling middleware, `(err, req, res, next)`. `expressCompat()` throws a `TypeError` when it is given one, instead of letting it answer every request with a 500. Use `app.onError((err, ctx) => ...)`. | [`response.test.ts`](../packages/ingenium-compat/test/differential/response.test.ts): `errorhandler`, `not supported: an (err, req, res, next) middleware is refused when it is wrapped` |
| `vhost` | 3.0.2 | Works | The handler runs for a matching `Host` only, with `req.vhost` set. | [`headers.test.ts`](../packages/ingenium-compat/test/differential/headers.test.ts): `vhost` |

All of them stacked the way an app mounts them (logger, security headers, CORS,
rate limit, compression, cookies, body, session, Passport) are compared in
[`stack.test.ts`](../packages/ingenium-compat/test/differential/stack.test.ts).

## What applies to every middleware

### Replies written by the error boundary

When a handler throws, or no route matches, Ingenium writes the reply after the
whole middleware chain has returned. Under Express that reply goes out through
`res`, with every middleware still watching. So, through the shim:

- A response transformer does not see the error body. `compression` does not
  compress it.
- A logger is told the connection closed and prints no status: the status does
  not exist yet.
- What the middleware does to *headers* still happens: `express-session` saves
  the session and sets its cookie, `response-time` adds its header, and CORS and
  security headers stay on the reply.
- While it does that for a failed request, `res.statusCode` is the status the
  error is answered with by default. An `app.onError` that chooses another one
  runs later.

For access logs that must show the final status of every request, log at the
proxy in front of the app. Natively, `app.hooks.onResponse` sees every reply
that succeeded, and `app.onError` is where a failed one is written.

### The request cannot be rewritten

`req.method`, `req.url`, `req.query`, `req.params` and `req.headers` are copies.
A middleware that changes them changes its own `req`: the handler reads `ctx`,
the route was already chosen, and the next `expressCompat()` call builds a new
`req`. This is why `method-override` does nothing, and it is the same for `hpp`,
`express-mongo-sanitize` and URL rewriters. Outside production the first such
change emits an `IngeniumCompatWarning`.

Everything else a middleware puts on `req` (`req.body`, `req.user`,
`req.session`, ...) lives in `ctx.state`, and is shared: an assignment on either
side is seen on the other, at once.

### A response schema applies to `res.json()`

On a route with a `response` schema, a wrapped Express handler that answers
with `res.json()` or `res.send(object)` is held to the schema exactly as
`ctx.json()` is: undeclared fields are dropped, and a body that does not match
is a 500 `RESPONSE_VALIDATION_FAILED` with nothing of it sent. As with native
code, this covers the route's handler, not a middleware in front of it that
answers by itself.

### `req.query` holds at most 1,000 parameters

`req.query` is parsed when a middleware first reads it, once per request. A
query with more than 1,000 parameters fails the request with a 400 at that
point. Express (`qs`) would hand the middleware the first 1,000 and drop the
rest silently, but the handler behind it reads all of them from `ctx.query`,
and a guard must not be shown fewer parameters than the handler. The
middleware that read the query sees it empty, and when it calls `next()` the
rest of the chain, the handler included, does not run.

### `next()` after the response was ended

A middleware that ends the response and then still calls `next()`, typically
`res.status(401).json(...)` without a `return`, has its own answer sent, and
the rest of the chain does not run. Under Express the next handler runs and
fails to send a second response. Outside production the first such call emits
an `IngeniumCompatWarning`.

### A mount path is not stripped

`app.use('/api', expressCompat(mw))` runs `mw` for requests under `/api`, and
`mw` sees the whole URL. Express would hand it the URL without `/api`.
`req.baseUrl` is always empty.

### Not Express's `req` and `res`

The shim's objects are Node streams with the part of Express's surface that
middleware uses. They have `res.status`, `sendStatus`, `set`, `get`, `append`,
`vary`, `type`, `json`, `send` and `redirect`, and `req.ip`, `ips`, `protocol`,
`secure`, `hostname`, `path`, `query`, `params`, `originalUrl`. The response
helpers are compared with Express in
[`res-helpers.test.ts`](../packages/ingenium-compat/test/differential/res-helpers.test.ts):
the charset that `res.set` and `res.type` add to a textual type, the default
type of `res.send`, no type and no body on a 204 or 304, and the page that
`res.redirect` sends, by `Accept`. One caveat is pinned there: `res.type('png')`
and other extension shorthands give `application/octet-stream`, because the
shim carries no MIME table. It knows `html`, `text`, `txt`, `css`, `js`, `json`
and `xml`; pass the full type for anything else. They do not
have `res.cookie`, `clearCookie`, `locals`, `render`, `sendFile`, `download`,
`format` or `flushHeaders`, nor `req.get`, `accepts`, `is`, `range` or
`req.app` settings. Middleware you wrote for Express that uses those needs a
small change; the packages in the table work without them.

### Other things `expressCompat()` refuses

It takes one middleware function. An array of them (`swaggerUi.serve`, a list
of validators) and an error-handling middleware are refused with a `TypeError`
when they are wrapped, not when the first request arrives.

## Left out

These were considered and not installed, so nothing here is backed by a test.

| Package | Why | What to expect |
|---|---|---|
| `connect-flash` | No release since 2013. | Not tested. Passport's `failureMessage`, which needs no extra package, is tested instead of `failureFlash`. |
| `hpp` | No release since 2020. | Not tested. Its job is to rewrite `req.query`, and a rewritten query does not reach `ctx.query` (see [The request cannot be rewritten](#the-request-cannot-be-rewritten)). |
| `express-mongo-sanitize` | No release since 2022. | Not tested. Same reasoning as `hpp` for the query. |
| `csurf` | Deprecated by its maintainers. | Use `ingenium.csrf()`. |
| `passport-http-bearer` | No release since 2013. | Not tested. `passport-jwt` covers stateless bearer tokens. |
| `swagger-ui-express` | Brings a 13 MB dependency (`swagger-ui-dist`) for one test. | Not tested. `swaggerUi.serve` is an array, which `expressCompat()` refuses, so each element would have to be wrapped. Native alternative: `openapiHandler`. |

## Platforms

The tests run in CI on Node 20, 22 and 24, on Linux and Windows. `helmet` 9 and
`http-proxy-middleware` 4 need Node 22, so the table has the newest version
that still runs on Node 20.

```sh
npx vitest run packages/ingenium-compat/test/differential
```
