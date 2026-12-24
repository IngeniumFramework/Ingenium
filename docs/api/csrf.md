# `ingenium.csrf` — CSRF protection

Source: [`packages/ingenium/src/csrf/middleware.ts`](../../packages/ingenium/src/csrf/middleware.ts), [`csrf/types.ts`](../../packages/ingenium/src/csrf/types.ts).

```ts
import { ingenium, csrfMiddleware, IngeniumCsrfError } from 'ingenium'
import type { CsrfOptions, CsrfStorage, CsrfCookieOptions, CsrfValueReader } from 'ingenium'
```

`ingenium.csrf(opts)` is an alias for `csrfMiddleware(opts)`.

---

## Recommendation

- **No session middleware in your app?** Use the default `storage: 'cookie'` — that's what it's for. The signed double-submit pattern is self-contained and works fine for SPAs and pure-API services.
- **Already running `sessionMiddleware`?** Prefer **`storage: 'session'`** explicitly. The token can ride alongside the session id (one cookie instead of two), the signature step is unnecessary (the session id already authenticates the binding), and rotating the session secret rotates the CSRF protection automatically.

We deliberately do **not** auto-detect the presence of `sessionMiddleware`. Middleware order shouldn't change semantics, and the `storage` choice has security implications that should be explicit in your code.

```ts
// Sessioned app — opt in to session storage
app.use(sessionMiddleware({ secret: process.env.SESSION_SECRET! }))
app.use(ingenium.csrf({ storage: 'session' }))
```

## Storage modes

### `'cookie'` (default)

Double-submit cookie pattern with HMAC signing.

1. On any request without a valid token cookie, the middleware issues one. It mints `randomBytes(18)` (base64url) + an HMAC-SHA-256 signature, joined as `<raw>.<sig>`, and writes it as `Set-Cookie: ingenium.csrf=...`.
2. On an unsafe request (anything but `GET`, `HEAD`, `OPTIONS` and `TRACE`), it:
   - Reads the cookie value, verifies the HMAC signature against `secret` (or any value in the rotation array)
   - Reads the submitted token from the configured value reader (default: `X-CSRF-Token` header → `X-XSRF-Token` header → `?_csrf=` query param)
   - Compares the two with `crypto.timingSafeEqual`
   - Throws `IngeniumCsrfError` (HTTP 403, code `CSRF_FAILED`) on any mismatch

`secret` is **required** in this mode. Without it, or with an empty string (usually an unset environment variable), the middleware throws at construction.

A rejected request also gets a fresh cookie, so the client can read it and try again. Other responses that set the cookie are marked `Cache-Control: private`, so that a shared cache does not hand one visitor's token to another.

### `'session'`

Synchronizer pattern. The token is stored on `ctx.session.csrfToken`. Requires `sessionMiddleware` to run before the CSRF middleware. The signature step is skipped — the session id already authenticates the binding.

The token is created when a handler first reads `ctx.csrfToken()` or `ctx.state.csrfToken`, and that read saves the session. A request that never reads it stores nothing and sets no cookie, so anonymous traffic does not fill your session store. An unsafe request from a session without a token gets a 403, so the client has to load a page or route that reads the token first. Read it in a handler, or in middleware after `sessionMiddleware`. A token first read in `app.onError` is not saved.

If `ctx.session` isn't present, you get a clear `Error("csrfMiddleware: storage='session' requires sessionMiddleware to run first")` rather than a silent failure.

A token is valid for the session id it was issued under, so `ctx.session.regenerate()` voids it. This stops a token that was planted before login from working afterwards. `ctx.state.csrfToken` and `ctx.csrfToken()` give the new token as soon as `regenerate()` has resolved. A page rendered later has it already; a single-page app has to receive it:

```ts
app.post('/login', async (ctx) => {
  await ctx.session.regenerate()
  return { csrfToken: ctx.state.csrfToken }
})
```

---

## Options

```ts
interface CsrfOptions {
  secret?: string | string[]              // required for 'cookie'; first signs, all verify
  storage?: 'cookie' | 'session'          // default 'cookie'; anything else throws
  cookie?: CsrfCookieOptions
  sessionBinding?: (ctx) => string | undefined | Promise<string | undefined>
  allowedOrigins?: readonly string[]      // default: Origin is not checked
  ignoreMethods?: readonly string[]       // default ['GET','HEAD','OPTIONS','TRACE']
  value?: (ctx) => string | undefined | Promise<string | undefined>
  skip?: (ctx) => boolean | Promise<boolean>
}

interface CsrfCookieOptions {
  name?: string             // default 'ingenium.csrf'
  path?: string             // default '/'
  domain?: string
  sameSite?: 'lax' | 'strict' | 'none'   // default 'lax'
  secure?: boolean          // default true; set false for plain-HTTP development
  httpOnly?: boolean        // default false — must be readable by client JS
  maxAgeSeconds?: number    // default 7 days
}
```

