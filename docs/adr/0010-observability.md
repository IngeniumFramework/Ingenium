# ADR 0010: Request observers, and the matched route on the context

## Status
Accepted (2026-12-26)

Adds one field to `IngeniumContext` (ADR 0004) and one branch to the full
dispatch path. Does not change the trie (ADR 0001) or the compose model
(ADR 0002).

## Context
Fastify ships request IDs and a logger. Ingenium shipped neither, and the
recipe in the deployment guide (an `onResponse` hook plus an `onError` hook)
got the hard cases wrong. An access log or a trace span has to report how a
request really ended, and nothing an app could register was in a position to
know:

- **Middleware runs inside the error boundary.** When a handler throws, the
  chain unwinds first and the boundary (and `app.onError`) picks the status
  afterwards. Middleware that logs in a `finally` sees status 200.
- **Middleware runs inside the timeout.** When `requestTimeoutMs` fires, the
  boundary answers 503 while the chain is still awaiting the handler, which
  cannot be cancelled and may never return. Middleware logs late or never.
- **`onError` hooks run before the boundary**, so they see the error but not
  the answer. `onResponse` hooks do not run for errors or timeouts at all.
- **A stream body outlives dispatch.** The transport sends it after `handle()`
  has resolved and the context has been recycled.
- **A 404 has no handler chain.** With middleware present the fallback chain
  runs and returns without a response, and the boundary writes the 404 later.

The second gap: a log line and a span name need the route pattern
(`/users/:id`), not the raw path, which has unbounded cardinality. The pattern
was known at compose time and thrown away.

Both had to be closed without cost to apps that do not log or trace. The fast
path of `handle()` is the product.

## Decision

### A wrapper around `handle()`, behind a compose-time flag
`IngeniumApp._wrapDispatch(wrapper)` registers a function with the middleware
signature that runs around the whole of a request: hooks, routing, middleware,
the timeout race and the error boundary. When its `next()` resolves, the
response on the context is final.

The wrappers are composed once, at registration, into a chain whose last link
calls `handle()` again. `handle()` enters the chain on the first pass and
carries on with the full path on the second, telling the two apart by a
`WeakSet` of contexts that are past the wrappers.

`_recomputeDispatchFlags()` sets `_hasWrappers` and makes it part of
`_useFastPath`. This is the pattern CLAUDE.md prescribes for opt-in features:

- An app without a wrapper takes the fast path as before. The fast-path block
  is unchanged; not one instruction was added to it.
- An app on the full path for another reason (hooks, timeout, trust-proxy) pays
  one boolean field load per request.
- An app with a wrapper pays the chain, a `WeakSet` add, has and delete, and a
  second run of the cheap prelude of `handle()`.

The branch sits after the trust-proxy stamp. A wrapper that read `ctx.ip`
before the stamp would cache the untrusted answer for the whole request.

`_wrapDispatch` is `@internal`. The public API is `observeRequests(app,
observer)` in `observability/observe.ts`, which turns the raw wrapper into
`start` / `around` / `settled` / `end` and owns the parts that are easy to get
wrong: the thrown error is captured through an `onError` hook, a stream body is
watched with `stream.finished` and reported when it ends, a client that left is
recognised from the request stream, and a failing observer never fails a
request. `accessLog()` and `ingenium-otel` are both built on it.

### `ctx._route`, stamped only when someone reads it
`IngeniumContext` gets `_route: string | null = null`, a class field with an
initialiser, reset by reassignment, as ADR 0004 requires. It holds the pattern
as registered, mount prefix included (`/api/users/:id?`).

The pattern already lives on the route entry (`path` in the journal and in
`flattenRouter`'s output), so no side map was added. `compose()` wraps each
route's composed handler in a function that assigns the field, and does so only
when the app has a wrapper. Apps without one get the handler they got before.

The field is `@internal`. Observers receive the value as
`RequestSummary.route`. Making it a public `ctx.route` would mean stamping it
for every app, which is a store on the fast path for a value most handlers
never read.

### Request IDs are plain middleware
`requestId()` needs none of this. It runs first in the chain, sets
`ctx.state.requestId` and a response header that survives the error reset, and
leaves the app on the fast path. Inbound IDs are ignored unless the app opts
in, because the value lands in logs and in a response header.

## Consequences

Positive:
- One record and one span per request in every ending, proven by tests for
  each: normal, thrown error, timeout, client abort, stream, SSE, 404.
- The status logged is the status sent, including what `app.onError` chose.
- No cost for apps that do not opt in, beyond one field reset per request in
  `IngeniumContext.reset()`.

Negative:
- `handle()` is re-entered once per request in apps with an observer.
- An app with an observer leaves the fast path. That is the price of running
  code around the boundary, and it is the same price hooks already have.
- `IngeniumContext.reset()` assigns one more field for every app. This is the
  only cost that is not opt-in.
- `ctx._route` is `null` in apps without an observer, so it cannot be offered
  as a general-purpose public field in its current form.
- A stream body that fails before its first byte is reported with the status
  the app set, while the transport sends a 500. Fixing that needs a callback
  from the transports, which this change does not touch.
- The byte count of a stream body is not known to an observer.

## Alternatives considered
- **A logging middleware plus `onError` and `onResponse` hooks.** No change to
  `app.ts`, but the status of an error response would be a guess from the
  thrown error, wrong whenever `app.onError` answers, and a stream would be
  logged at its headers.
- **A new `onFinish` hook.** Covers logging but not tracing, which has to run
  the request inside an async context, and it widens the public hooks API.
- **Replacing `app.handle` on the instance from the plugin.** No change to
  `app.ts` at all, and invisible to anyone reading it.
- **Extracting the full path into a method** that both `handle()` and the
  wrapper chain call. Cleaner than re-entry, but it adds an async frame to
  every full-path request, observer or not.
- **Carrying the pattern in `MatchResult`** and assigning it in `handle()`.
  Changes the object the trie returns on every lookup and adds a store to the
  fast path.
- **A second trie, built from `onRoute` events inside the observer.** Keeps
  `app.ts` untouched and duplicates the matching rules (optional params,
  HEAD from GET, backtracking), which would drift.
- **Counting stream bytes with a `'data'` listener.** Starts the stream flowing
  before the transport has attached, and breaks `inject()`, which reads with an
  async iterator.
