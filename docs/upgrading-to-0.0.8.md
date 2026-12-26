# Upgrading to 0.0.8

0.0.8 adds features and fixes one way to skip middleware on a path prefix. Your
own code only has to change if you use `ingenium-compat`. The full list is in
the [changelog](../CHANGELOG.md#008---2026-12-26).

Coming from 0.0.6 or earlier? Read [Upgrading to 0.0.7](./upgrading-to-0.0.7.md)
first.

## Before you start

- **Upgrade all `ingenium*` packages in one step.** The companion packages accept
  only `ingenium` 0.0.8 and later 0.0.x releases.

  ```sh
  npm install ingenium@0.0.8
  # and those of these that you use:
  npm install ingenium-auth@0.0.8 ingenium-redis@0.0.8 ingenium-compat@0.0.8 ingenium-bun@0.0.8
  ```

- **Run your type checker.** Two type changes can show up, see
  [Types](#types).

## Security

`app.use('/admin', auth)` did not run for a route whose pattern is written with
an escaped slash or a backslash, such as `app.get('/admin%2Fx', ...)` or
`app.get('/admin\\x', ...)`. 0.0.8 closes that. If you have such a route, check
what it served in the meantime.

Also check for middleware that decides from `ctx.path` with a string
comparison, such as `ctx.path.startsWith('/admin')`. A request for
`//admin/x` gets past it and still reaches the route `/admin/x`. This is not
new, and 0.0.8 does not change it. Mount such a guard on a prefix instead:
`app.use('/admin', guard)`.

One related case is known and not fixed: a middleware prefix that itself
contains an escaped slash followed by a constrained param. Do not write
prefixes with escaped slashes.

## If you use `ingenium-compat`

- **Error-handling middleware throws at startup.** `expressCompat((err, req, res, next) => ...)`
  now throws a `TypeError`. It never worked: every request answered 500. Move the
  logic to `app.onError`.

  ```ts
  // before
  app.use(expressCompat(errorHandler))
  // after
  app.onError((err, ctx) => ctx.json({ error: String(err) }, 500))
  ```

- **Responses of wrapped middleware changed** to what Express sends:
  - `res.set('Content-Type', 'text/plain')` and `res.type('text/plain')` send
    `text/plain; charset=utf-8`.
  - `res.redirect()` sends a short body and `Vary: Accept`.
  - 204 and 304 replies carry no `Content-Type`.
  - A middleware that ended a request with an http-errors 5xx status keeps that
    status. `connect-timeout` answers 503 where it answered 500.

  Update tests that compare such responses byte for byte.

- **Passport session logins work.** If you worked around lost logins, for
  example by copying `req.user` by hand, you can remove that.
- **Check your middleware in the [support table](./express-middleware-support.md).**
  It lists the versions tested and the caveats for each package.

## Header values

`ctx.set()` now throws for a value that Node cannot put in a header: a control
character, or a character outside Latin-1.

```ts
// before: the handler finished, then the client got a bare 500
ctx.set('x-user-name', user.name)               // 'Zoë ✓'
// after: throws here. Encode what may hold such characters:
ctx.set('x-user-name', encodeURIComponent(user.name))
```

Nothing changes for values that were sent successfully before.

## Types

- **`ctx.params` on a path with a literal tail.** On `/orgs/:org/users`,
  `ctx.params.org` is now `string`. It was `string | undefined`, and any other
  name was accepted. Code that read a name the path does not have no longer
  compiles.
- **Route options and middleware are separate overloads.** A value typed
  `RouteOptions | IngeniumMiddleware` can no longer be passed as the second
  argument of a verb. Pass one or the other.

## Route options

`params`, `query`, `body` and `filterResponse` are now built-in keys, next to
`response`. If you registered a declarator under one of these names with
`app.declare()`, it keeps working and takes the key on your app.

A validator in `response` used to throw at registration. It is now accepted
and enforced: the handler's JSON is run through it. If you were waiting to put
validators there, read [route-schemas.md](./api/route-schemas.md) first, in
particular what happens for a status that a status map does not list.

## New in this release

Nothing here is on unless you use it.

| Feature | Start here |
|---|---|
| One schema per route, response filtering | [route-schemas.md](./api/route-schemas.md) |
| Route contracts and the typed client | [client.md](./api/client.md) |
| Request IDs and the access log | [observability.md](./api/observability.md) |
| OpenTelemetry tracing | [`ingenium-otel`](../packages/ingenium-otel) |
| Moving an Express app | [migration guide](./migration-guide.md#automated-migration-ingenium-migrate) |

All of these are experimental. See the stability table in the
[roadmap](./roadmap.md#stability-by-area).