### `sessionBinding`

Without it, a token is only known to come from this server, so any token is valid for any user. Return something that identifies the user, and a token works for that user only:

```ts
// after sessionMiddleware
app.use(ingenium.csrf({
  secret: process.env.CSRF_SECRET!,
  sessionBinding: (ctx) => ctx.session.get<string>('userId'),
}))
```

The value must be the same when a form is rendered and when it is sent. Do not use `ctx.session.id`: a visitor whose session is not saved yet gets a new id on every request, so every form before login would fail. If a token is refused because the value changed, you get an `IngeniumCsrfBindingChangedWarning` in development.

If the binding changes during a request, as on login or logout, the response carries a new token cookie. Without a binding you get an `IngeniumCsrfUnboundTokenWarning` in development. The option has no effect with `storage: 'session'`.

### `allowedOrigins`

Checks the `Origin` header of unsafe requests as well. Requests from the same host pass, and so do the origins you list; others get a 403. Pass `[]` to allow the same host only. This protects you from pages on sibling subdomains, which can set cookies for your domain. Requests without an `Origin` header still need a valid token.

`httpOnly: false` is the default and intentional. The double-submit pattern requires the client to copy the cookie value into a request header, so the cookie must be readable from JS. Setting `httpOnly: true` only makes sense if you also pass a custom `value` reader that pulls the token from somewhere else (e.g. a meta tag rendered server-side).

---

## Reading the current token

Inside a handler, the active token is exposed two ways:

```ts
app.get('/form', (ctx) => {
  const token = (ctx as typeof ctx & { csrfToken: () => string }).csrfToken()
  // or: const token = ctx.state.csrfToken as string
  return `<form method="POST" action="/submit">
    <input type="hidden" name="_csrf" value="${token}">
    <button>Submit</button>
  </form>`
})
```

The default reader looks at the `X-CSRF-Token` and `X-XSRF-Token` headers and the `_csrf` query parameter, not at the body. For a plain form like this one, add a reader for the field:

```ts
app.use(ingenium.csrf({
  secret: process.env.CSRF_SECRET!,
  value: async (ctx) => {
    const header = ctx.headers['x-csrf-token']
    if (typeof header === 'string') return header
    if (!ctx.headers['content-type']?.startsWith('application/x-www-form-urlencoded')) return undefined
    return (await ctx.body.urlencoded())._csrf
  },
}))
```

The handler can still read the body afterwards.

For typed access without the cast, augment `IngeniumContext` in your project:

```ts
declare module 'ingenium' {
  interface IngeniumContext {
    csrfToken(): string
  }
}
```

---

## Failure mode

```ts
class IngeniumCsrfError extends IngeniumError {
  statusCode = 403
  code = 'CSRF_FAILED'
}
```

The default error boundary serializes it as `{ error: 'CSRF token validation failed', code: 'CSRF_FAILED' }` with a 403 status. Customize via `app.onError`:

```ts
app.onError((err, ctx) => {
  if (err instanceof IngeniumCsrfError) {
    return ctx.json({ error: 'Refresh and try again', code: err.code }, 403)
  }
  throw err
})
```

---

## Skip cases

Common opt-outs:

```ts
app.use(ingenium.csrf({
  secret: process.env.CSRF_SECRET!,
  skip: (ctx) =>
    ctx.path.startsWith('/api/webhooks/') ||  // signed by sender, not a browser
    ctx.headers['authorization']?.startsWith('Bearer ') === true, // pure-API call with bearer auth
}))
```

`skip: () => true` short-circuits entirely — no cookie issued, no validation, no `ctx.csrfToken()`.

---

## Rotation

```ts
app.use(ingenium.csrf({
  secret: [
    process.env.CSRF_SECRET_NEW!,   // signs new responses
    process.env.CSRF_SECRET_OLD!,   // still verifies old cookies
  ],
}))
```

After everyone has refreshed (cookie max-age elapsed), drop the old key. Rotation makes secret leakage recoverable without invalidating in-flight sessions.

---

## What CSRF does NOT replace

- It does not prevent same-origin XSS exfiltrating the cookie.
- It does not authenticate the user; pair it with `sessionMiddleware` or a bearer-token plugin.
- It does not rate-limit; pair it with `ingenium.rateLimit` on auth endpoints.

Use it together with the rest of the security layer (TLS, secure session cookies, content-security-policy, helmet equivalents) — not as a substitute.
