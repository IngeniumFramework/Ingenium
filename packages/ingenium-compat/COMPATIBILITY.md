# Express Middleware Compatibility

`ingenium-compat` lets you wrap Express-style `(req, res, next)` middleware
with `expressCompat()` and run it inside an Ingenium middleware chain.

The shims are **real Node streams**: `req` extends `stream.Readable`, `res`
extends `stream.Writable` (and is therefore a real `EventEmitter`), wired
directly to the `IngeniumContext`. Body-reading and response-transforming
middleware work end to end.

## Which middleware works

See the [support table](../../docs/express-middleware-support.md). It has one
row per package and version tested (26 packages, among them `cors`, `helmet`,
`body-parser`, `express-session`, `compression`, `morgan`, `multer`,
`express-rate-limit`, `serve-static`, `http-proxy-middleware` and Passport),
and says for each whether it works, works with a caveat, or is not supported.

The table is not kept by hand against this file. Every row is backed by a test
in [`test/differential/`](./test/differential) that mounts the same middleware
on a real Express app and on Ingenium through the shim, sends both the same
requests and compares the replies. `test/support-table.test.ts` fails when the
table names a version that is not installed or a test that no longer exists.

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
     untouched (fast path). If something is listening for the end of the
     response (`morgan`, `pino-http`), `res` is ended for it as a real stream
     ends, with the status, the headers and the `Content-Length` of the
     response that native code wrote.
   - If it called **`next(err)`** or threw, the wrapper rejects so the error
     reaches the global `onError` boundary.
3. Moves what the middleware added to `req` (`req.user`, `req.body`,
   `req.cookies`, `req._passport`, …) into `ctx.state` before the downstream
   chain reads it. From then on `req.user` and `ctx.state.user` are the same
   slot: `req` has an accessor that reads and writes `ctx.state`. That is what
   lets `express-session` assign a regenerated session to the `req` it kept
   from the start of the request, and have every later middleware and the
   handler see it. The request line, the query, the route params and the
   headers are not shared; see [Limits](#limits).
4. If the handler **threw**, lets the middleware finish before the error is
   passed on: a transformer gets its `res.end()` (without a body), a middleware
   that hooks the header commit gets its commit. `express-session` saves the
   session and sets its cookie; `response-time` adds its header. Meanwhile
   `res.statusCode` is the status the error is answered with by default.

## Limits

- **Paths are not normalised for the middleware.** `req.path` and `req.url` are what
  the client sent, while the router serves `//admin/secret` as `/admin/secret`. A
  guard that decides by reading the path can be walked around. Mount it on a prefix,
  `app.use('/admin', expressCompat(guard))`, which the framework matches in every
  spelling. See the security note in the
  [support table](../../docs/express-middleware-support.md#security-a-guard-that-reads-the-path).
- **`req.query`** is parsed on first use and holds at most 1,000 parameters; a query
  with more fails the request with a 400 when a middleware reads it, and the handler
  does not run.
- **`next()` after `res.end()`.** The middleware's own response is sent and the rest
  of the chain does not run.
- **Endless responses.** A response that the middleware writes itself is collected and
  sent when it ends, or streamed from 1 MiB on. An Express middleware that sends its
  own small, never-ending event stream does not work. Use `ingenium.sse()`.
- **`res.flushHeaders()`** does not exist. Neither do `res.cookie`, `res.locals`,
  `res.render`, `res.sendFile`, `res.format`, `req.get`, `req.accepts` or `req.is`:
  the shim has the part of Express's surface that published middleware uses, not
  all of it.
- **Replies the error boundary writes.** An error reply, and the 404 or 405 for a
  request no route answers, are written after every middleware has returned. A
  wrapped `compression` does not compress them, and a wrapped logger is told the
  connection closed and prints no status.
- **`res.type()`** knows the shorthands `html`, `text`, `txt`, `css`, `js`, `json` and
  `xml`. Any other extension (`res.type('png')`) gives `application/octet-stream`,
  where Express looks it up in a MIME table. Pass the full type.
- **Mount paths.** `app.use('/assets', expressCompat(mw))` does not strip `/assets`
  from `req.url`, and `req.baseUrl` is always empty. `serve-static` mounted this
  way finds nothing; strip the prefix in a wrapper, or use `ingenium.static()`.
- **Error-handling middleware**, `(err, req, res, next)`, is refused when it is
  wrapped. Use `app.onError`.
- **After the request.** Once a request has ended, its `req` and `res` are
  disconnected, and what the middleware or the handler does with them is dropped.
- **State keys** that share a name with something on the request, such as `ip`,
  `headers`, `query` or `params`, do not appear on `req`.
- **`session.destroy()`** of `express-session` deletes `req.session`. `ctx.state.session`
  keeps the destroyed object until the request is over. It is not stored again.
- **Rewriting the request.** `req.method`, `req.url`, `req.query`, `req.params` and
  `req.headers` are copies. A middleware that changes them changes only its own `req`: Ingenium handlers
  still read what the client sent from `ctx`, and so does every later `expressCompat()`
  call, which builds a new `req`. This breaks middleware whose whole job is the
  rewrite, for example a sanitizer that deletes keys from `req.query`
  (`express-mongo-sanitize`, `hpp`), `method-override`, or a URL rewriter. They run
  without an error and protect nothing. Do the rewrite or the check in an Ingenium
  middleware instead. Outside production, the first such change to each of the five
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
npx vitest run packages/ingenium-compat
```

Every test boots its servers on port 0 and sends real HTTP requests. The tests
in `test/differential/` boot two: Express and Ingenium.
