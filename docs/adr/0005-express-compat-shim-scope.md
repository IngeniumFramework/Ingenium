# ADR 0005: Express compatibility shim — what's in, what's out

## Status
Accepted (2026-05-12). **Amended 2026-05-29** and **2026-12-26**, see the
amendments below.

## Amendment (2026-12-26): the support table decides, and Passport is in
Which middleware works is no longer settled by the lists in this document. It
is settled by [`docs/express-middleware-support.md`](../express-middleware-support.md):
one row per package and version, each backed by a test that mounts the same
stack on a real Express app and on Ingenium through the shim, sends both the
same requests and compares the replies. A row says "works", "works with a
caveat" or "not supported", and a caveat is pinned by a test of its own.

Comparing with Express moved three things:

- **Passport is in the supported set** (`passport-local` with
  `express-session`, `passport-jwt`, and a redirecting strategy). The original
  decision expected that bridging `req.login` would need strategy plumbing to be
  rewritten. What actually broke it was smaller: every `expressCompat()` call
  copied `ctx.state` onto a `req` of its own, while `express-session` keeps the
  `req` it was given and assigns the regenerated session to it. State is now
  shared between `ctx.state` and every `req` of a request instead of copied.
  That is a fix to `express-session`, which was already in, and Passport came
  with it.
