# Express Middleware Compatibility

`ingenium-compat` lets you wrap Express-style `(req, res, next)` middleware
with `expressCompat()` and run it inside an Ingenium middleware chain.

As of this release the shims are **real Node streams** — `req` extends
`stream.Readable`, `res` extends `stream.Writable` (and is therefore a real
`EventEmitter`) — wired directly to the `IngeniumContext`. That makes Express
middleware a genuine drop-in: the body-reading and response-transforming
middleware that previously could not work now work end-to-end, verified in
`packages/ingenium-compat/test/e2e.test.ts`.

## Status legend

- **Supported** — works end-to-end.
- **Partial** — works for the common path but has at least one gap callers
  should know about.

## Matrix

| Middleware            | Status      | Notes |
|-----------------------|-------------|-------|
| `cors`                | Supported   | Simple requests + OPTIONS preflight both verified. |
| `helmet`              | Supported   | All default headers (X-Content-Type-Options, X-Frame-Options, CSP, HSTS, etc.) land on the response. |
| `cookie-parser`       | Supported   | `req.cookies` is mirrored back into `ctx.state.cookies` for downstream Ingenium middleware. |
| `morgan`              | Supported   | End-of-request tokens (`:status`, `:res[…]`, `:response-time`) work — the `res` shim emits `finish`, so `on-finished` fires. A request that ends in an error is logged with status `-`, because the final status is decided later, by `onError`. |
| `express-rate-limit`  | Supported   | `req.ip` is populated from the context, so no custom `keyGenerator` is needed. 429 + `RateLimit-*` headers verified. |
| `compression`         | Supported   | Patches `res.write`/`res.end` to interpose a gzip stream. The wrapper detects the patch and replays the downstream response through `res`, so the body is actually gzipped and `Content-Encoding: gzip` is set. Streams and server-sent events are passed on as they are written. |
| `body-parser`         | Supported   | Reads the real request stream (`req.on('data')`/`req.on('end')`). `req.body` is mirrored into `ctx.state.body`. Malformed JSON is a 400 and a body over the limit a 413; the original error is in `err.cause`. (You can still prefer `await ctx.body.json()` — it's native and slightly cheaper.) |
| `passport.initialize` | Supported   | Runs and propagates `req._passport` to `ctx.state`. |
| `passport.authenticate` | Partial   | The response surface it needs (`res.redirect`, header/cookie writes) now exists. Strategies that also require a persisted session need a session store (`express-session` via compat, or Ingenium-native `sessionMiddleware`). Test your specific strategy. |
| `express-session`     | Supported   | Writes `Set-Cookie` via `on-headers` and saves on `res.end`; both fire through the real Writable shim. Verified that `connect.sid` is set. |
| `multer`              | Supported   | `req.pipe(busboy)` works against the real Readable. `req.file`/`req.files` are mirrored into `ctx.state`. (Native alternative: `await ctx.body.multipart()`.) |
| `serve-static`        | Supported   | Files are streamed. (Native alternative: `ingenium.static()`.) |

## How it works

`expressCompat(mw)` returns an Ingenium middleware that, per request:

1. Builds an `IngeniumReqShim` (a `Readable`) and an `IngeniumResShim`
   (a `Writable`) over the `IngeniumContext`.
   - **Headers and status are proxied live** to the context, so header-only
     middleware (`cors`, `helmet`) that just `setHeader` and call `next()` land
     their changes with no body round-trip.
   - **The request body is lazy** — the underlying request stream is only
     claimed when the middleware actually reads it. Header-only middleware pay
     nothing for the body.
2. Runs the middleware. Then:
   - If it **wrote the response** (`res.json/send/end`), the response is
     flushed to the context and the chain stops.
   - If it called **`next()`**, the Ingenium downstream chain runs. If the
     middleware **patched `res.write`/`res.end`** (the compression /
     express-session pattern), the downstream response is replayed through
     `res` so the patch takes effect; otherwise the downstream response is left
     untouched (fast path) and a synthetic `finish` is emitted for observers
     like `morgan`.
   - If it called **`next(err)`** or threw, the wrapper rejects so the error
     reaches the global `onError` boundary.
3. Mirrors `req.*` mutations (`req.user`, `req.body`, `req.cookies`,
   `req._passport`, …) back into `ctx.state` before the downstream chain reads
   them. The request line, the query and the headers are not mirrored; see
   [Limits](#limits).

## Limits

- **Endless responses.** A response that the middleware writes itself is collected and
  sent when it ends, or streamed from 1 MiB on. An Express middleware that sends its
  own small, never-ending event stream does not work. Use `ingenium.sse()`.
- **`res.flushHeaders()`** does not exist.
- **After the request.** Once a request has ended, its `req` and `res` are
  disconnected, and what the middleware or the handler does with them is dropped.
- **State keys** that share a name with something on the request, such as `ip`,
  `headers` or `query`, are not copied onto `req`.
- **Rewriting the request.** `req.method`, `req.url`, `req.query` and `req.headers` are
  copies. A middleware that changes them changes only its own `req`: Ingenium handlers
  still read what the client sent from `ctx`, and so does every later `expressCompat()`
  call, which builds a new `req`. This breaks middleware whose whole job is the
  rewrite, for example a sanitizer that deletes keys from `req.query`
  (`express-mongo-sanitize`, `hpp`), `method-override`, or a URL rewriter. They run
  without an error and protect nothing. Do the rewrite or the check in an Ingenium
  middleware instead. Outside production, the first such change to each of the four
  emits an `IngeniumCompatWarning`.

  `req.body` is not affected in the same way. It is `ctx.state.body`, so a middleware
  that cleans it in place or replaces it changes what later middleware and handlers
  read there. A handler that calls `ctx.body.json()` parses the original bytes again.

## Performance

The compat cost is **opt-in and localized** — it is paid only on requests that
pass through a wrapped middleware. The core ingenium fast paths (O(k) trie
routing, compile-time middleware composition, pooled context) are untouched, so
native handlers and native middleware run at full speed. For a wrapped
middleware the overhead is roughly what Express itself pays for that middleware;
header-only middleware stay close to free thanks to the live header proxy and
lazy body.

## Native alternatives

Several of the supported middleware have Ingenium-native equivalents that are
integrated more tightly and avoid the shim entirely. Prefer them when starting
fresh:

- Body parsing → `await ctx.body.json()` / `ctx.body.urlencoded()` /
  `ctx.body.text()` / `ctx.body.buffer()` / `ctx.body.multipart()`
- Sessions → `sessionMiddleware` from `ingenium`
- CORS / CSRF / rate limiting / static files → the native middleware exported from
  `ingenium`
- API keys / JWT → [`ingenium-auth`](https://www.npmjs.com/package/ingenium-auth)

## Running the suite

```
npm test -- packages/ingenium-compat/test/e2e.test.ts
```

The suite boots a fresh `IngeniumApp` on `app.listen(0)` per describe block,
issues real HTTP requests, and tears down with
`server.close({ gracefulTimeoutMs: 100 })`.
