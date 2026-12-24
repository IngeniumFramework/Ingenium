# Transports

A transport binds the Ingenium dispatch loop to a concrete server runtime — `node:http`, Bun's `Bun.serve()`, `node:http2`, or anything else that produces a request and accepts a response. The default is `NodeAdapter`; override via `ingenium({ transport: ... })`.

## `Transport` interface

```ts
interface Transport {
  attach(hooks: TransportHooks): void
  listen(port: number, host?: string): Promise<ListeningServer>
}
```

`attach` is called once by `app.listen()` to wire framework-side hooks. `listen` binds a port and starts accepting requests.

## `TransportHooks`

```ts
interface TransportHooks {
  acquire: () => IngeniumContext
  release: (ctx: IngeniumContext) => void
  dispatch: (ctx: IngeniumContext) => Promise<void>
  maxRequestBytes?: number
}
```

A transport's per-request loop:

1. `const ctx = hooks.acquire()` — pull a context from the pool.
2. Populate `ctx` from the underlying request (method, url, path, rawQuery, headers, remoteAddress, baseProtocol) and attach the body, see below.
3. `await hooks.dispatch(ctx)` — let the framework run.
4. Write `ctx._statusCode`, `ctx._headers`, `ctx._body` to the wire.
5. `hooks.release(ctx)` — return to the pool (calls `reset()`).

Implement your own transport if you need a runtime adapter that doesn't ship with Ingenium. It has three duties beyond copying fields:

- **Body limit.** If the request declares a `Content-Length` above `hooks.maxRequestBytes`, answer 413 without calling `acquire()`. Otherwise call `ctx.body._attach(source, contentType, contentLength, hooks.maxRequestBytes)`, where `source` is a `Readable` or `null`. The fourth argument is what limits bodies of unknown length; without it they have no limit. Do not wrap `source` in a counting stream yourself.
- **Unknown peer.** Set `ctx.remoteAddress` to `'0.0.0.0'` when you cannot tell who connected. Do not leave the default, `'127.0.0.1'`, which allowlists take for a local client.
- **No body** for `HEAD` requests and for 204 and 304 responses.

## `ListeningServer`

```ts
interface ListeningServer {
  port: number
  host: string
  close(opts?: CloseOptions): Promise<void>
}

interface CloseOptions {
  gracefulTimeoutMs?: number
}
```

`port` and `host` are the bound values (resolved if `port: 0` was passed). `close()` stops accepting new connections and resolves when in-flight requests finish. With `gracefulTimeoutMs`, connections that are still open after that many ms are destroyed; without it, `close()` waits indefinitely. `app.listen()` returns a handle whose `close()` also stops cron timers and drains queues.

---

## `NodeAdapter` — default

```ts
import { NodeAdapter } from 'ingenium'
const app = ingenium({ transport: new NodeAdapter() })  // explicit; usually omitted
```

Wraps `node:http`. No translation layer to WinterCG `Request`/`Response` — adapter writes straight from `IncomingMessage` to `IngeniumContext`, and `IngeniumContext` straight to `ServerResponse`. Default host: `'127.0.0.1'`.

Node's own limits for slow clients apply: 60 seconds for the headers and 300 seconds for the whole request.

### `NodeAdapterOptions`

```ts
interface NodeAdapterOptions {
  responseStallTimeoutMs?: number   // default 120_000; 0 disables
}
```

A client that does not take 64 KB of its response, or all that is left of it, within this time is disconnected. Node has no such limit, and an unread response stays in memory. The time only counts while data of that response is waiting to be sent, so slow handlers, quiet event streams and idle keep-alive connections are not affected. At the default, a client needs about 0.5 KB per second. Raise the value if you serve downloads that users pause.

To measure this, the adapter writes bodies in pieces of 64 KB. That lowers the top speed of large buffered responses on fast networks. `0` turns the limit off and sends buffered bodies in one write.

---

## `BunAdapter` — `ingenium-bun`

```ts
import { ingenium } from 'ingenium'
import { BunAdapter } from 'ingenium-bun'

const app = ingenium({ transport: new BunAdapter({ idleTimeoutSeconds: 60 }) })
await app.listen(3000)
```

Wraps `Bun.serve()`. The adapter bridges WinterCG `Request`/`Response` ↔ `node:stream` so existing `IngeniumBody` parsers work unchanged. Lazy body — request body is not materialized unless `ctx.body.*` is called. Throws if the runtime is not Bun (`typeof Bun === 'undefined'`).