- **`req.params` exists**, as a copy of `ctx.params`. Middleware in front of a
  route reads it (`express-validator`'s `param()`), and it is not one of the
  internals listed under "Decision".
- **Error-handling middleware is refused when it is wrapped.** It was never
  supported; it used to answer every request with a 500.

The line itself has not moved. This is a middleware shim, not Express: when a
fix would need the shim to act as Express's router or app, the limit is
documented in the table instead. That covers stripping a mount path from
`req.url` (`req.baseUrl`), carrying a rewritten `req.method`, `req.url`,
`req.query` or `req.params` into the context, `req.app` settings, `res.locals`,
and the Express response helpers the shim does not have.

## Amendment (2026-05-29): real-stream shims widen the "in" set
The original decision drew the line at *stateless wrappers* and pushed
body-reading / response-owning middleware (`multer`, `body-parser`,
`compression`, `express-session`) to native ports, because the shim's
`req`/`res` were plain objects that couldn't proxy stream or
response-lifecycle behavior.

The shim has since been reimplemented on **real Node streams**: `req`
extends `stream.Readable` (lazy body) and `res` extends `stream.Writable`
(a real `EventEmitter`, headers/status proxied live, body buffered and
flushed on `finish`). When a middleware patches `res.write`/`res.end`, the
downstream response is replayed through `res` so the patch takes effect.
This removes the technical blocker for the previously-excluded set:
`body-parser`, `multer`, `compression`, `express-session`, plus full
`morgan` and `express-rate-limit`, now work end-to-end (validated in the
compat e2e suite).

What's unchanged: this is still a **middleware** shim, not a goal to run
whole Express apps unmodified — routing, `app.set(...)`, `Layer`/`Route`
internals, and `res.locals`-style leakage remain out of scope, and the
native primitives (`ctx.body.*`, `sessionMiddleware`, native cors/csrf/
rate-limit) remain the recommended path for new code. The "Decision" and
"Consequences" below record the original, narrower scope for history.

## Context
Ingenium's pitch is "Express ergonomics, modern internals". A real
Express user has years of muscle memory and an `app.use(cors())` line they
copied from a tutorial. If that line throws, they bounce.

But the Express ecosystem is enormous — every middleware ever published on
npm against the `(req, res, next)` signature, in principle. We cannot adapt
all of it. Some middleware reaches into Express internals (`req.app`,
`req.route`, `res.locals`, the `Layer` and `Route` classes, `Router#stack`)
that we deliberately don't expose. Some middleware does file I/O
(`multer`'s disk storage), session storage (`express-session`), or auth
state (`passport`) that has to integrate with our context lifecycle, not
just bolt on.

We need a clear, defensible line. "We support a subset" is not a line; "we
support exactly these well-known middlewares, and these other ones need
native ports" is.

API.md gives us the levers:

- `IngeniumMiddleware` is `(ctx, next) => unknown | Promise<unknown>` — different
  shape from Express's `(req, res, next)`.
- The shim's job is to take an Express middleware and produce a `IngeniumMiddleware`
  that bridges `req` → ctx.req and `res` → a thin object that proxies the
  Express response API to `ctx`.

## Decision
The Express compat shim covers exactly this class of middleware:

- **Stateless wrappers**: `cors`, `helmet`, `morgan`, `compression`,
  `serve-static`, `response-time`, `method-override`.
- **Stateless body-affecting**: nothing — body parsing has its own native
  path via `ctx.body.json()` etc., and the `ingenium.json()` / `ingenium.urlencoded()`
  factories are no-op shims that exist purely so `app.use(express.json())`
  compiles (per API.md).

The shim does **not** cover, and these need native ports:

- **`multer`** — multipart parsing has to integrate with our `IngeniumBody`
  streaming model, otherwise we get double-buffering or stream lifecycle
  bugs.
- **`passport`** — the strategy lifecycle assumes Express's `req.login`,
  `req.logout`, and session middleware integration. Bridging it without
  rewriting strategy plumbing produces something that mostly-works and
  fails in subtle ways at production scale.
- **`csurf` / `csrf-csrf`** — token storage and validation hooks into the
  session/cookie layer, which we own.
- **`express-session`** — session store contract and cookie signing both
  bind tightly to context lifecycle and the response writer phase.
- **Anything that reaches into `req.app`, `req.route`, `req.baseUrl`,
  `req.originalUrl`, or `res.locals`** — these aren't Express features, they
  are Express *internals* that have leaked into ecosystem APIs.

Shim location: a separate package (`@ingenium/express-compat`) that
re-exports a `fromExpress(mw)` function and ships pre-wrapped re-exports
for the supported list. The core `ingenium` package has zero awareness
of Express types.

## Consequences

Positive:
- Migration story is honest: "paste your `cors`/`helmet`/`morgan` lines,
  port your `multer`/`passport`/`csurf` setups." Users know up front what
  changes.
- The supported list is small enough that we can keep an integration test
  per middleware. Each one is pinned at a specific version, and we run
  the test suite on every PR.
- Core stays small. No Express types, no `req.app`/`res.locals` shims, no
  perpetual catch-up on Express internals as ecosystem code drifts.
- The line — "stateless wrapper, no internals access" — is testable. We
  can refuse new shim adds with one rule rather than per-middleware
  judgement calls.

Negative:
- The unsupported list is a real migration cost. Teams using `passport`
  heavily will not migrate, period, until we ship a native auth story.
- The shim's `(req, res)` proxy isn't free — every shimmed middleware pays
  a per-request property-access proxy overhead. Acceptable for the supported
  middlewares (which are I/O-bound or do little work per request) but
  dangerous if users start shimming hot-path code through it. Documented.
- We will get bug reports for "this random `(req, res, next)` middleware
  doesn't work". The answer is "it's outside the supported set," and we
  have to be willing to keep saying that.
- A native port of e.g. `passport` is real engineering work that doesn't
  exist yet. Until it does, the migration path for auth-heavy Express apps
  is incomplete.

## Alternatives considered

- **Full Express compat (Express's own surface, pretend to be Express).**
  Conceptually, fork Express and swap the router/dispatch internals.
  Rejected — perpetual catch-up on every internal change Express makes,
  and the entire performance story collapses because we'd be honoring
  `Layer`, `Route`, `req.app` etc. which were never designed for our
  context model.
- **No compat at all.** Cleanest. Forces every user to rewrite. This is
  what Polka chose, and it's part of why Polka has stayed niche despite
  being fast. Rejected — the migration story is the whole pitch.
- **Best-effort shim with a "may not work" disclaimer for everything.**
  Worst of both worlds. Users get bugs in production from middleware that
  "kind of" worked. Rejected.
- **Auto-detect and shim at `app.use()` time** — try to recognize Express
  middleware by signature length and wrap automatically. Magic, fragile,
  hides the supported/unsupported boundary. Rejected.

## Prior art
- Hono's Express adapter — small surface, similar "stateless wrappers OK,
  internals leak no" line. Closest direct precedent.
- Polka — chose "no compat at all". Demonstrates the cost of that choice.
- Fastify's `@fastify/express` plugin — provides full Express compat by
  literally embedding Express. The performance numbers under that plugin
  are notably worse than native Fastify, which validates our refusal to
  ship a full-compat path.
- Koa's lack of Express compat — Koa took the same "different runtime
  model, no shim" stance Polka did, and survived because the
  middleware-as-async-function model attracted its own ecosystem. We don't
  have that yet, so the partial shim is the bridge.
