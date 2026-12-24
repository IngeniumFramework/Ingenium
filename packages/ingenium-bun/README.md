# ingenium-bun

A `Bun.serve()` transport adapter for [Ingenium](../ingenium). Lets you
run an Ingenium app on the Bun runtime instead of `node:http`, with the
same handler surface and the same per-request `IngeniumContext`.

Requires the Bun runtime (`>=1.1.0`). `BunAdapter.listen()` throws if invoked
under Node — run your server with `bun`, not `node`. `ingenium` is a peer
dependency; upgrade both together, because the adapter relies on the core for
its body limit.

## Install

```sh
bun add ingenium ingenium-bun
```

## Use

```ts
import { ingenium } from 'ingenium'
import { BunAdapter } from 'ingenium-bun'

const app = ingenium({ transport: new BunAdapter() })

app.get('/', () => ({ hello: 'world' }))
app.get('/users/:id', (ctx) => ({ id: ctx.params.id }))

await app.listen(3000)
```

Run with:

```sh
bun run server.ts
```

## Options

`new BunAdapter({ idleTimeoutSeconds: 60 })` closes connections that see no
traffic for that long (0 to 255, default 120, `0` disables). Bun's own default is
10 seconds, which would also cut off any handler that takes longer to answer.
Event streams are exempt while they are open.

`server.close()` refuses new connections and waits for requests in flight.
Connections without a request, such as a browser preconnect, are closed. With
`gracefulTimeoutMs` the remaining connections are closed after that time.

Known limit: on Linux, Bun 1.5 keeps a connection that never sent a request open after `close()` has resolved, until its client leaves, the idle timeout ends it or the process exits. `close()` itself does not wait for it.

## How it works

`BunAdapter` implements the framework's `Transport` interface. The app drives it
through `TransportHooks` (`acquire` / `dispatch` / `release`), the same contract
the built-in `NodeAdapter` uses, so the core dispatch path is identical to
running on `node:http`. On each request, the adapter:

1. **Pre-checks the request body size.** If `hooks.maxRequestBytes` is finite and
   the request declares a `Content-Length` over the cap, it returns `413` with
   `{ error, code: 'PAYLOAD_TOO_LARGE' }` *before* acquiring a context or
   bridging the body. For bodies of unknown length `ctx.body` counts the bytes
   as they are read and fails with the same error.
2. Acquires a pooled `IngeniumContext` from the framework (`hooks.acquire()`).
3. Populates it from the WinterCG `Request` (method, url, path, rawQuery,
   headers, and a lazy body bridge — the body is only consumed if your
   handler calls `ctx.body.*`). `ctx.remoteAddress` comes from Bun's
   `server.requestIP()`.
4. Awaits dispatch (`hooks.dispatch(ctx)`).
5. Builds a `Response` from the context's status, headers, and body kind.
   Streamed bodies are converted from a `node:stream` `Readable` back to a
   WinterCG `ReadableStream`. If the source fails before its first byte, the
   client gets a 500; later failures cut the connection. `HEAD` requests and
   `204`/`304` responses have no body.
6. Releases the context back to the pool (`hooks.release(ctx)`).

## Known limitations

- When a handler does not read the request body, or the body is over the limit,
  Bun keeps receiving the rest and throws it away until the idle timeout. There is
  no limit on its size. Without a proxy that limits request bodies, keep
  `idleTimeoutSeconds` low and not `0`.
- Handlers that rely on Node-only stream APIs (e.g. `.unshift`, raw socket
  access, `IncomingMessage` quirks) may behave differently under Bun.
- `req.body` is exposed as a Node `Readable` for compatibility with the rest
  of Ingenium, but the underlying source is a WinterCG stream — performance
  characteristics differ slightly from the `node:http` transport.
- Trailers and HTTP/2 push are not supported (Bun limitation).