`idleTimeoutSeconds` (0 to 255, default 120) closes connections without traffic. A handler that takes longer than this to answer is cut off, except while an event stream is open. `0` turns it off.

`close()` waits for requests in flight and closes connections that carry none, such as a browser preconnect or a request that was only half sent.

**Known limit.** When a handler does not read the request body, or the body is over the limit, Bun keeps receiving the rest and throws it away until the idle timeout. There is no limit on the size of what is thrown away. If you expose the app without a proxy that limits request bodies, keep `idleTimeoutSeconds` low and not `0`.

Default host: `'127.0.0.1'`.

---

## `Http2Adapter` — h2 (TLS)

```ts
import { Http2Adapter } from 'ingenium'
import { readFileSync } from 'node:fs'

const app = ingenium({
  transport: new Http2Adapter({
    cert: readFileSync('cert.pem'),
    key:  readFileSync('key.pem'),
    allowHttp1: true,    // ALPN fallback to HTTP/1.1 on the same port
  }),
})
await app.listen(443)
```

### `Http2AdapterOptions`

```ts
interface Http2AdapterOptions {
  cert: Buffer | string
  key: Buffer | string
  allowHttp1?: boolean   // default false (HTTP/2 only)

  // Http2LimitOptions, also accepted by Http2cAdapter
  maxConcurrentStreams?: number   // default 100, per connection
  sessionIdleTimeoutMs?: number   // default 120_000; 0 disables
  requestTimeoutMs?: number       // default 300_000, to send a request body; 0 disables
  responseStallTimeoutMs?: number // default 120_000, without the client reading; 0 disables
}
```

`node:http2` has no limits of its own for clients that open many streams or go quiet, so the adapter sets these. A connection with a request in progress, such as an event stream, does not count as idle. `responseStallTimeoutMs` works as for [`NodeAdapter`](#nodeadapteroptions). Invalid values throw a `RangeError`.

One more limit has no option. While too much response data is waiting on a connection, further requests on it are refused with `ENHANCE_YOUR_CALM`. Too much means one of these:

- more than 10 MiB on responses that are stuck, which means that the client has not taken 64 KB of the response within the last 5 seconds,
- more than 64 MiB in total.

Bodies passed to `ctx.send()`, `ctx.json()` and `ctx.text()` wait in full and count in full. Bodies passed to `ctx.stream()` wait one chunk at a time, so stream what is large.

Built on `node:http2`'s `createSecureServer`. Browsers REQUIRE TLS for HTTP/2 — there is no cleartext HTTP/2 negotiation over the open web. With `allowHttp1: true`, HTTP/1.1 clients land on the `'request'` event and are dispatched through a parallel populate-and-write path (the framework can't reuse `NodeAdapter` directly because `Http2ServerRequest`/`Response` are subclasses, but the surface is identical so the duplication is small).

HTTP/2 pseudo-headers (`:method`, `:path`, `:status`, `:scheme`, `:authority`) are handled internally — user code reads regular headers. `Transfer-Encoding: chunked` is stripped from responses (HTTP/2 has implicit framing).

Default host: `'127.0.0.1'`.

---

## `Http2cAdapter` — h2c (cleartext)

```ts
import { Http2cAdapter } from 'ingenium'

const app = ingenium({ transport: new Http2cAdapter() })
await app.listen(3000)
```

Cleartext HTTP/2 via `node:http2`'s `createServer`. No TLS. Intended for local dev, internal service-to-service traffic behind an L7 proxy that handles TLS termination, or test suites — browsers do not speak h2c.

