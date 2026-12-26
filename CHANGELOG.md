# Changelog

All notable changes to this project are documented here.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

While the version is below 1.0, breaking changes may land in minor (or even
patch) releases. See `docs/roadmap.md` for the working list of
deferred items and likely-to-shift surfaces.

## [Unreleased]

Nothing yet.

## [0.0.8] - 2026-12-26

New features, one security fix and a new package. Nothing in your own code has
to change unless you use `ingenium-compat`.
[Upgrading to 0.0.8](https://github.com/IngeniumFramework/Ingenium/blob/main/docs/upgrading-to-0.0.8.md)
has the details.

### Security

- **`ingenium-compat`: a long query string could stall the server.** Every `expressCompat()` wrapper parsed the query of every request, with work that grew with the square of the number of parameters: one 16 KB query string took about 40 ms per wrapper. It is now parsed once per request, only when a wrapped middleware reads `req.query`, and a request with more than 1,000 parameters gets a 400 there. 0.0.7 and earlier are affected.
- **`ingenium-compat`: a wrapped guard that answered and then still called `next()` let the handler run and replace its answer.** A 401 from such a middleware went out as the handler's 200. The rest of the chain no longer runs once the middleware has ended the response. 0.0.7 and earlier are affected.
- **Prefix middleware did not run for a literal route written with an escaped slash or a backslash** (`ingenium`, 0.0.7 and earlier). `app.use('/admin', auth)` was skipped for a route registered as `/admin%2Fx` or `/admin\x`, although the same request path was covered when a param or wildcard route served it. It takes a route pattern spelled that way, so few apps are affected. Found by the new fuzz tests.
- **Known and not fixed:** a middleware prefix that itself contains an escaped slash followed by a constrained param, such as `app.use('/a%2Fb/:id([^/]+)', guard)`, is skipped for a request path with a second escaped slash (`/a%2Fb/%2Fx`) that a wildcard route serves. Do not write prefixes with escaped slashes.

### Added

*Core (`ingenium`)*

- **Route schemas.** `params`, `query`, `body` and `response` in a route's options take validators. They are run before the handler, type `ctx.valid`, and fill the OpenAPI document, so a route's shape is declared once. Validation runs after the route's middleware, so a guard answers before the body is parsed. See [route-schemas.md](https://github.com/IngeniumFramework/Ingenium/blob/main/docs/api/route-schemas.md) and [ADR 0008](https://github.com/IngeniumFramework/Ingenium/blob/main/docs/adr/0008-route-schemas-and-response-filtering.md).
- **Response filtering.** A validator in `response` is run on the JSON the handler sends, and its output is what goes out. A field the schema does not list does not leave, a body that does not match is a 500 (`IngeniumResponseValidationError`, code `RESPONSE_VALIDATION_FAILED`), and so is a 2xx status that a status map does not list. `filterResponse: false` turns the check off.
- **Route contracts and a typed client.** `defineRoute()` describes a route as data, `app.implement(contract, handler)` registers it, and `createClient()` from the new entry point `ingenium/client` calls it with the same types. The client has no Node dependencies. See [client.md](https://github.com/IngeniumFramework/Ingenium/blob/main/docs/api/client.md) and [ADR 0009](https://github.com/IngeniumFramework/Ingenium/blob/main/docs/adr/0009-route-contracts-and-typed-client.md).
- **`requestId()`** middleware: every request gets an ID in `ctx.state.requestId` and in `X-Request-Id`, on error and timeout responses too. An inbound ID is ignored unless `acceptInbound` is `'trusted-proxy'` (only from a proxy named by `trustProxy`) or `true`, and is then kept only if it is at most 128 characters of `A-Z a-z 0-9 _ . : = + / -`.
- **`accessLog()`** plugin (`await app.register(accessLog())`): one structured record per request with method, path, route pattern, status, duration, bytes, request ID and outcome (`ok`, `error`, `timeout`, `aborted`). Logged exactly once: with the status the error boundary answered, at the timeout for `requestTimeoutMs`, and at the end of the stream for stream and SSE responses. No query string, headers, client address or body unless asked; credentials are redacted when they are. JSON lines on stdout by default; pass `pino`, `console` or any `{ info(record, message) }` as `logger`.
- **`observeRequests(app, observer)`**: the seam under `accessLog()`, for metrics and error reporting that need to know how a request really ended. See [observability.md](https://github.com/IngeniumFramework/Ingenium/blob/main/docs/api/observability.md) and [ADR 0010](https://github.com/IngeniumFramework/Ingenium/blob/main/docs/adr/0010-observability.md).
- **`ctx.written`**: whether a response writer has been called, for middleware that acts only if nothing has answered.
- Warnings `IngeniumObserverWarning` and `IngeniumRequestIdWarning`.

*New package*

- **`ingenium-otel`** (experimental): `await app.register(tracing())` starts one OpenTelemetry SERVER span per request with the HTTP semantic conventions and runs the request inside it.

*CLI (`ingenium-cli`)*

- **`ingenium migrate [dir] [--write] [--typescript=<path>]`** (experimental) moves an Express 4 or 5 app onto Ingenium. It rewrites the app and routers, keeps every handler and middleware behind the compat shim, and prints what is left to port, what could not be converted and where responses differ. Dry run by default.
  - **The rule it keeps:** the migrated app may be stricter than the original and is never more permissive. Where the command cannot show that a guard still runs in front of everything it ran in front of, it leaves the code as it was, lists it and exits with `3`. Code left that way fails on Ingenium (a 500, or a throw at startup) instead of letting a request through.
  - **It refuses more than it converts.** An app built in a factory function, passed to other code or registered on from several files is not converted at all. Middleware registered between routes, wildcard and pattern routes, guards the command cannot read, and middleware outside the [support table](https://github.com/IngeniumFramework/Ingenium/blob/main/docs/express-middleware-support.md) are left for a manual change. Most existing apps have one of these.
  - Tested by running 77 fixture apps on Express and as migrated and comparing the responses, 71 of them one way each of registering a guard.
- Exit code `3`: `migrate` left code for a manual change, so the app is not ready to deploy.

*Express shim (`ingenium-compat`)*

- A tested [support table](https://github.com/IngeniumFramework/Ingenium/blob/main/docs/express-middleware-support.md) for 26 Express middleware packages. Each row is backed by a test that compares the shim with Express 4.

*Project*

- Property-based fuzz tests in `packages/ingenium/test/fuzz/`: prefix middleware cannot be bypassed (inject, raw HTTP/1, raw HTTP/2), the router agrees with a reference matcher, concurrent requests stay isolated. They run briefly with fixed seeds in every test run. CI fuzzes every push for two and a half minutes on a fresh seed, and nightly for 15 minutes on Node 20 and 24.
- The publish workflow accepts plain `X.Y.Z` versions through npm trusted publishing, and refuses one that is not newer than the current `latest`.
- The README and roadmap say which parts are alpha and which are experimental.

### Changed

- **A validator in the `response` or `requestBody` route option is accepted.** It used to throw at registration. In `response` it is also enforced, see above. A plain JSON Schema there is documentation only, as before.
- **`params`, `query`, `body` and `filterResponse` are built-in route option keys.** A declarator registered under one of these names with `app.declare()` keeps the name.
- **`ingenium-compat`: `expressCompat()` throws a `TypeError`** for an error-handling middleware (four arguments) or a value that is not a function. Both used to answer every request with 500. Use `app.onError` for error handling.
- **`ingenium-compat`: responses of wrapped middleware match Express more closely.** `res.set('Content-Type', ...)` and `res.type()` add the charset Express adds, `res.send(Buffer)` has a default type, 204 and 304 replies carry no `Content-Type`, and `res.redirect()` sends Express's redirect page and escapes `Location` the same way.
- `ingenium-compat`: on a route with a response schema, `res.json()` and `res.send(object)` go through the same check as `ctx.json()`.
- `ingenium-compat`: http-errors 5xx statuses are kept (`connect-timeout` answers 503, not 500). Loggers record no status for failed or unmatched requests instead of a wrong 200. `IngeniumCompatWarning` also fires for a rewritten `req.params`, and a `ctx.state.params` key is no longer put on `req`.
- **`ctx.set()` refuses a header value that Node cannot send**: a control character, or one outside Latin-1 such as `✓`. It throws `IngeniumHeaderInjectionError` where the header is set. Until now the handler finished, Node refused the response, and the client got a bare 500 while hooks and logs had recorded the handler's status. Encode such values, for example with `encodeURIComponent`.
- An app that registers `accessLog()`, `observeRequests()` or `tracing()` leaves the dispatch fast path, as an app with hooks does. Other apps are not affected.
- **A route path that is not a string throws a `TypeError` at registration**, on the app, scopes and routers. A `RegExp` or an array, which Express accepts, used to be turned into text and registered as a route nobody asked for (`app.get(/re/, ...)` answered the path `/re`), so a guard ported that way protected nothing.
- `ingenium-compat`: `req.hostname` keeps the brackets on an IPv6 address (`[::1]`) and is `undefined` when the request has no `Host` header, as under Express. It used to be `::1` and `localhost`.
- `ingenium-cli`: an option that belongs to another command, as in `ingenium new x --write`, is an error (exit 2) instead of being ignored.
- The package description no longer compares throughput with Hono and Fastify. The repo publishes no benchmark numbers.

### Fixed

- **Validators that answer with a promise.** `ctx.body.json(schema)` with an `async parse()` that rejects answered 500 instead of 422. A Standard Schema promise from another realm (a `vm` context) was read as a finished result, and its issues were ignored.
- **Types: `ctx.params` for a path with a literal segment after the last param.** On `/orgs/:org/users` the verbs typed `ctx.params.org` as `string | undefined`.
- `ingenium-compat`: Passport session logins and `session.regenerate()` were lost, because each wrapped middleware had its own copy of the request state. State is now shared between `ctx.state` and `req`.
- `ingenium-compat`: `body-parser` 2.x, and so Express 5's `express.json()`, skipped every body. `cookie-session` never set its cookie. `express-validator` `param()` always failed (`req.params` added). `http-proxy-middleware` failed on `req.connection`.
- `ingenium-compat`: `compression` ignored its threshold. A session changed before a throw was not saved. `response-time` was missing on error replies. A middleware that destroyed `res` and called `next()` could hang the request.

### Known limits

- **A middleware that decides from `ctx.path` by hand can be bypassed with a doubled slash.** `//admin/x` reaches the route `/admin/x`, while `ctx.path.startsWith('/admin')` is false for it. This is not new in 0.0.8. Guards mounted on a prefix (`app.use('/admin', guard)`, scopes, mounted routers) are not affected. See [Guard by prefix](https://github.com/IngeniumFramework/Ingenium/blob/main/docs/api/routing.md#guard-by-prefix-not-by-reading-the-path).
- No middleware sees the final status of a request that no route answers: the 404 or 405 is decided after the middleware chain returns. `accessLog()` and `observeRequests()` see it; plain middleware and wrapped Express loggers do not.
- `ingenium migrate` writes a helper file, `express-bridge`, into the project for what the shim does not do itself. It is not updated by `npm update`. The command leaves a bridge file you have edited alone.
- `ingenium migrate` reads the code, without type information and without running it. Its guard for a file or folder swapped while it runs narrows that race and does not close it: run it on a checkout only you can write to. It was tested on fixture apps against Express 4.22, not against Express 5 and not on real-world apps.
- The typed client's error results are `unknown`, and its result types rest on trusting the server unless `validateResponse` is on.

## [0.0.7] - 2026-12-23

0.0.6 still let a request skip middleware on a path prefix in three ways, so
everyone on 0.0.6 or earlier should upgrade, all `ingenium*` packages together.
Some fixes change behaviour.
[Upgrading to 0.0.7](https://github.com/IngeniumFramework/Ingenium/blob/main/docs/upgrading-to-0.0.7.md)
has before/after samples.

### Breaking

**Edit your code**

- **A route segment with text after a constraint group throws**, as in `/files/:name([a-z]+).json`. Such a route lost its constraint and matched any value. Put the rest into the pattern: `:name([a-z]+\.json)`.
- **`ctx.params` is typed only for `:name` and `*name` at the start of a segment**, which is how the router reads them. `/v:version` and `/things:batchGet` are literal paths. Code that read `ctx.params.version` there no longer compiles; the value was always `undefined`.
- **`store.reset(key)` no longer clears the counter of a `rateLimit()` that uses your own store.** Call `limiter.reset(ctx)` or `limiter.reset(key)` on what `rateLimit()` returns.
- **`verifyJwt().raw` and `ctx.jwt.raw` no longer end in `=`** (`ingenium-auth`). Look up stored tokens without the padding. Better, revoke by `jti`: a token signed with ES256, ES384 or ES512 has a second valid form with another `raw`.

**Check your settings: these now throw at startup**

- `ingenium.static`: `dotfiles` or `symlinks` with an unknown value, an `index` that is neither a string nor `false`, `extensions` that is not an array of strings, a `prefix` that is not a string. `dotfiles: 'Deny'` used to serve dotfiles.
- `ingenium.csrf`: a `storage` other than `'cookie'` or `'session'`.
- `ingenium.idempotency`: an empty `methods` list and a `header` that is not a header name. Both switched the middleware off without a word.
- `ingenium.rateLimit`: an empty `name`.

**Check your traffic**

- **`requestTimeoutMs` covers hooks and error handling.** `onRequest` and `onResponse` hooks count towards it. `onError` hooks and `app.onError` together get one more period; after that the request is answered without them, with an `IngeniumTimeoutWarning`. A slow `onResponse` hook can therefore turn a finished response into a 503.
- **A status set by a handler that returns nothing is sent.** `(ctx) => { ctx.status(403) }` used to answer 204. Without a status, or with 200, the answer is still 204.
- **`ingenium.static` does not serve symbolic links below the root by default**, also when they stay inside it. Set `symlinks: 'allow'` if you link files on purpose. The root itself may be a link. A link that leaves the root is now treated as a missing file (normally 404) instead of a 403.
- **On macOS and Windows, `ingenium.static` serves a file only under its stored name**, including Unicode normalization and Windows short names. Linux always did.
- **`csrf({ storage: 'session' })` creates the token when a handler first reads it.** Requests that never read it save no session and set no cookie. An unsafe request from a session without a token gets a 403 and no token.
- **One `Idempotency-Key` covers every spelling of a route**: `/pay`, `/pay/` and `//pay`. Responses that 0.0.6 stored for a path with a trailing slash, a double slash or percent-escapes are not found after the upgrade, so such a request can run once more.
- **Rate-limit counters in your own store start again** once, `RedisRateLimitStore` included, because each limiter now counts under its own name. Give limiters with the same `windowMs` and `max` a `name` each if they share a store or a Redis.
- **A client must take 64 KB of a response per `responseStallTimeoutMs` over HTTP/1.1 too** (default 120 s). Any progress used to count.
- **`ctx.body.multipart()` answers 400** for a part with a repeated `Content-Disposition` or `Content-Type` header, and for text between a quoted parameter value and the next `;`.
- **`ingenium-auth` rejects a token whose signature carries the wrong amount of padding.**
- **`ingenium-redis`: `retry()` and `fail()` from a `RedisQueueStore` that never took the job are ignored** while a worker holds it. A maintenance script has to wait until the lease has run out. With `visibilityTimeoutMs: 0` nothing changes.
- **`ingenium new` refuses symbolic links as target**, names that Windows cannot use for a folder (`con`, `nul`, `com1`, `con.txt`) and names that end in a dot.

### Security

Each item affects 0.0.6 and all earlier versions of the named package unless it
says otherwise.

*Access control (`ingenium`)*

- Middleware on a path prefix, such as an authentication guard, could be skipped in three ways: by certain HTTP/2 requests, by certain escaped paths when the prefix contains a `:param`, and when a route is registered in another letter case than the prefix. 0.0.5 and earlier have more such gaps.
- A param constraint followed by more text in the same segment was dropped, so the route accepted any value, also values meant to be kept out of file paths.
- `ingenium.static` followed symbolic links inside the root past the `dotfiles` policy and past guards on other folders. Someone who can write to the root could also swap a folder for a link while a file was being opened, and read files outside the root. That is closed on macOS and Linux and much harder on Windows.
- `ingenium.static` treated a misspelled `dotfiles` policy as `'allow'`.
- Two `rateLimit()` instances on one store, or on two stores in the same Redis, counted into the same counter. A strict login limit could be loosened by a general one, and page views could lock a client out of login.
- A logout could be lost when another request of the same session regenerated it at that moment. `SessionMemoryStore` and `RedisSessionStore` now remember for a minute where a session went, and the logout follows it. Do the same in stores of your own (`ingenium`, `ingenium-redis`).

*Secrets and personal data*

- The cookie signing secrets were ordinary fields of every context and of the app. Code that copied a context (`{ ...ctx }`) or logged one disclosed them (`ingenium`). If your logs may contain printed contexts, rotate `cookieSecrets`.
- An error response could keep the browser cache lifetime of the response it replaced (`ingenium`).

*Authentication (`ingenium-auth`)*

- One token was accepted in up to three spellings that differ in the padding of the signature, each with its own `raw`. A revocation list keyed on `raw` could be sidestepped.

*Denial of service (`ingenium`)*

- An exception or a rejected promise in an event listener of an `app.ws()` socket ended the process. A client could cause it with one message that the listener did not expect.
- A process that was out of file descriptors during its first WebSocket upgrade had no WebSockets until it was restarted.
- With `csrf({ storage: 'session' })`, every anonymous request saved a session. Enough of them could push signed-in users out of a bounded store.
- Clients behind a NAT64 gateway shared one rate limit, so one of them could use up the limit of the others. Affects 0.0.6 only.
- On Node 20 and 22, a client could keep an HTTP/2 connection open past the idle limit. Affects 0.0.6 only; earlier versions have no idle limit.

*Integrity*

- One `Idempotency-Key` could run a handler more than once, when the client varied the spelling of the path (`ingenium`).
- Session, job and idempotency data read from Redis could contain a `__proto__` key, which changes the prototype of an object it is copied into. 0.0.6 removed only the common spellings (`ingenium-redis`).
- A worker that had lost a queue job to another replica could still move it to the dead-letter list or back into the queue. Affects 0.0.6 only (`ingenium-redis`).
- A multipart part with contradicting headers was read by its last header, which a filter in front of the app may see differently (`ingenium`).

*Local (`ingenium-cli`)*

- `ingenium new` followed a symbolic link and could write outside the current directory.

### Fixed

- **Timeouts.** An `onRequest`, `onResponse` or `onError` hook that never finishes no longer holds the request forever.
- **`ctx.halt()`** keeps a `Location` header, and a content type set before `ctx.halt(status, text)`. 0.0.6 dropped both.
- **`ctx.jsonWithEtag(undefined)`** sends `null` instead of a 500.
- **Validation.** In production, a `TypeError` or `ReferenceError` inside a schema with a plain `parse()` is reported as "validation failed". Its text describes your code, not the input.
- **Types for CommonJS.** TypeScript projects that compile to CommonJS with `module` set to `node16` or `node18` compile. They failed with TS1479 or TS1471. This concerns all packages except `ingenium-cli`.
- **`responseStallTimeoutMs` over HTTP/1.1.** A slow but healthy client is no longer cut off during a large buffered response over TLS, and the timer of one response no longer ends the next request on the same connection. Both were new in 0.0.6.
- **HTTP/2.** A client that downloads one buffered response over 10 MiB can make other requests on the same connection meanwhile.
- **WebSockets.** `ws` is loaded when the server starts listening, so a missing package is reported at startup, once, and other load errors are reported as what they are.
- **`ingenium-bun`.** `close()` no longer waits for connections without a request, such as a browser preconnect. After an event stream has ended, `idleTimeoutSeconds` applies to its connection again.
- **Static files.** A root that is a symbolic link can be pointed at a new release without a restart. Every file used to answer 403 until then.
- **Idempotency.** `methods` accepts any letter case. A retry that times out while it waits for the original request keeps its 503.
- **`ingenium-redis`.** A replica that receives its own running job again, after the lease lapsed, does not start it a second time. A job stored without an attempt count can be settled.

### Added

- `name` for `rateLimit`, `limiter.reset(ctx | key)` and the type `RateLimitMiddleware`.
- Warnings: `IngeniumTimeoutWarning`, `IngeniumRateLimitWarning` for two limiters with one name in one store, `IngeniumCsrfBindingChangedWarning` (development), `IngeniumJwksUnpinnedWarning` (`ingenium-auth`) when a replaced `fetch` or a proxy takes over the JWKS request, and `IngeniumCompatWarning` (`ingenium-compat`, development) when an Express middleware rewrites the method, URL, query or headers, which Ingenium does not see.

### Changed

- The companion packages require `ingenium` `>=0.0.7 <0.1.0` as a peer.
- `rateLimit` counts NAT64 (`64:ff9b::/96`) and 6to4 clients by the IPv4 address they stand for.
- With `symlinks: 'allow'`, `ingenium.static` applies the `dotfiles` policy to the target of a link as well.
- `ingenium.static` opens the file for `HEAD` and 304 responses too. An unreadable file is a 403 there as well, and these two are slower than before (about 41,000 instead of 73,000 requests per second in an in-process test).
- Error responses keep a `Cache-Control` with `no-store` or `no-cache` as it is and reduce any other `private` policy to `private`. The same goes for `CDN-Cache-Control` and `Surrogate-Control`.
- The HTTP/2 adapters refuse more requests on a connection when more than 10 MiB of response data waits on streams that make no progress, or more than 64 MiB in total. It was 10 MiB in total.
- Responses over 64 KB are written in pieces of 64 KB, so that a stalled client can be told from a slow one. This lowers the top speed of large buffered responses over HTTP/1.1, by about a third for 24 MiB bodies on a local connection. `responseStallTimeoutMs: 0` avoids it.

## [0.0.6] - 2026-12-23

A hardening release for all six packages. Several fixes change behaviour, so
read "Breaking" before you upgrade.
[Upgrading to 0.0.6](https://github.com/IngeniumFramework/Ingenium/blob/main/docs/upgrading-to-0.0.6.md)
explains the edits, with before/after samples. Upgrade all `ingenium*` packages
together.

### Breaking

**Edit your code**

- **`app.use('/admin*', guard)` throws**, as does any prefix with `*` or `?` inside a segment. Such a prefix never matched, so the guard never ran. Write `/admin`.
- **JWT and API-key auth left the core package.** `jwtMiddleware`, `verifyJwt`, `fetchJwks`, `clearJwksCache`, `apiKeyMiddleware`, `IngeniumJwtKeyAlgMismatchError`, their types, `ingenium.jwt()` and `ingenium.apiKey()` are no longer in `ingenium`. Install `ingenium-auth` and import them from there.
- **Middleware runs in registration order.** Middleware without a path used to run before all middleware with a path. Register `app.use(session)` above `app.use('/api', needsSession)`.
- **`app.onError` return values are sent**, with the status of the error or 500. They were dropped, and the client got an empty 200. Returning nothing without writing gives the default error response.
- **`ctx.params` is typed from the path on app and scope verbs.** Unknown names are a compile error. On routes with params, cast with `ctx as typeof ctx & { ... }` instead of `ctx as IngeniumContext & { ... }`.
- **`enableWebSockets(app)` is a TypeScript assertion function.** Functions that receive such an app take a `WebSocketApp`. A custom `origin` verifier must return or resolve to exactly `true`.
- **`const { queue } = ctx` no longer works.** Call `ctx.queue(name)`.
- **`gracefulShutdown` runs `onShutdown` after the server has drained**, not before. It also runs when closing fails, and the exit code is then 1.
- **`ctx.body.urlencoded()` returns an object without a prototype.** Use `Object.hasOwn(form, name)`.
- **`session.regenerate()` voids the CSRF token** when you use `csrf({ storage: 'session' })`. Call `ctx.csrfToken()` again after login, and let single-page apps fetch a new token. A form that is open during the upgrade gets one 403.
- **`ingenium-auth` refuses a plain `http:` `jwksUrl` on localhost in production.** Set `allowInsecureLocalJwks: true` if you run such a sidecar.

**Check your settings: these now throw at startup**

- App: `requestTimeoutMs` of 0 or below, `NaN` or negative `maxRequestBytes`, `poolSize` and `queueDrainTimeoutMs`, invalid `trustProxy` entries, empty `cookieSecrets`.
- Middleware: `NaN` or out-of-range `windowMs`, `max`, `ttlSeconds`, `maxAgeSeconds` and `maxAge`, an empty CSRF secret, cookie attributes that would break the header.
- `ingenium-auth`: an `audience` or `issuer` that is present but `undefined`, `null` or empty. An unset environment variable used to switch the check off silently. Leave the key out to skip the check on purpose. Also negative or non-finite durations, empty secrets and blank API keys.
- Body limits, `startKeepAlive` intervals, HTTP/2 limits, queue `concurrency` / `retries` / `backoffMs`, and unknown cron time zones (in `app.cron()`, no longer at the first request).

**Check your traffic**

- **Prefixed middleware covers every request under its prefix**, whichever route serves it and in any spelling or letter case. A `:param` in a prefix matches any value that its constraint allows, so middleware on `/users/:id` now also runs for the route `/users/me`. It used to run only for routes that spell the param the same way. An optional param matches with and without a value, so middleware on `/users/:id?` also covers `/users` and everything below it.
- **The router backtracks fully, and optional params work** ([ADR 0007](https://github.com/IngeniumFramework/Ingenium/blob/main/docs/adr/0007-router-backtracking-and-optional-params.md)). With `/users/me/x` and `/users/:id/y` registered, `/users/me/y` reaches the second route, and `/users/:id?` also serves `/users`. Both were 404. A path that was a 404 or 405 can therefore reach a less specific route. An optional param directly followed by a required one (`/:a?/:b`) throws when the app composes.
- **`GET` routes answer `HEAD`**, and `Allow` lists it.
- **Signed cookies are bound to their name.** Cookies signed by earlier versions read as `null` and must be issued again. Session and CSRF cookies stay valid.
- **`X-Forwarded-Proto` and `X-Forwarded-Host` are ignored unless the connecting peer is trusted**, and the entry added by the outermost trusted proxy is used. List the addresses of your load balancer in `trustProxy`.
- **Reusing an `Idempotency-Key` with a different query or body is a 422** (`IDEMPOTENCY_KEY_REUSED`). `verifyRequest: false` turns the check off.
- **A retry of a request that finished after `requestTimeoutMs` is a 409** (`IDEMPOTENCY_OUTCOME_UNKNOWN`) until the TTL ends. It used to run the handler a second time. Requests that failed can still be retried.
- **`ingenium.static` refuses ambiguous paths.** `..` is a 403, a NUL is a 400, and `%2F`, `//`, `/./` and names in the wrong letter case are not served.
- **Aborted bodies, and bodies that do not match their `Content-Length`, reject with 400.** So do multipart bodies with duplicate or unterminated disposition parameters, boundaries over 70 characters or part headers over 16 KiB. A multipart text field may hold 1 MiB (`maxFieldSize`).
- **HTTP/2 adapters have limits**: 100 concurrent streams, 120 s for an idle session, 300 s to send a body.
- **Clients that stop reading a response for 120 s are disconnected** (`responseStallTimeoutMs`), over HTTP/1.1 and HTTP/2. This includes paused downloads.
- **`ctx.body.stream()` always returns a plain `Readable`**, never the Node request itself. Read `headers` and the like from `ctx`.
- **SSE clients more than 4 MiB behind are disconnected** (`maxBufferedBytes`). Events sent before the handler returns do not count, up to 64 MiB.
- **`ingenium-auth` refuses** RSA keys under 2048 bits, tokens with a `crit` header, tokens over 64 KiB, JWKS keys not meant for signatures or with another `alg`, and JWKS hosts on private addresses.
- **`ingenium.static` keeps a `Cache-Control` header set by earlier middleware** instead of replacing it with `maxAge`.
- **The app waits for async `app.scope()` registrars and plugins**, awaited or not, before it answers requests. If one rejects and you do not handle that, `listen()` and requests fail. Its routes and guards used to be missing without an error. A plugin must not await `app.listen()` or `app.inject()`.
- **Redis queue jobs of a crashed worker are redelivered** after `visibilityTimeoutMs` (default 5 minutes, 0 disables). Workers must be idempotent. Jobs already stuck before the upgrade are not recovered.
- **Cron:** a `*/N` day field no longer counts as restricted, so day-of-month and day-of-week must both match. Fixed-time jobs run once when clocks change.
- **OpenAPI:** `x-rift-optional` and `x-rift-wildcard` are now `x-ingenium-*`, and optional path params are `required: true`.
- **`ingenium-compat`:** 4xx errors from Express middleware reach `onError` as an `IngeniumError`, with the original in `cause`. State keys that collide with the request surface (`ip`, `headers`, `query`, ...) are not copied onto `req`.
- **`ingenium-cli`:** project names follow npm naming rules. Unknown options, extra arguments and `--bun` with `--minimal` exit with code 2.

### Security

Each item affects 0.0.5 and all earlier versions of the named package unless it
says otherwise.

*Data of one request visible in another (`ingenium`, `ingenium-compat`)*

- Properties that middleware set directly on `ctx`, such as `ctx.user`, could be read by a later request on the same pooled context. A guard that checks for `ctx.user` could let an anonymous request through. Contexts with leftover properties are now discarded.
- A handler that started reading the body without awaiting it could expose those bytes to the next request.
- An Express middleware that kept running after its request had ended could write headers, body and user into a later request, and read that request's body.
- When an Express middleware ended a request while the handler behind it was still running, for example after a failed upload, what the handler wrote could appear in the response of another user (`ingenium-compat`).
- `openapiHandler` used on two apps in one process could serve the routes of one app from the other.

*Secrets in responses (`ingenium`)*

- A handler that returned the context, for example `(ctx) => ctx.status(201)`, sent it as JSON, including request headers and the app's cookie signing secrets. If you have such a handler, rotate `cookieSecrets`. Returning `ctx` now means "no body", and `ctx.toJSON()` and `app.toJSON()` leave secrets out.

*Access control bypass (`ingenium`)*

- Middleware registered for a path was skipped when a param or wildcard route served the request, when the path was spelled differently, or when global middleware such as `ingenium.static` answered first. Guards on a path prefix could be avoided.
- An app could answer requests before an async plugin or scope had registered its guards.
- An HTTP/2 request with a crafted method name skipped all middleware. It received an empty response, not data.
- With a `trustProxy` list, keyword or function, any client could set the protocol and host that the app sees. Some invalid settings trusted every client: an empty or oversized CIDR prefix, a fractional hop count, an async function.
- Requests whose peer had already disconnected were reported as coming from `127.0.0.1`, as were all requests in `ingenium-bun`. IP allow-lists could take them for local clients. Such peers are now `0.0.0.0`, and Bun reports the real address.
- A value signed for one cookie was accepted as the value of another signed cookie.
- CSRF tokens with a `sessionBinding` could be converted for another user in some binding formats, and an async binding bound nothing. Affects 0.0.2 to 0.0.5.
- An async WebSocket `origin` verifier accepted every origin. Affects 0.0.2 to 0.0.5.
- A session that was destroyed or regenerated could be brought back by a parallel request that finished later, and a logout during `regenerate()` could be lost. Session stores of your own need the new `replace()` and `rename()` methods to be fully covered.
- With `csrf({ storage: 'session' })`, a token issued before login stayed valid after `regenerate()`.
- `ingenium.static` replaced a `Cache-Control: private` set by a guard with a public one, so a shared cache could keep protected files.
- Idempotency entries of different clients could share a key when the scope or path contained a colon, so one client could receive the response of another.
- A `cors` RegExp with the `g` or `y` flag gave alternating answers, and a loose pattern matched the `null` origin. Responses without an `Origin` lacked `Vary: Origin`, which could poison a shared cache.

*Authentication (`ingenium-auth` 0.0.5, `ingenium` 0.0.5 and earlier)*

- A `NaN` clock tolerance accepted every expired token, and a `NaN` maximum age skipped that check.
- Empty secrets given as a `Buffer` or `KeyObject` were accepted, so anyone could sign a token.
- Some asymmetric keys passed as an HMAC secret were not recognised, and an elliptic-curve key or a JWK could be used with an algorithm it was not meant for. This allowed algorithm confusion in misconfigured apps.
- The JWKS address check did not cover all internal ranges and could be bypassed by changing DNS between the check and the request. The connection now goes to the checked address.
- A `jwksUrl` that others can influence could make a production server send requests to its own local services over plain HTTP.
- A list of API keys with a trailing separator accepted a blank key.
- One token was accepted in up to 16 spellings that differ in the last character, so a revocation list keyed on the raw token could be sidestepped. Only the canonical spelling verifies now, with or without padding.

*Denial of service*

- A remote client could end the process (`ingenium`) with a malformed WebSocket frame, a reset HTTP/2 stream or a disconnect at the wrong moment. A failing response stream or a throwing WebSocket `origin` verifier did the same, and so did an upload over `maxRequestBytes` in a handler that uses `ctx.body.stream().pipe(...)`.
- Memory use was unbounded for slow SSE clients, for the idempotency store and for dead-lettered jobs. Multipart text fields were limited only by the size of the whole body.
- Aborted chunked uploads left the handler waiting forever. A `GET` with a chunked body ignored `maxRequestBytes`.
- A client that requested a large response and did not read it held the connection and its memory without a time limit.
- HTTP/2 had no limit on concurrent streams, idle sessions or slow uploads. WebSocket handshakes had an idle timeout that a slow client could extend.
- With an unreachable identity provider, every incoming request caused a JWKS request (`ingenium-auth`, `ingenium`).

*Integrity (`ingenium`)*

- `Http2Adapter` with `allowHttp1: true` ran every HTTP/2 request twice, so each `POST` took effect twice.
- `idempotency` ran the handler again when a client retried a request that had timed out but was completed afterwards.
- Responses whose body did not match a `Content-Length` set by the handler could shift the responses that followed on the same connection. Uploads that were cut off over HTTP/2 reached the handler as complete.
- `ingenium.static` could do the same with a file that was still growing.
- `__proto__` as a form field changed the prototype of the object that `urlencoded()` returned.

*Local (`ingenium-cli`)*

- `ingenium new` accepted a path as the project name and could write outside the current directory.

### Fixed

- **Core.** Error responses no longer carry headers of the response that was abandoned (`Content-Length`, `Content-Encoding`, public `Cache-Control`). `ctx.redirect()` percent-encodes characters that are not allowed in a header instead of failing. `ctx.json(undefined)` sends `null`. `requestTimeoutMs` covers requests that match no route. Header and status changes that a handler makes after a timeout are dropped, and no longer change the 503. Neither do `static` and `cors` when they finish late. A response that cannot be serialized no longer sends the message of the exception; read it from `err.cause`. An app can `listen()` again after `close()`, with its queues and cron jobs. Middleware that writes after `next()` on an unmatched path no longer sends a body with status 204.
- **Types.** A strict TypeScript project without `ws` installed compiles. It used to fail with "Cannot find module 'ws'".
- **Returning a fetch `Response`** from a handler gives a 204 in production too, as in development. It was sent as a JSON object. Return a plain value or use `ctx.json()` and the other helpers.
- **Routing.** Constraints that contain `/` or `:` match. Routes that differ only in the name of a param each get their own name. `Router()` works with and without `new`. Middleware added to a router after it was mounted and used takes effect.
- **Transports.** A stream that fails before its first byte gives a 500, and later it cuts the connection, so the client can tell. A disconnect destroys the source stream. When an upload breaks off, the stream that `ctx.body.stream()` is piped into is destroyed too, instead of staying open. `HEAD`, 204 and 304 work over HTTP/2. A 413 reaches clients that are still uploading. `close()` no longer waits for busy keep-alive connections to time out.
- **WebSockets.** `app.ws()` type-checks with the published package. Clients get close code 1001 on shutdown, 404 for an unknown path and 403 for a refused origin. Signed cookies and `ctx.queue()` work in handlers. Upgrades meant for other integrations are left alone.
- **Middleware.** `static` handles `If-Range`, serves the whole file for a malformed `Range`, always sends `nosniff`, and no longer lets a shared cache keep a 416. `cors` never combines `Access-Control-Allow-Credentials` with a `*` origin. A login that then throws keeps its session. The CSRF cookie is sent with a 403, so a client with an old token can recover, and error responses that carry it are marked `private`. `problemDetails` leaves `ctx.halt()` below 400 alone. Async `skip` and `keyGenerator` work in `rateLimit`. The most specific `Accept` entry wins, and `q=0` excludes a type.
- **Multipart.** Quoted values may contain `;`. `maxFileSize` alone raises the total limit to fit one such file.
- **Queues.** A job is not run again because acknowledging it failed, delayed retries wake up on time, and a store that is down is retried with a growing pause. Failures are reported as `IngeniumQueueWarning`. `onFailed` is no longer called for a job that has attempts left when the store cannot be reached, because the store delivers that job again.
- **Cron.** Jobs more than 24 days away no longer fire in a loop. Handler errors are reported as `IngeniumCronWarning`.
- **OpenAPI.** Documents validate against OpenAPI 3.1. Callable, parameter and component schemas are converted.
- **`ingenium-auth`.** A key that the issuer has just rotated in works within 30 seconds instead of after the cache expires. JWKS failures answer "Invalid token".
- **`ingenium-redis`.** FIFO order holds for jobs added in the same millisecond. Fractional TTLs are rounded up. An unreadable idempotency entry counts as a miss. `RedisClientLike` accepts clients of `redis` 4, 5 and 6 without a cast; 0.0.5 rejected them. A job whose result could not be reported during a Redis outage is no longer stuck: a failed job comes back after `visibilityTimeoutMs`, and the acknowledgement of a finished job is repeated until it succeeds.
- **`ingenium-bun`.** `close()` waits for requests in progress, handlers may take longer than 10 seconds, and chunked uploads over the limit get a 413.
- **`ingenium-compat`.** `compression` passes streams and server-sent events through as they are written. A rejected async middleware reaches `onError` instead of hanging the request. `body-parser` errors are 400 or 413 instead of 500. Header values with a line break are refused.
- **`ingenium-cli`.** The installed command starts: 0.0.5 shipped TypeScript that Node refuses to run from `node_modules`. It works on Node 20 and later. All templates start, type-check and pin the matching version.

### Added

- Options: `prefix` for `static`, `allowedOrigins` for `csrf`, `ipv6Subnet` for `rateLimit`, `verifyRequest` for `idempotency`, `maxEntries` and `maxBytes` for `IdempotencyMemoryStore`, `maxFailed` for `MemoryQueueStore`, `pollIntervalMs` for queues, `toJsonSchema` for OpenAPI, `maxFieldSize` for multipart, `maxBufferedBytes` for `sse`, `maxConcurrentStreams`, `sessionIdleTimeoutMs` and `requestTimeoutMs` for the HTTP/2 adapters, `responseStallTimeoutMs` for `NodeAdapter` and the HTTP/2 adapters.
- `ingenium-redis`: `visibilityTimeoutMs` and `maxFailed` for `RedisQueueStore`. `RedisSessionStore` has `replace()` and `rename()`, and `touch()` reports whether the session existed.
- `SessionStore` has two optional methods, `replace()` and `rename()`. Implement them in stores of your own.
- `ingenium-auth`: `allowInsecureLocalJwks`, also as the third argument of `fetchJwks()` (type `FetchJwksOptions`).
- `ingenium-bun`: `new BunAdapter({ idleTimeoutSeconds })`, default 120.
- `compileTrustProxy()` checks a trust-proxy setting. `IngeniumQueue.reopen()` and `QueueRegistry.reopenAll()` undo a drain.
- Types: `CookieClearOptions`, `Http2LimitOptions`, `IdempotencyMemoryStoreOptions`, `MemoryQueueStoreOptions`, `NodeAdapterOptions`, `SchemaConverter`, `SchemaDirection`, `SseOptions`, `WebSocketApp`, `WebSocketMethods`, `WebSocketOriginOption`, `WebSocketOriginVerifier`.
- Warnings: `IngeniumQueueWarning`, `IngeniumCronWarning`, `IngeniumScopeRegistrationWarning`, `IngeniumSseBackpressureWarning`, `IngeniumJwksLocalWarning`, and `IngeniumJwtWeakSecretWarning` for HMAC secrets under 32 bytes.

### Changed

- Zod 4 is supported next to Zod 3. The companion packages require `ingenium` 0.0.6 or later as a peer.
- `rateLimit` counts IPv6 clients per /64 network and hashes keys over 256 characters.
- `idempotency` does not store 408, 425 and 429, stores empty 204 answers, keeps at most 10,000 entries or 64 MiB in memory, and lets a replay keep the headers of the current request. A failing store gives a warning instead of an error.
- Responses that set a session or CSRF cookie are marked `Cache-Control: private`.
- `ctx.format()` sends full content types and `Vary: Accept`. `jsonWithEtag` answers 304 only to a successful `GET` or `HEAD`, and its error response no longer contains the message of the exception.
- `safeJsonStringify` writes repeated objects in full. Only real cycles become `[Circular]`.
- `sse().send()` returns `false` when the client is behind.
- Custom queue stores are polled once per second while idle. The default backoff stops growing at one hour. `clearFailed()` returns a promise.
- 413 responses close the connection. Empty responses carry `Content-Length: 0`.
- `app.inject()` enforces `maxRequestBytes` and returns no body for `HEAD`, 204 and 304.
- The debug switch for double `next()` calls is `INGENIUM_DEBUG` (was `REX_DEBUG`).
- `ingenium-auth` fetches JWKS with `node:https`, unless the app replaced `fetch` or installed a proxy dispatcher.
- `ingenium-cli` ships compiled JavaScript. `src/` and the `types` export are gone.
- Requests in apps that use none of the opt-in features take the fast path again. It had been switched off by accident.

## [0.0.5] - 2026-06-05

Security release — two highs and several mediums from a multi-agent audit, plus
follow-up hardening. All findings were adversarially verified before fixing.

### Security — Fixed

- **Route param constraints are now tested against the DECODED value** (`router/trie.ts`). Previously the constraint ran against the raw percent-encoded segment while the handler received the decoded value, so `%2f`/`%2e`/`%00` smuggled `/`, `.`, or NUL past a constraint written as a filter (e.g. `:file([^/]+)` used as a traversal guard). **(High)**
- **Timed-out request contexts are poisoned and dropped from the pool** instead of being reused (`context/pool.ts`, `app.ts`, `IngeniumContext._timedOut`). The orphan-write guard only covered the body writers; an orphaned handler's `ctx.set()`/`ctx.status()` could land on the next request's recycled context (cross-request header/status bleed). Poisoned contexts are now never rebound. **(High)**
- **JWKS SSRF guard normalizes IPv4-mapped IPv6** (`jwt/jwks.ts`). `::ffff:127.0.0.1` / `::ffff:169.254.169.254` / `::ffff:10.0.0.5` (and the hex forms `new URL()` canonicalizes to) are collapsed to their embedded IPv4 and blocked. Also blocks `0.0.0.0/8`, and adds DNS resolve-and-check so a hostname that resolves into private/loopback/link-local space is rejected. **(Medium)**
- **Sessions are no longer persisted until written to** (`session/middleware.ts`). New `SessionOptions.saveUninitialized` (default `false`) — empty anonymous sessions are no longer stored/cookied by default, closing a cookieless-flood memory-DoS against the in-memory store. The session `MemoryStore` is now bounded (`maxEntries`, default 100k, LRU eviction). **(Medium)**
- **Default error boundary no longer leaks raw exception messages in production** (`app.ts`). A thrown non-`IngeniumError` now serializes a generic `Internal Server Error` in production (raw message only when `NODE_ENV !== 'production'`), matching the RFC 7807 serializer. `IngeniumError` messages remain surfaced. **(Medium)**
- **SSE framing fields are sanitized** (`sse/sse.ts`). CR/LF is stripped from `event`/`id`/comment values and `data` is CRLF-normalized, preventing SSE field/event injection (response-splitting analog). Non-finite `retry` is ignored. **(Medium)**
- **The WebSocket adapter now enforces `maxRequestBytes`** (`ws/ws-node-adapter.ts`). Enabling WebSockets previously dropped the transport-level body cap, leaving `ctx.body.stream()` consumers uncapped. Body-size enforcement is extracted to `transport/body-limit.ts` and shared by both Node adapters so they can't drift. **(Medium)**
- **Static serving resolves symlinks** (`static/middleware.ts`). New `StaticOptions.symlinks` (default `'deny'`) realpath-resolves the final target and 403s if it escapes the root, closing the in-root-symlink-points-out escape. Set `'allow'` to opt out.
- **Rate limiter warns when defaulting to the in-process store** (dev-only), and `MultipartFile.filename` is documented as untrusted (traversal vector for naive disk writes).

### Added

- `StaticOptions.symlinks`, `SessionOptions.saveUninitialized`, session `MemoryStore` `maxEntries`.

## [0.0.4] - 2026-06-05

Published to npm from a tree that is not in git. It holds only part of the fixes
listed under 0.0.5. Use a later version.

## [0.0.3] - 2026-06-05

### Security

- JWKS URLs must be `https` (plain `http` only for localhost), must not point at private or link-local hosts, and are fetched without redirects and with a 5 second timeout. The JWKS cache holds at most 50 issuers.
- The default `rateLimit` key is `ctx.ip`, which respects `trustProxy`. It used to trust `X-Forwarded-For` from any client.
- Limits: 1000 query params in `ctx.query.parse()`, 1000 fields in `ctx.body.urlencoded()`, 150 cookies per request, 256 characters for an `Idempotency-Key`, and 1 MiB for a WebSocket message by default.
- Negative or non-integer `Content-Length` values no longer bypass the body limit.
- `ingenium.static` sends `X-Content-Type-Options: nosniff`.

### Changed

- Node 24 LTS is recommended. Node 20 is still the minimum.
- Successful route lookups no longer rebuild the list of allowed methods.

## [0.0.2] - 2026-06-05

### Security

- WebSocket routes accept an `origin` option that refuses cross-site connections.
- JWT: tokens need an `exp` claim by default (`requireExp`), and an HMAC algorithm paired with an asymmetric key throws `IngeniumJwtKeyAlgMismatchError`. The default algorithm with `jwksUrl` is RS256.
- CSRF: tokens can be bound to a session (`sessionBinding`), and the cookie is `Secure` by default.
- CORS: `origin: true` with `credentials: true` throws. `origin: true` never reflects the `null` origin. Function origins send `Vary: Origin`.
- `ingenium.static` checks the final file, after `index` and `extensions`, against the root and the dotfile policy.
- Idempotency: responses are not replayed between anonymous clients, and replays leave out sensitive headers.
- Session cookies are `Secure` by default in production.
- Multipart fields and files have no prototype. `problemDetails` hides unknown error messages in production. `trustProxy: true` warns in development. Duplicate slashes no longer skip prefixed middleware on unmatched paths.

## [0.0.1] - 2026-06-04

First release on npm. It contains everything listed under 0.1.0-alpha below,
plus the following.

### Added: developer experience

- **Typed route params from the path string.** `app.get('/users/:id', ctx => ctx.params)` now narrows `ctx.params` to `{ id: string }`. `ExtractParams<Path>` was already exported as a type utility; the verb overloads on `Router` and `IngeniumApp` now pass it through to the handler signature. Pure type-level — zero runtime cost.
- **`app.inject({ method, url, headers, body })`** — in-process test client returning `{ status, headers, body, json<T>() }`. Bypasses the socket and transport entirely. Mirrors Fastify's `inject()` DX. New exports: `InjectRequest`, `InjectResponse`.
- **`ctx.body.json()` parse cache.** Multiple consumers can now read the body without "already consumed" errors — an audit middleware can peek at the body and the handler can still parse it. Buffer-level cache, so different schemas across calls each validate cleanly against fresh-parsed JSON. `stream()` and `multipart()` remain terminal (opt out of the cache).
- **`app.route(path)` chainable verb builder.** Stack multiple verbs on the same path without retyping: `app.route('/users/:id').get(h).put(h).delete(h)`. Adds `.all(handler)` for GET/POST/PUT/PATCH/DELETE in one call. Available on both `IngeniumApp` and `Router`. Pure registration sugar — no per-request cost. New export: `RouteBuilder<P>`.
- **`ctx.cookies` first-class API.** `ctx.cookies.get(name)` / `.set(name, value, opts)` / `.clear(name)` / `.all()`. Lazy getter — apps that don't touch cookies pay zero per-request. Signed-cookie support via `{ signed: true }` with HMAC-SHA-256, `timingSafeEqual` verify, and key rotation (`cookieSecrets: ['new', 'old']` on the app options — first signs, all verify). Calling `{ signed: true }` without `cookieSecrets` configured throws `IngeniumError(500, 'COOKIE_SECRET_MISSING')`. RFC 6265 §4.1.1-compliant serialization including `Domain`, `Path`, `Expires`, `Max-Age`, `HttpOnly`, `Secure`, `SameSite`, `Priority`, `Partitioned`. New exports: `IngeniumCookies`, `CookieSetOptions`, `CookieGetOptions`.
- **Inline OpenAPI route options.** `app.get('/users/:id', { tags, summary, response, requestBody, deprecated, ... }, handler)` peels off well-known keys and forwards them to `app.describe(method, path, ...)` at registration time. Mixes freely with user-defined `app.declare(...)` keys in the same options object. `describe()` now merges shallowly rather than overwriting, so inline metadata + an explicit `app.describe()` call compose. Inline `response` / `requestBody` accept raw OpenAPI Schema only for now; Standard Schema / Zod validators throw at registration with a clear message — convert validators to JSON Schema or use precomputed schemas.
- **Plugin scoping.** `app.scope('/api/v2', s => s.use(authPlugin))` lets plugins decorate only a subtree. Compose-time resolution — the hot path is unchanged. Plugins now accept a `PluginTarget` (implemented by both `IngeniumApp` and `ScopedApp`). New exports: `ScopedApp`, `PluginTarget`. Limitation: decorators remain global in v1 (a `scope.decorate(...)` call emits a dev-mode warning explaining how to make the resolver path-aware).
- **Dev-mode footgun warnings**, all gated by `NODE_ENV !== 'production'` so V8 dead-code eliminates them in prod builds:
  - `IngeniumDoubleWriteWarning` — `ctx.json()` called after the response was already written.
  - `IngeniumTrustProxyWarning` — `ctx.ip` (or `ips`/`protocol`/`hostname`) read with `trustProxy: false` while the request carries `X-Forwarded-For`. Fires once per process.
  - `IngeniumResponseObjectWarning` — handler returned a fetch-style `Response` object. Fires once per process; the Response is ignored and the request falls through to 204.
  - `TypeError` thrown when `app.listen()` is called on an app that's already listening (instead of an unclear `EADDRINUSE`).

### Added: production hardening

- **Per-request timeout** (`ingenium({ requestTimeoutMs })`). New `IngeniumTimeoutError` (503). Late-write protection via per-context `_epoch` counter — orphaned-handler writes after a timeout are detected and discarded so the next request bound to the same pooled context isn't corrupted.
- **Hard request-body cap at the transport layer** (`ingenium({ maxRequestBytes })`, default 2 MiB). Wrapped via `createByteLimit` Transform on the source stream so the cap applies regardless of which `ctx.body.*` consumer reads — including `ctx.body.stream()`. Content-Length pre-check rejects oversized requests with 413 before acquiring a context. Wired into NodeAdapter, BunAdapter, Http2Adapter, and Http2cAdapter.
- **Asymmetric JWT (RS256/RS384/RS512, PS256/PS384/PS512, ES256/ES384/ES512)** + **JWKS support**. New `jwksUrl` / `jwksCacheMs` / `JwtKey` types. Algorithm-confusion attacks blocked at the allowlist. `'none'` rejected unconditionally — even if a caller adds it to `algorithms`. Built on `node:crypto` with zero new runtime deps. EC curves: P-256/P-384/P-521 (note: ES512 maps to curve P-521 per JOSE spec quirk). JWKS fetch coalesces concurrent requests into a single in-flight promise.
- **Express compat shims are real Node streams.** `req` is a `Readable` and `res` a `Writable`, so `body-parser`, `multer`, `compression` and `express-session` work through `expressCompat`. The `allowKnownBroken` option is accepted and ignored.
- **Header injection guard**. `ctx.set(name, value)` rejects values containing `\r` or `\n` immediately with `IngeniumHeaderInjectionError` (500, code `HEADER_INJECTION`) — same for header names.
- **`ctx.json()` safety on circular refs / BigInt / unserializable values**. Throws `IngeniumUnserializableError` (500, code `UNSERIALIZABLE_RESPONSE`) with a structural reason instead of letting `JSON.stringify`'s `TypeError` bubble up as a generic 500. New `safeJsonStringify(value, opts?)` helper exported for lenient mode (handles circular refs as `[Circular]`, BigInt as JSON string).
- **Idempotency-Key — skip caching 5xx by default**. `IdempotencyOptions.cacheable: (status) => boolean` (default `(s) => s >= 200 && s < 500`). Transient 500s no longer get replayed for the entire TTL; the in-flight promise resolves with `null` on uncacheable status so concurrent waiters fall through to a fresh handler run.
- New error classes: `IngeniumTimeoutError`, `IngeniumHeaderInjectionError`, `IngeniumUnserializableError`. New helper exports: `safeJsonStringify`, `fetchJwks`, `clearJwksCache`. New types: `JwtKey`.

### Changed

- `TransportHooks.maxRequestBytes` is a new optional field; the framework's `app.listen()` always populates it (default 2 MiB). Consumers normalize `undefined` to `Number.POSITIVE_INFINITY` for backward compat with adapters that predate the hook (`WsNodeAdapter`).
- `jwtMiddleware` no longer throws at construction for `RS256`/`ES256`/etc. — those are now first-class. It still rejects `algorithms: ['none']` at construction.

### Added: CSRF protection and guides

- **CSRF protection.** Native `ingenium.csrf(opts)` middleware (also exported as
  `csrfMiddleware`). Two storage modes:
  - `'cookie'` (default): double-submit cookie pattern with HMAC-SHA-256
    signing. Token written to a non-`HttpOnly` cookie on safe requests; client
    must echo via `X-CSRF-Token` (or `X-XSRF-Token` / `?_csrf=`) on unsafe
    requests. Verified with `crypto.timingSafeEqual`. Secret rotation supported.
  - `'session'`: synchronizer pattern. Token stored on `ctx.session.csrfToken`,
    requires `sessionMiddleware` to run first.
  - Failures throw `IngeniumCsrfError` (HTTP 403, code `CSRF_FAILED`).
  - Token exposed via `ctx.csrfToken()` and `ctx.state.csrfToken` for embedding
    in HTML forms.
  - 23 unit tests across both modes, including timing-safe compare and rotation.

- **`docs/api/csrf.md`** — full CSRF reference (storage modes, options,
  failure mode, rotation, skip patterns, what CSRF does NOT replace).
- **`docs/deployment.md`** — production deployment guide (nginx, Caddy, CDN,
  Docker, k8s, env vars, graceful shutdown, observability, HTTPS, process
  managers, pre-flight checklist).
- **`CODE_OF_CONDUCT.md`** — Contributor Covenant v2.1 reference.

### Changed

- Renamed `makeRexFactory` → `makeIngeniumFactory` and `rexCore` → `ingeniumCore`
  (caught by post-rename sweep — the word-boundary script missed
  mid-camelCase tokens).

### Fixed

- **Middleware now runs on trie misses.** `app.use(ingenium.static(...))` and
  `app.use(corsMw)` patterns work correctly: when no route matches, a
  fallback chain composed of global + path-matching scoped middleware runs
  before the 404/405 surfaces. Previously a request to an unregistered
  path 404'd before any middleware fired.

## [0.1.0-alpha] - 2026-05-12

First publishable alpha. Locks the core surface described in `API.md` and adds
the production-grade middleware required for non-trivial deployments.

### Added

- **App + Router.** `ingenium()` factory, `IngeniumApp`, mountable `Router` with prefix
  composition, lazy middleware composition with a dirty-bit recompose, and
  `app.compose()` pre-warm.
- **Routing.** Radix-trie router with deterministic precedence
  (static > `:param` > `*wildcard`), optional params (`:id?`), wildcard tails
  (`*path`), typed param extraction via `ExtractParams<Path>`.
- **Context + body.** Pooled `IngeniumContext`, lazy `URLSearchParams`, lazy
  `IngeniumBody` parsers (`json`, `text`, `urlencoded`, `buffer`, `stream`,
  `multipart`). Body-parser default limit is **100,000 bytes** (matches
  Express's `body-parser` default).
- **Multipart.** Native `IngeniumBody.multipart()` for `multipart/form-data` with
  per-file / per-field caps and an allow-list for MIME prefixes.
- **Validation.** First-class
  [Standard Schema v1](https://standardschema.dev) detection in
  `IngeniumBody.json(schema)`, with fallbacks for Zod's `safeParse` and any
  `{ parse(input): T }` validator. Issues normalized into a
  `IngeniumValidationError` with a `fields` map.
- **Response helpers.** `ctx.json/text/html/send/redirect/stream` plus
  return-value reflection (object → JSON, string → text/html, `Buffer` →
  octet-stream, `Readable` → stream, `undefined` → 204).
- **Errors.** `IngeniumError` hierarchy
  (`IngeniumNotFoundError`, `IngeniumUnauthorizedError`, `IngeniumMethodNotAllowedError`,
  `IngeniumPayloadTooLargeError`, `IngeniumValidationError`, `IngeniumBadRequestError`)
  and an `app.onError(handler)` boundary that re-throws to delegate.
- **Plugins.** `app.register(plugin, opts?)`, lifecycle hooks (`onRoute`,
  `onCompose`, `onRequest`, `onResponse`, `onError`), `app.decorate(name, fn)`
  (lazy) and `app.decorateRequest(name, fn)` (eager). Hot path
  short-circuits when no plugins are registered.
- **Middleware (built-ins).**
  - `ingenium.json(opts?)` / `ingenium.urlencoded(opts?)` — Express-compat no-ops
    (parsing remains lazy via `ctx.body.*`).
  - `ingenium.static(root, opts?)` — ETag, conditional GET, range requests, MIME
    detection, `index` / `extensions` / `dotfiles` / `maxAge` (ms).
  - `ingenium.cors(opts?)` — simple + preflight CORS with origin allowlist /
    regex / function, `Vary: Origin`, credentials guard against `*`.
  - `sessionMiddleware` — HMAC-signed cookie sessions, key rotation,
    `regenerate()`, pluggable store (default in-process), rolling TTL.
  - `rateLimit` — fixed-window limiter with `X-RateLimit-*` headers,
    `Retry-After`, pluggable store.
  - `sse(ctx)` + `startKeepAlive` — Server-Sent Events stream helper.
- **Transports.**
  - `NodeAdapter` (default) — `node:http`, socket tracking for graceful
    close.
  - `Http2Adapter` — `h2` over TLS with optional ALPN HTTP/1.1 fallback.
  - `Http2cAdapter` — `h2c` cleartext for local / behind-proxy use.
  - `BunAdapter` (`ingenium-bun`) — `Bun.serve()` with WinterCG ↔
    `node:stream` body bridge.
  - `WsNodeAdapter` (`ingenium/ws`) — opt-in WebSocket support via the
    optional `ws` peer dep, exposed through `enableWebSockets(app)`.
- **Trust-proxy.** `IngeniumAppOptions.trustProxy` mirroring Express's
  `app.set('trust proxy', ...)` semantics — booleans, hop counts, CIDRs,
  keywords (`loopback`, `linklocal`, `uniquelocal`), or a custom predicate.
  `ctx.ip`, `ctx.ips`, `ctx.protocol`, `ctx.hostname`, `ctx.secure` are
  populated from `X-Forwarded-*` according to the policy.
- **Graceful shutdown.** `gracefulShutdown(server, opts?)` wires SIGTERM /
  SIGINT to drain the server, run a user `onShutdown` hook, and force-close
  idle keep-alive sockets after `gracefulTimeoutMs` (default 10 s, matching
  Kubernetes' default `terminationGracePeriodSeconds` headroom).
- **Express compat shim** (`ingenium-compat`). `expressCompat(mw)`
  proxies pure-function `(req, res, next)` middleware (cors, helmet,
  morgan, compression). Documented incompatibilities in
  `docs/migration-guide.md`.
- **CLI** (`ingenium-cli`). `ingenium new <name> [--bun|--minimal|--force]`
  scaffolds a project. `ingenium routes` is reserved for v0.2.
- **CI.** GitHub Actions matrix on Node 20 / 22 / 24 across Ubuntu and
  Windows; typecheck + Vitest run on every push.
- **Architecture decision records.** `docs/adr/0001`–`0005` covering the
  radix-trie router, lazy composition with the dirty bit, return-value
  reflection, the context pool, and the compat-shim scope.

### Changed

- Body-parser default limit standardized to 100,000 bytes for `json` /
  `text` / `urlencoded` / `buffer` (was previously documented as 1 MiB
  for `buffer` — see `packages/ingenium/src/context/body.ts`).

### Deprecated

- Nothing yet.

### Removed

- Nothing yet.

### Fixed

- N/A — first public alpha.

### Security

- `sessionMiddleware` uses HMAC-SHA-256, `timingSafeEqual` verification,
  and 144-bit random ids. Tampered cookies silently issue a fresh session
  (no error response) so this surface is not an oracle.
- `ingenium.cors` rejects `credentials: true` combined with `origin: '*'` at
  construction time per the Fetch spec.
- `ingenium.static` resolves paths under `root` and rejects traversal; the
  `dotfiles` policy defaults to `'ignore'`.
- Default rate-limit `keyGenerator` reads `X-Forwarded-For` directly —
  see the JSDoc warning. Production deployments behind a proxy must
  configure `trustProxy` or supply a custom `keyGenerator`.

[Unreleased]: https://github.com/IngeniumFramework/Ingenium/commits/main
[0.0.8]: https://www.npmjs.com/package/ingenium/v/0.0.8
[0.0.7]: https://www.npmjs.com/package/ingenium/v/0.0.7
[0.0.6]: https://www.npmjs.com/package/ingenium/v/0.0.6
