# `IngeniumContext`

The per-request object passed to every middleware and handler. Pool-bound: one instance per pool slot, reused across thousands of requests. All mutable fields are reset between uses; the reset is a sequence of reassignments to keep the V8 hidden class stable so subsequent allocations stay monomorphic.

```ts
class IngeniumContext<Params = Record<string, string>>
```

`Params` is a phantom generic — narrowing `ctx.params` for typed handlers — that's `Record<string, string>` at runtime.

---

## Request fields

### `method: HttpMethod`

Uppercase HTTP method. One of `'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'HEAD' | 'OPTIONS'`.

### `url: string`

The full request URL the client sent — path plus `?query`. Defaults to `'/'`.

### `path: string`

The path portion of `url`, no query string. Defaults to `'/'`. Set by the adapter.

### `rawQuery: string`

Raw query string with no leading `?`. Defaults to `''`. Use this when you want the original encoding rather than parsed pairs.

### `query: IngeniumQuery`

Lazy-parsed view of `rawQuery`: a `URLSearchParams` with one extra method, `parse(schema)`. The first read constructs it; subsequent reads return the cached instance.

```ts
app.get('/search', (ctx) => ({
  q: ctx.query.get('q'),
  tags: ctx.query.getAll('tag'),
}))

app.get('/users', (ctx) => {
  const { page } = ctx.query.parse(z.object({ page: z.coerce.number().default(1) }))
  return users.list(page)
})
```

