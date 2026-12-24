# Plugins

Ingenium ships a minimal plugin system: a plugin is a function that mutates
an app, and plugins compose via lifecycle hooks and per-request decorators.

## Plugin signature

```ts
// type IngeniumPlugin<O = void> = (target: PluginTarget, opts: O) => void | Promise<void>

await app.register(myPlugin, opts)   // when the plugin requires options
await app.register(myPlugin)         // when the plugin takes no options
```

Plugins are invoked immediately and may be async. Register them BEFORE the
first request — registering after composition sets the dirty bit and forces a
recompose on the next request.

`PluginTarget` is implemented by both `IngeniumApp` and `ScopedApp` (returned
by `app.scope(...)`). A plugin only uses the members of `PluginTarget`, which
means the same plugin works whether it's registered globally or inside a scope:

```ts
const metrics: IngeniumPlugin = (target) => {
  target.use(async (ctx, next) => {
    const t0 = Date.now()
    await next()
    metricsClient.timing(ctx.path, Date.now() - t0)
  })
}

await app.register(metrics)                        // global — every request
app.scope('/api', async (s) => { await s.register(metrics) })   // scoped: only /api
```

See [app.md `#app.scope`](./api/app.md#appscopeprefix-register--plugin-scoping) for the full scoping surface and the decorator caveat (decorators register globally even when called from inside a scope).

## Lifecycle order

For a single request, hooks fire in this fixed order:

```
onCompose            (before the first request, and again after a later registration)
onRoute              (per route, during compose)
  ── per request ──
onRequest            (sequential, in registration order)
[decorators applied]
[middleware + handler]
onResponse           (only on success and in time, also when middleware answered without a route)
onError              (only on throw — observation only; boundary still writes)
```

`onError` is **observation only**. The framework's error boundary owns the
response; throws inside an `onError` listener are swallowed so observers can't
mask the original error. To change the response, use
[`app.onError`](./api/errors.md#customizing-with-apponerror).

`onRequest` runs before the decorators are applied, so it cannot read them.

The client waits for hooks. With `requestTimeoutMs` set, `onRequest` and `onResponse`
hooks count towards it, and a request that exceeds it gets a 503. `onError` hooks and
`app.onError` together get one more period of the same length.

## Async plugins

A plugin may be async, for example to connect to a database. The app answers no
request before all plugins have finished, so guards that a plugin adds are always in
place. If a plugin rejects, `listen()` fails; wrap `await app.register(...)` in
`try`/`catch` for a plugin that is optional.

## decorate vs decorateRequest — cost

```ts
app.decorate('user', (ctx) => findUser(ctx.headers.authorization))   // lazy
app.decorateRequest('startedAt', () => Date.now())                   // eager
```

- `decorate(name, fn)` installs a getter. The factory runs the **first time**
  `ctx[name]` is read, and the result is kept for the rest of the request.
  Use this when the value is expensive (DB lookups) or might never be read on
  some routes.

- `decorateRequest(name, fn)` runs the factory at the start of **every** request
  and assigns the value directly. Use this for cheap values that nearly every
  handler reads (timestamps, request IDs).

Without request hooks and decorators the framework skips this work entirely.
With a decorator, each request gets a new context instead of a pooled one, so that
no value can reach another request. For a value that only your middleware and
handlers use, `ctx.state` is cheaper.

## Module augmentation pattern

To make decorated values appear in TypeScript intellisense:

```ts
declare module 'ingenium' {
  interface IngeniumContext {
    user: User
    requireAuth: () => void
  }
}
```

## Example: auth plugin

```ts
import { createHash, timingSafeEqual } from 'node:crypto'
import type { IngeniumPlugin } from 'ingenium'
import { IngeniumUnauthorizedError } from 'ingenium'

interface AuthOpts { token: string; user: User }

const sha = (s: string) => createHash('sha256').update(s).digest()

export const authPlugin: IngeniumPlugin<AuthOpts> = (app, opts) => {
  app.hooks.onRequest((ctx) => {
    ctx.state.authValid = timingSafeEqual(
      sha(ctx.headers.authorization ?? ''), sha(`Bearer ${opts.token}`),
    )
  })

  app.decorate('user', (ctx) => ctx.state.authValid ? opts.user : null)

  app.decorate('requireAuth', (ctx) => () => {
    if (!ctx.state.authValid) throw new IngeniumUnauthorizedError()
  })
}

// Usage
await app.register(authPlugin, { token: process.env.TOKEN!, user })
app.get('/me', (ctx) => {
  ctx.requireAuth()
  return { user: ctx.user }
})
```

This shows the plugin API. For real JWT and API-key checks, use
[`ingenium-auth`](../packages/ingenium-auth).
