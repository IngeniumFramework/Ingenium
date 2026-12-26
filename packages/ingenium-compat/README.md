# ingenium-compat

Express middleware compatibility shim for [Ingenium](../ingenium). Wrap an
Express-style `(req, res, next)` middleware with `expressCompat()` and run it
inside an Ingenium middleware chain.

The shims are **real Node streams** — `req` extends `stream.Readable`, `res`
extends `stream.Writable` — wired directly to the `IngeniumContext`. That makes
most Express middleware a genuine drop-in: body-reading and response-transforming
middleware work end-to-end.

## Install

```sh
npm add ingenium ingenium-compat
```

## Use

```ts
import { ingenium } from 'ingenium'
import { expressCompat } from 'ingenium-compat'
import helmet from 'helmet'
import cors from 'cors'

const app = ingenium()

app.use(expressCompat(helmet()))
app.use(expressCompat(cors()))

app.get('/', () => ({ ok: true }))

await app.listen(3000)
```

`expressCompat(mw)` returns an `IngeniumMiddleware`. The cost is opt-in and
localized — only requests that pass through a wrapped middleware pay for it;
native handlers and native middleware run at full speed.

## Supported middleware

The [support table](https://github.com/IngeniumFramework/Ingenium/blob/main/docs/express-middleware-support.md)
lists 26 packages with the version tested and one of three results: works,
works with a caveat, or not supported. Each row is backed by a test that runs
the same middleware under Express and under the shim and compares the replies.

In short: `cors`, `helmet`, `body-parser`, `cookie-parser`, `multer`,
`express-fileupload`, `express-rate-limit`, `express-slow-down`, `serve-favicon`,
`response-time`, `connect-timeout`, `vhost`, `passport`, `passport-local` and
`passport-jwt` work. `express-session`, `cookie-session`, `compression`, `morgan`,
`pino-http`, `express-validator`, `serve-static` and `http-proxy-middleware` work
with a caveat that the table states. `method-override` and error-handling
middleware such as `errorhandler` are not supported.

## Errors

`next(err)`, a throw and a rejected promise all reach `app.onError`. A 4xx error made
by `http-errors`, which `body-parser` and others use, arrives as an `IngeniumError`
with the same status. So does a 5xx other than 500 (the 503 of `connect-timeout`),
with the standard reason phrase in place of its message. The original error is in
`err.cause`.

An Express error-handling middleware, `(err, req, res, next)`, cannot be wrapped:
`expressCompat()` throws when it is given one. Use `app.onError`.

## When a request ends early

An Express middleware can end a request while the Ingenium handler behind it is still
running, for example because the client aborted an upload. The client then gets the
response of the middleware. Whatever the handler writes later is dropped. The
handler itself is not cancelled, as with `requestTimeoutMs`.

## What does not carry over

Properties a middleware adds to `req` (`req.user`, `req.body`, `req.session`) live
in `ctx.state`, and are shared with it: `ctx.state.session.regenerate()` and
`ctx.state.login(user, cb)` in a handler work as `req.session.regenerate()` and
`req.login()` do under Express. Changes to `req.method`, `req.url`, `req.query`,
`req.params` and `req.headers` are not carried over: Ingenium handlers read those
from `ctx`, which keeps what the client sent. A middleware that sanitizes by
deleting keys from `req.query`, or `method-override`, therefore runs without an
error and has no effect. Do that work in an Ingenium middleware. Outside production
the first such change emits an `IngeniumCompatWarning`.

A path given to `app.use(path, expressCompat(mw))` is not stripped from `req.url`,
as Express would do.

See [`COMPATIBILITY.md`](./COMPATIBILITY.md) for the other limits and how the shim
works.

## Exports

| Export | Kind | Purpose |
| --- | --- | --- |
| `expressCompat(mw, opts?)` | function | Wrap an Express `(req, res, next)` middleware as an `IngeniumMiddleware`. |
| `ExpressMiddleware` | type | The Express-style middleware signature it accepts. |
| `ExpressCompatOptions` | type | Options bag (see below). |
| `createReqShim` / `IngeniumReqShim` | function / class | The `Readable` request shim wired to the context (advanced/testing use). |
| `createResShim` / `IngeniumResShim` | function / class | The `Writable` response shim wired to the context. |
| `syncReqStateBack` | function | Move what a middleware added to `req` into `ctx.state`. |

`ExpressCompatOptions` currently only carries `allowKnownBroken?: boolean`, which
is **deprecated and ignored** — the shims are now real Node streams, so the
middleware that used to be "known broken" (body-parser, multer, compression,
express-session, …) work through `expressCompat`. The flag is kept only so older
call sites keep compiling.

## License

MIT
