# `ingenium-compat`

Shim that lets Express-style `(req, res, next)` middleware run inside an Ingenium chain. Lives in [`packages/ingenium-compat`](../../packages/ingenium-compat).

## Install

```sh
npm install ingenium ingenium-compat
# plus whatever Express middleware you actually want:
npm install cors helmet cookie-parser
```

## API

```ts
import { expressCompat } from 'ingenium-compat'

function expressCompat(middleware: ExpressMiddleware): IngeniumMiddleware

type ExpressMiddleware = (req: any, res: any, next: (err?: unknown) => void) => unknown
```

`req` and `res` are typed as `any` on purpose — the shim objects do not implement the full `Request`/`Response` surface, and `any` lets cors/helmet/morgan/etc. accept them at the call site without `as never` gymnastics.

## Usage

```ts
import { ingenium } from 'ingenium'
import { expressCompat } from 'ingenium-compat'
import cors from 'cors'
import helmet from 'helmet'
import cookieParser from 'cookie-parser'

const app = ingenium()
app.use(expressCompat(cors({ origin: 'https://app.example.com' })))
app.use(expressCompat(helmet()))
app.use(expressCompat(cookieParser()))
```

## Security: mount guards on a prefix

A wrapped middleware sees `req.path`, `req.url` and `req.originalUrl` as the client sent them. The router is more forgiving: it serves `//admin/secret` as the route `/admin/secret`. A wrapped guard that decides by reading the path, such as `if (req.path.startsWith('/admin'))`, therefore refuses `/admin/secret` and lets `//admin/secret` through to the same handler.

Mount the guard on the prefix, which the framework matches in every spelling (empty segments, percent-escapes, dot segments, letter case):

```ts
app.use('/admin', expressCompat(requireLogin))
```

See [Security: a guard that reads the path](../express-middleware-support.md#security-a-guard-that-reads-the-path) for the details and the test that pins both halves.

## Behavior

The shim wraps a `(req, res, next)` middleware so it can run inside an Ingenium middleware chain. The `req`/`res` passed to the middleware are **real Node streams** (`req` extends `stream.Readable`, `res` extends `stream.Writable`/`EventEmitter`) wired to the `IngeniumContext`:

- `req` streams the request body lazily — the underlying stream is only claimed when the middleware reads it, so body-reading middleware (`body-parser`, `multer`) work and header-only middleware pay nothing.
- `res` proxies header/status **live** to the context. A body the middleware writes itself is collected up to 1 MiB and streamed beyond that. Response-transforming middleware that patch `res.write`/`res.end` (`compression`, `express-session`) work.
- Control flow:
  - If the middleware writes the response (`res.json/send/end`), the Ingenium chain is short-circuited.
  - If it calls `next()`, the downstream chain runs. When the middleware patched `res.write`/`res.end`, the downstream response is replayed through `res` so the patch takes effect; otherwise the downstream response is left untouched (fast path).
  - If it calls `next(err)`, throws, or returns a promise that rejects, the wrapper rejects to the global `onError` boundary. Errors made by `http-errors` with a 4xx status, such as those of `body-parser`, become an `IngeniumError` with that status; so does a 5xx other than 500 (the 503 of `connect-timeout`), without its message. The original is in `err.cause`.
  - If the handler throws, the middleware still gets to finish before the error goes on: `express-session` saves the session and sets its cookie, `response-time` adds its header.
- What a middleware adds to `req` (`req.user`, `req.body`, `req.session`, …) lives in `ctx.state` and is shared with it, in both directions. `ctx.state.session.regenerate(cb)` and Passport's `ctx.state.login(user, cb)` work in a handler.
- `req.params` is a copy of `ctx.params`, for middleware in front of a route.
- `req.query` is parsed when a middleware first reads it, once per request. More than 1,000 parameters fail the request with a 400 at that point.
- On a route with a `response` schema, `res.json()` and `res.send(object)` of a wrapped handler go through the schema exactly as `ctx.json()` does.
- A middleware that ends the response and then still calls `next()` has its own answer sent; the rest of the chain does not run. In development you get an `IngeniumCompatWarning`.
- Changes to `req.method`, `req.url`, `req.query`, `req.params` and `req.headers` are **not** carried over. Middleware that works by rewriting them, such as `method-override`, `hpp` or `express-mongo-sanitize`, has no effect on Ingenium handlers. In development you get an `IngeniumCompatWarning`.
- A path given to `app.use(path, expressCompat(mw))` is **not** stripped from `req.url`.
- An error reply, and the 404 for a request no route answers, are written after every middleware has returned. A wrapped `compression` does not compress them, and a wrapped logger records no status for them.
- `expressCompat()` throws for an Express error-handling middleware, `(err, req, res, next)`, and for anything that is not a single function. Use `app.onError` for the former.
- Once the request is over the shims are disconnected, so middleware that is still running cannot touch a later request.

## Which middleware works

See the [Express middleware support table](../express-middleware-support.md): 26 packages, each with the version tested and one of three results.

- **Works**: `cors`, `helmet`, `body-parser` (and `express.json()` and friends), `cookie-parser`, `multer`, `express-fileupload`, `express-rate-limit`, `express-slow-down`, `serve-favicon`, `response-time`, `connect-timeout`, `vhost`, `passport`, `passport-local`, `passport-jwt`.
- **Works, with a caveat** that the table states: `express-session`, `cookie-session`, `compression`, `morgan`, `pino-http`, `express-validator`, `serve-static` (and `express.static()`), `http-proxy-middleware`.
- **Not supported**: `method-override`, and error-handling middleware such as `errorhandler`.

Every row is backed by a test in [`packages/ingenium-compat/test/differential/`](../../packages/ingenium-compat/test/differential) that runs the same middleware stack under Express and under the shim, on real sockets, and compares status, headers and body. A caveat is pinned by a test of its own.

For how the shim works and its other limits, see [`packages/ingenium-compat/COMPATIBILITY.md`](../../packages/ingenium-compat/COMPATIBILITY.md).

## When to use the shim vs a native equivalent

Reach for the shim when there's an established Express middleware whose feature set you'd rather not reimplement, or when migrating an existing app incrementally. Reach for the native API when starting fresh:

- You want lazy body parsing (`ctx.body.json()` instead of `body-parser`).
- You want a typed `ctx.session` with secret rotation (native `sessionMiddleware`).
- You want streaming/multipart with bounded memory (native `ctx.body.multipart()`, or `ctx.body.stream()` for large uploads).

Performance-wise the shim is opt-in and localized — the cost is paid only on requests that pass through a wrapped middleware, and the core fast paths are untouched. Header-only middleware stay close to free (live header proxy + lazy body); body-transforming middleware land at roughly Express cost. Native middleware avoids the shim entirely.
