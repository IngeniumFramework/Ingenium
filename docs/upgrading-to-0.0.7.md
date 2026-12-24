# Upgrading to 0.0.7

0.0.7 closes holes that a second review found in 0.0.6. The most serious one:
0.0.6 and earlier can be made to skip middleware on a path prefix, for example
`app.use('/admin', requireAdmin)`. Upgrade even if none of the changes below
concern you. The full list is in the [changelog](../CHANGELOG.md#007---2026-12-23).

Coming from 0.0.5 or earlier? Read [Upgrading to 0.0.6](./upgrading-to-0.0.6.md)
first. Its changes are larger, and all of them apply.

## Before you start

- **Upgrade all `ingenium*` packages in one step.** The companion packages accept
  only `ingenium` 0.0.7 and later 0.0.x releases.

  ```sh
  npm install ingenium@0.0.7
  # and those of these that you use:
  npm install ingenium-auth@0.0.7 ingenium-redis@0.0.7 ingenium-compat@0.0.7
  ```

- **Run your type checker, then start the app and send it one request.** That
  finds the changes to [routes](#text-after-a-constraint-throws),
  [param types](#params-are-typed-only-at-the-start-of-a-segment) and
  [settings](#settings-that-now-throw).
- **Read the rest.** Nothing reports the other changes for you.
- **If you print contexts to your logs**, with `console.log(ctx)` or a logger that
  copies objects, rotate your `cookieSecrets`. Earlier versions printed them.

## Routes and handlers

### Text after a constraint throws

A constraint must be the last thing in its segment. Text after it used to switch
the constraint off, so the route below matched any file name.

```ts no-check
// Before: accepted every value
app.get('/files/:name([a-z]+).json', (ctx) => ctx.params)
```

```ts
// After: the extension is part of the pattern, and of the value
app.get('/files/:name([a-z]+\\.json)', (ctx) => {
  const id = ctx.params.name.slice(0, -'.json'.length)
  return { id }
})
```

### Params are typed only at the start of a segment

The router reads `:name` and `*name` as params only at the start of a segment. The
types now agree. In `/v:version` there is no param, and `ctx.params.version` was
always `undefined`.

```ts no-check
// Before: compiled, but matched only the literal path "/v:version"
app.get('/v:version/users', (ctx) => ({ version: ctx.params.version }))
```

```ts
// After
app.get('/:version(v\\d+)/users', (ctx) => ({ version: ctx.params.version }))
```

### A status without a body is sent

A handler that sets a status and returns nothing used to answer 204, whatever the
status was.

```ts
app.get('/reports', (ctx) => {
  if (!ctx.headers.authorization) {
    ctx.status(403)   // Before: 204. After: 403 with an empty body.
    return
  }
  return { reports: [] }
})
```

Look for clients that treat such an answer as a success. Without a status, or with
200, the answer is still 204.

### `requestTimeoutMs` covers hooks and error handling

`onRequest` and `onResponse` hooks now share the time limit with middleware and
the handler. `onError` hooks and `app.onError` together get one more period of the
same length. After that the client gets the default error response, and you get an
`IngeniumTimeoutWarning`. What the error handler had already written is kept.

A slow `onResponse` hook can now turn a response that was ready into a 503. Do not
wait for work that the client does not need:

```ts
// Before: the client waited for the metrics server
app.hooks.onResponse(async (ctx) => { await metrics.send(ctx.path) })
```

```ts
// After: start the call and let the response go out
app.hooks.onResponse((ctx) => { metrics.send(ctx.path).catch(() => {}) })
```

The same goes for error reporting in `app.onError`. If your hooks need the time,
raise `requestTimeoutMs`.

## Middleware

### Settings that now throw

These throw a `TypeError` or an `Error` when the middleware is created. The old
behaviour is on the right.

| Setting | Used to |
|---|---|
| `static`: unknown `dotfiles`, such as `'Deny'` or `false` | serve dotfiles |
| `static`: unknown `symlinks` | behave as `'deny'` |
| `static`: `index` that is neither a string nor `false`, `extensions` that is not an array of strings, `prefix` that is not a string | fail later or behave oddly |
| `csrf`: `storage` other than `'cookie'` or `'session'` | mix both modes |
| `idempotency`: `methods: []`, `header: ''` | let every request through |
| `rateLimit`: empty `name` | (new option) |

### Static files do not follow links inside the root

`ingenium.static` serves a file only if its real location below the root is the
path that was asked for. A symbolic link below the root is treated as a missing
file, so the request goes on to your routes and normally ends as a 404. Links that
leave the root used to give a 403 and are now treated the same way.

The root itself may be a link, as in a `current -> releases/42` deployment. You can
now point it at a new release without a restart.

If you link files into the root on purpose, say so:

```ts
// Before: links inside the root worked
app.use(ingenium.static('./public'))
```

```ts
// After, if you need them
app.use(ingenium.static('./public', { symlinks: 'allow' }))
```

This also follows links that leave the root, so use it only for a folder that
nobody else can write to. The `dotfiles` policy still applies to the target of a
link.

On macOS and Windows a file is served only under the name it is stored with,
including the Unicode form of accented letters. Linux always worked that way.

### Rate limiters count under a name

Two limiters that shared a store also shared their counters. Each limiter now has a
name, by default made from `windowMs` and `max`.

- **Same `windowMs` and `max`?** Give each limiter a `name`. Without it they still
  count together.
- **Do you clear counters?** Call `reset` on the limiter. `store.reset()` does not
  know the name.
- **Your counters start again** once, at the upgrade. This does not concern
  limiters without a `store` option.

```ts no-check
// Before
const loginLimit = ingenium.rateLimit({ windowMs: 900_000, max: 5, store, keyGenerator: accountOf })
app.use('/login', loginLimit)

app.post('/login', async (ctx) => {
  await signIn(ctx)
  await store.reset(await accountOf(ctx))
  return { ok: true }
})
```

```ts
// After
const accountOf = async (ctx: IngeniumContext) => (await ctx.body.json(LoginSchema)).name
const loginLimit = ingenium.rateLimit({
  name: 'login', windowMs: 900_000, max: 5, store, keyGenerator: accountOf,
})
app.use('/login', loginLimit)

app.post('/login', async (ctx) => {
  await signIn(ctx)
  await loginLimit.reset(await accountOf(ctx))
  return { ok: true }
})
```

### CSRF tokens in the session are created when read

This concerns `csrf({ storage: 'session' })`. The token used to be created on the
first request of every visitor. It is now created when a handler reads
`ctx.csrfToken()` or `ctx.state.csrfToken`, and only then is the session saved.

Pages that render the token work as before. A single-page app that never asked for
the token, and relied on it being in the session, needs a route that reads it:

```ts
// After: the client calls this before its first POST
app.get('/csrf', (ctx) => ({ csrfToken: ctx.state.csrfToken }))
```

Read the token in a handler or in middleware registered after the session
middleware. If it is read for the first time in `app.onError`, it is not saved.

### Idempotency keys ignore the spelling of the path

`/pay`, `/pay/` and `//pay` reach the same route and now share one
`Idempotency-Key`. They used to run the handler once each. There is nothing to
edit. A response that 0.0.6 stored for a path with a trailing slash, a double slash
or percent-escapes is not found after the upgrade, so a client that repeats such a
request across the upgrade runs it again. If that matters to you, upgrade at a quiet
time.

### Slow readers must take 64 KB per timeout

Over HTTP/1.1, `responseStallTimeoutMs` (default 120 s) used to accept any progress.
A client must now take 64 KB of a response in that time, or all of what is left, as
over HTTP/2. That is about 0.5 KB per second. Raise the value if you serve slower
clients.

## Companion packages

### `ingenium-auth`: `raw` has no padding

Some clients add `=` to the signature of a token. `ctx.jwt.raw` and
`verifyJwt().raw` are now returned without it, and a signature with the wrong
amount of padding is refused.

If you keep a list of revoked tokens, use the `jti` claim. A token signed with
ES256, ES384 or ES512 has a second valid form that anyone who holds it can compute,
and that form has another `raw`.

```ts no-check
// Before
if (await revoked.has(ctx.jwt.raw)) ctx.halt(401)
```

```ts no-check
// After: put a unique `jti` into every token you issue
if (!ctx.jwt.payload.jti || await revoked.has(ctx.jwt.payload.jti)) ctx.halt(401)
```

### `ingenium-redis`

- `RedisRateLimitStore`: see [rate limiters](#rate-limiters-count-under-a-name). The
  name is part of the key, so several limiters can share one store, and all counters
  start again once at the upgrade.
- `RedisQueueStore`: `retry()` and `fail()` are ignored while another worker holds
  the job. This concerns maintenance scripts. Wait until the lease has run out
  (`visibilityTimeoutMs`, default 5 minutes).

- `RedisSessionStore`: `rename()` and `destroy()` are scripts now. If you use a
  Redis ACL, the store needs `EVAL`, which `replace()` already used in 0.0.6. A
  logout with the old session id works for one minute after `regenerate()`. On
  Redis Cluster the store uses single commands instead; the
  [README](../packages/ingenium-redis/README.md#redissessionstore) says what that
  weakens.

### Session stores of your own

A logout can arrive with a session id that `regenerate()` has just replaced. To end
that session, `rename()` should remember the new id for about a minute and
`destroy()` should follow it. A store without this works as before. See
[`SessionStore`](./api/middleware.md#sessionstore).

### `ingenium-cli`

`ingenium new` stops with exit code 1 if `./<name>` or its `@scope` folder is a
symbolic link. Run it in the real location. Names that Windows cannot use for a
folder, such as `con` or `nul`, and names that end in a dot are refused.