`parse()` takes the same kinds of schema as [`ctx.body.json()`](./body.md#jsonschema-maxbytes), but the schema must be synchronous. All values arrive as strings, and a repeated key arrives as an array, so let the schema convert numbers. A failure throws `IngeniumValidationError` (422), and more than 1000 parameters throw a 400.

### `params: Params`

Route params written at trie-match time. Values are URL-decoded, so an unconstrained param may contain `/`, `..` or any other character. Check it before you use it in a file path. Defaults to a frozen sentinel `EMPTY_PARAMS` so `ctx.params.foo` is safe even on routes with no params. When `Params` is supplied (via `IngeniumHandler<P>` or by typing the handler signature), TypeScript narrows it.

### `valid: ValidatedInput`

What the route's `params`, `query` and `body` schemas produced: `ctx.valid.params`, `ctx.valid.query`, `ctx.valid.body`. Typed from the schemas in handlers registered with them. A slot without a schema is `undefined`; on a route without schemas all three are, and the object is frozen. See [route-schemas.md](./route-schemas.md).

### `headers: IncomingHttpHeaders`

Lowercased request headers, per Node's `node:http` convention. Values are `string | string[] | undefined`. Defaults to `{}`.

### `body: IngeniumBody`

Lazy body accessor. See [body.md](./body.md) for `json`, `text`, `urlencoded`, `buffer`, `stream`, `multipart`. The adapter attaches the raw stream to `ctx.body` on every request; nothing is read until you call a parser.

### `cookies: IngeniumCookies`

```ts
ctx.cookies.get(name, { signed? }): string | null
ctx.cookies.all(): Record<string, string>
ctx.cookies.set(name, value, opts?): void
ctx.cookies.clear(name, opts?): void
```

```ts
const app = ingenium({ cookieSecrets: [process.env.COOKIE_SECRET!] })

app.get('/theme', (ctx) => {
  const theme = ctx.cookies.get('theme', { signed: true }) ?? 'light'
  ctx.cookies.set('theme', theme, { signed: true, httpOnly: true, secure: true, sameSite: 'lax', maxAge: 86_400 })
  return { theme }
})
```

- `set` options are `path` (default `'/'`), `domain`, `expires`, `maxAge` (seconds), `httpOnly`, `secure`, `sameSite`, `priority`, `partitioned` and `signed`. There is no default for `httpOnly`, `secure` or `sameSite`.
- A signature covers the name and the value of the cookie, so a value signed for one cookie is not valid in another. `get` with `signed: true` returns `null` for a bad or missing signature.
- Signing without `cookieSecrets` throws `COOKIE_SECRET_MISSING` (500). A name, `path`, `domain`, `maxAge` or other attribute that cannot be written throws `INVALID_COOKIE` (500).
- To clear a cookie, pass the same `path`, `domain` and `partitioned` it was set with.

### `queue(name): JobHandle`

Handle to a queue registered with [`app.queue()`](./app.md#background-jobs): `await ctx.queue('emails').add(data)`. Throws if there is no such queue. Call it on `ctx`; `const { queue } = ctx` does not work.

### `state: Record<string, unknown>`

Per-request scratch space for plugins and middleware. Initialized to a fresh `Object.create(null)` on every reset. Stash anything you want here (request id, current user, decoded JWT) and read it from later middleware. Prefer it over new properties on `ctx`: a context that comes back with extra properties cannot be reused, see [Pool semantics](#pool-semantics).

---

## Network info

All four of `ip`, `ips`, `protocol`, `hostname` are trust-proxy aware. With `trustProxy: false` (the default) they reflect the immediate socket peer; with trust-proxy enabled the `X-Forwarded-For` chain is walked according to the configured policy. `X-Forwarded-Proto` and `X-Forwarded-Host` count only when the socket peer itself is trusted. Resolution is lazy and cached on first read.

### `remoteAddress: string`

Immediate socket peer address. Always the raw socket value, never XFF-derived. `'0.0.0.0'` when the transport does not know the peer, so that an unknown client is never taken for a local one. In `app.inject()` it is `'127.0.0.1'` unless you pass `remoteAddress`.

### `baseProtocol: 'http' | 'https'`

The underlying transport's protocol — `http` for `node:http`, `https` for TLS, `http` for h2c, `https` for h2/TLS. Set by the adapter. This is what `protocol` falls back to when there is no `X-Forwarded-Proto` (or the proxy isn't trusted).

### `ip: string` (getter)

Best-effort client IP. With `trustProxy: false` returns `remoteAddress`. With trust-proxy enabled, walks the `X-Forwarded-For` chain right-to-left and returns the first untrusted entry. See the trust-proxy table in the [README](../../README.md#trust-proxy).

### `ips: readonly string[]` (getter)

The full forwarded chain, left-to-right (closest to client first), with the immediate socket peer appended at the end. Always has at least one entry.

### `protocol: 'http' | 'https'` (getter)

Honors `X-Forwarded-Proto` when it comes from a trusted peer. Otherwise returns `baseProtocol`.

### `secure: boolean` (getter)

Convenience: `protocol === 'https'`.

### `hostname: string` (getter)

Honors `X-Forwarded-Host` when it comes from a trusted peer, else parses the `Host` request header (port stripped, IPv6 brackets handled). Falls back to `'localhost'` when no host header is present.

---

## Response setters

All setters are chainable (return `this`).

### `status(code: number): this`

Set the HTTP status code. Does not write the response by itself; pair with a writer or with a value-returning handler. A handler that sets a status and returns nothing sends it with an empty body.

```ts
ctx.status(201).set('x-trace-id', 'abc')
```

### `set(name: string, value: string | string[]): this`

Set a response header. Header names are stored lowercased internally for case-insensitive lookup. A name or value with a line break throws `IngeniumHeaderInjectionError` (500). So does a value with any other character Node cannot send in a header: a control character, or one outside Latin-1.

### `setHeader(name: string, value: string | string[]): this`

Alias for `set`. Matches Express's `res.setHeader`.

### `getHeader(name: string): string | string[] | undefined`

Read back a previously-set response header. Lookup is case-insensitive.

---

### `written: boolean` (getter)

`true` once a response writer (`json`, `text`, `html`, `send`, `redirect`, `stream`) has been called for this request, by the handler or by the framework when it sends a returned value. It stays `false` when a handler returns nothing (the 204 has no writer call) and when no route matched. Use it in middleware that should act only if nothing has answered yet.

## Response writers

Calling any writer marks the context as written (`_written = true`); subsequent return values from the handler are ignored. A second writer call replaces the first response and warns in development. Errors in a stream surface while the adapter sends it.

### `json(body: unknown, status?: number): void`

Serialize `body` with `JSON.stringify` and send with `Content-Type: application/json; charset=utf-8`. If `Content-Type` was already set by `set()`, it's preserved. `undefined` is sent as `null`. A value that cannot be serialized (a circular structure, a `BigInt`) throws `IngeniumUnserializableError` (500).

### `text(body: string, status?: number): void`

Send `body` with `Content-Type: text/plain; charset=utf-8` (preserved if already set).

### `html(body: string, status?: number): void`

Send `body` with `Content-Type: text/html; charset=utf-8` (preserved if already set).

### `send(body: Buffer | string, status?: number): void`

Generic writer. A `string` body sends `text/plain; charset=utf-8`; a `Buffer` body sends `application/octet-stream`. Existing `Content-Type` is preserved.

### `redirect(location: string, status?: number): void`

Set the `Location` header and the status (default `302`). Body is empty. Spaces and non-ASCII characters are percent-encoded; a line break throws `IngeniumHeaderInjectionError`. Any target is allowed, so check one that comes from the client.

```ts
ctx.redirect('/login')                // 302
ctx.redirect('/v2/items', 301)        // 301
```

### `stream(readable: Readable, contentType?: string): void`

Pipe a `node:stream` `Readable` to the client. If `contentType` is provided and `Content-Type` isn't already set, it's stamped. Used internally by `ingenium.sse` (which sets `text/event-stream`).

### `jsonWithEtag(body: unknown, opts?): void`

Like `json`, with a weak `ETag` computed from the body. Answers 304 when the client's `If-None-Match` matches.

### `halt(status: number, body?: string | object): never`

Stop here and send this response. It throws, so code after it does not run.

```ts
app.get('/users/:id', async (ctx) => {
  const user = await users.find(ctx.params.id)
  if (!user) ctx.halt(404, { error: 'No such user' })
  return user
})
```

A string is sent as text, an object as JSON. Without a body the client gets `{ error, code: 'HALT' }`. A `Location` header you set before stays, and so does a `Content-Type` if the body is a string. `halt` goes through `app.onError`, and a `catch` around it catches it.

---

## Content negotiation

| Member | Result |
|---|---|
| `accepts(...types)` | The best of `types` for the `Accept` header, or `false`. Without arguments, the client's list in order of preference. |
| `acceptsCharsets(...)`, `acceptsLanguages(...)`, `acceptsEncodings(...)` | The same for the matching request header. |
| `format(handlers)` | Run the handler for the best type and set `Content-Type`. Without a match it runs `default`, or throws 406 `NOT_ACCEPTABLE`. |
| `fresh` / `stale` | Whether the client's cached copy is still valid, judging by the `ETag` or `Last-Modified` you have set. |

```ts
app.get('/report', (ctx) => ctx.format({
  json: () => ({ total: 3 }),
  html: () => '<p>Total: 3</p>',
}))
```

---

## Pool semantics

A `IngeniumContextPool` (default `poolSize: 1024`) keeps a free list of `IngeniumContext` instances. On every request the transport calls `acquire()` to pull one; on release the framework calls `reset()` to zero every field by reassignment, then returns it to the pool.

The reassignment style is intentional: it preserves the V8 hidden class so the next request finds the same shape. This is the difference between monomorphic and megamorphic property access — significant on a hot path that runs millions of times.

### `reset(): void` — internal

`IngeniumContext.reset()` is `@internal`. The pool calls it; user code should not. Listed here for completeness:

- All request fields revert to defaults (`method: 'GET'`, `path: '/'`, `headers: {}`, `state: Object.create(null)`, etc.).
- The cached `_query` is dropped.
- The trust-proxy field reverts to `false` and the cached `_forwarded` resolution is cleared.
- Response state (`_statusCode`, `_headers`, `_body`, `_written`) resets to "fresh".
- `body._reset()` is called to clear the lazy body source.

If you reach into a context after release (don't), you'll see a fresh-looking instance, or the data of another request.

### Discarded contexts

`reset()` only knows the framework's own fields. A context that comes back changed in another way is thrown away instead of reused, so that nothing reaches the next request:

- it has extra properties, or `ctx.body` has: `ctx.user = ...` in middleware, a decorator, `ctx.session`,
- its `ctx.body` was replaced, or it was frozen,
- its request timed out, so the handler may still hold it.

This is safe and costs one allocation per request. Values in `ctx.state` do not have this cost.

`JSON.stringify(ctx)` gives only `{ method, url, status }`. `console.log(ctx)` prints everything, including request headers with their cookies and tokens, so do not log contexts. Cookie secrets are not printed.