The constructor accepts the [`Http2LimitOptions`](#http2adapteroptions). Default host: `'127.0.0.1'`.

---

## `WsNodeAdapter` — WebSocket-aware Node

```ts
import { ingenium, enableWebSockets, type IngeniumApp } from 'ingenium'

const app: IngeniumApp = ingenium()
enableWebSockets(app)             // adds app.ws and app.upgradeWith

app.ws('/echo', (sock) => {
  sock.on('message', (msg) => sock.send(msg))
}, { origin: true })

await app.listen(3000)
```

Requires the `ws` peer dependency (`npm install ws @types/ws`). `enableWebSockets(app)` adds two methods:

- `app.ws(path, handler, options?)`: register a WebSocket route. The handler gets the socket and a context with the headers, cookies, query and `ctx.queue()` of the upgrade request.
- `app.upgradeWith(integrator)`: hand the underlying `http.Server` to your own integrator (socket.io, custom upgrade handlers, etc.).

It is a TypeScript assertion function, so `app.ws` is typed only after the call and only if `app` has an explicit type, as above. Type a parameter that receives such an app as `WebSocketApp`.

### `WebSocketHandlerOptions`

| Option | Default | Notes |
|---|---|---|
| `origin` | not checked | Which `Origin` may connect: `true` for the same host, a string or array of full origins, or a function. |
| `maxPayload` | 1 MiB | Largest incoming message, in bytes. `0` disables the limit. |
| `perMessageDeflate` | `false` | Compression. |

**Middleware does not run for WebSockets.** `app.use()` guards, sessions, rate limits and hooks apply neither to `app.ws()` routes nor to the endpoint of a library that you connect with `app.upgradeWith()`, such as socket.io, not even to its plain HTTP requests. Check who is connecting in the handler, or in the `origin` function, and use the library's own checks for its endpoint.

**Set `origin` on every route that relies on cookies.** Browsers send your user's cookies along when another site opens a socket to you. Without the option you get a warning in development. A function may be async and must return exactly `true` to allow the connection.

`origin: true` compares host and port, not the scheme, because behind a proxy that handles TLS the app sees plain HTTP. A page from `http://` on your host therefore passes. If that matters to you, and you do not use HSTS, name the origin: `origin: 'https://app.example.com'`.

**Errors in handlers and listeners.** If the handler or one of the event listeners it adds throws, or returns a promise that rejects, the connection is closed with code 1011 and you get a warning, one per connection. The other connections go on. Still validate each message: a client that sends nonsense should get an answer from you, not a closed socket.

`ws` is loaded when the server starts listening, or when you add the first route after that. If it is not installed you get a warning at startup, and upgrades fail. **Known limit:** on Node 20 and 22, if that first load fails for another reason, such as too many open files, it cannot be repeated, and WebSockets need a restart. Node 24 tries again at the next upgrade.

Upgrades are refused with 404 (unknown path, unless something else listens for upgrades), 403 (origin) or 503 (shutting down). A handshake must finish within 10 seconds. `server.close({ gracefulTimeoutMs })` sends open sockets close code 1001 and gives them that long to finish. Without a deadline they are cut at once, which clients see as code 1006.

`enableWebSockets` hooks into the app's `NodeAdapter`, so subclasses work, and calling it twice is harmless. `WsNodeAdapter` remains exported for apps that construct it themselves. With a transport that is not a `NodeAdapter` you get a warning, and you have to pass the `http.Server` to the registrar from your transport. HTTP/2 cleartext upgrades (`Upgrade: h2c`) on the same port need Node 24.9 or later.

---

## `gracefulShutdown(server, opts?)`

```ts
import { gracefulShutdown } from 'ingenium'

function gracefulShutdown(
  server: ListeningServer,
  opts?: ShutdownOptions,
): () => void

interface ShutdownOptions {
  gracefulTimeoutMs?: number          // default 10_000 (matches K8s terminationGracePeriodSeconds headroom)
  signals?: NodeJS.Signals[]          // default ['SIGTERM', 'SIGINT']
  onShutdown?: () => void | Promise<void>
  logger?: (msg: string) => void      // default console.log
}
```

Wire signal handlers that gracefully drain `server`. On the configured signals:

1. Stop accepting new connections, stop cron timers, and drain requests and queues (`server.close()`).
2. After `gracefulTimeoutMs`, destroy the connections that are still open.
3. Await `onShutdown`. Requests are done by now, so it is safe to close database pools here.
4. Exit with code 0, or 1 if closing the server or `onShutdown` failed. `onShutdown` runs even if closing failed.

A second signal during shutdown → immediate `process.exit(1)`. Returns an unsubscribe function (`() => void`) that removes the signal listeners — useful in tests and apps that hot-reload.

```ts
const server = await app.listen(3000)

gracefulShutdown(server, {
  gracefulTimeoutMs: 10_000,
  signals: ['SIGTERM', 'SIGINT'],
  onShutdown: async () => {
    await db.close()
  },
})
```

`gracefulTimeoutMs` does not cover queues, which have their own `queueDrainTimeoutMs`, nor `onShutdown`. Keep the total below the time your platform waits before it kills the process (30 seconds in Kubernetes by default).

Without graceful shutdown wired, your server dies immediately on SIGTERM and in-flight requests are dropped. Every production deployment needs this.
