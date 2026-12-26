# Routing — `Router`, path syntax, `ExtractParams`

The router is a radix trie matched at request time. Registrations are journaled, not eagerly composed; the trie is rebuilt the first time a request arrives (or when `app.compose()` is called explicitly). Every leaf in the trie holds a per-method composed middleware-plus-handler chain.

## `Router()` — factory

```ts
import { Router } from 'ingenium'
// or: const Router = ingenium.Router

const router = Router()
```

Constructs a fresh `Router`. `Router()`, `new Router()` and `ingenium.Router()` all do the same. There are no arguments.

## `Router` instance API

```ts
class Router {
  use(mw: IngeniumMiddleware): this
  use(prefix: string, mw: IngeniumMiddleware | Router): this

  get(path, ...middleware, handler): this
  // the same for post, put, patch, delete, head and options

  route(path): RouteBuilder     // chainable: .get(h).put(h).delete(h).all(h)
  method(method: HttpMethod, path: string, ...middleware, handler): this
}
```

`Router` has the same registration surface as `IngeniumApp` — minus dispatch (`handle`, `listen`), plugins (`register`, `decorate`, `hooks`), the declarative options object, and the error handler (`onError`). Routers are pure registration; the parent app owns runtime concerns.

`use(prefix, value)` accepts either middleware or a sub-router. Throws `TypeError` for any other shape.

## Mount semantics

When you `app.use('/api', router)` (or `parent.use('/api', router)`), the parent flattens `router`'s journal at compose time, prepending `/api` to every entry:

- `router.get('/users')` becomes `/api/users` in the parent's trie.
- Middleware that was global inside `router` becomes scoped to the `/api` prefix in the parent.
- Middleware mounted inside `router` at `/v1` becomes `/api/v1` in the parent.
- Sub-routers compose recursively.

Prefix normalization: leading `/` is added if missing, trailing `/` is stripped, and `''`/`'/'` mean "no prefix" (used internally when a router is its own root).

## Guard by prefix, not by reading the path

`ctx.path` is the path as the client sent it. The router is more lenient than a string comparison: it skips empty segments, so `//admin/x` reaches the route `/admin/x`, and a `:param` route receives its segment decoded.

```ts
// Can be bypassed: for `//admin/x`, `ctx.path` does not start with '/admin'.
app.use((ctx, next) => (ctx.path.startsWith('/admin') ? requireAdmin(ctx, next) : next()))

// Holds for every spelling the router accepts.
app.use('/admin', requireAdmin)
```

`app.use(prefix, mw)`, `app.scope(prefix, ...)`, a mounted router and `before(pattern, ...)` compare the prefix the way the router reads the path, and are covered by the fuzz tests. A check written by hand is not. If a middleware has to look at the path itself, compare segment by segment after dropping empty ones, and treat a request it cannot classify as protected.

## Path syntax

`:` and `*` have a meaning only at the start of a segment. `/v:version` and `/things:batchGet` are literal paths without params.

A path is one string. A `RegExp` or an array of paths, which Express accepts, throws a `TypeError` at registration: turned into text it would become a route nobody asked for, and a guard registered that way would protect nothing.

| Token | Meaning | `params` value |
|---|---|---|
| `/static` | Literal segment. | n/a |
| `/:name` | Required named param. Matches one path segment (no `/`). | `params.name: string` |
| `/:name?` | Optional named param. Matches zero or one segment. When it is missing, the key is absent from `params`. | `params.name?: string` |
| `/:name(regex)` | Constrained param. Matches one segment **only if** it fully matches `regex` (anchored). Otherwise the router tries the next candidate. Nothing may follow the closing parenthesis, see below. | `params.name: string` |
| `/*name` | Greedy wildcard tail. Matches the rest of the path including `/`. | `params.name: string`; for a bare `*`, `params.wildcard` |

Examples:

```ts
router.get('/users/:id',           handler)   // /users/42
router.get('/users/:id?',          handler)   // /users  AND  /users/42
router.get('/files/*path',         handler)   // /files/a/b/c.png  → params.path = 'a/b/c.png'
router.get('/blog/:year/:slug',    handler)   // /blog/2025/hello
```

A constraint is the last thing in its segment. `/files/:name([a-z]+).json` throws when the app is composed; make the text part of the pattern, as in `/files/:name([a-z]+\\.json)`. The value then includes the `.json`.

Param values are URL-decoded, so `:name` can hold a `/` that the client sent as `%2F`. Add a constraint, or check the value, before you use it in a file path or another URL.

### Optional params

- With several in a row, only the last ones can be missing: `/:year?/:month?` serves `/`, `/2026` and `/2026/12`.
- A route you register for the shorter path always wins, in either order. With `/users` and `/users/:id?`, `GET /users` goes to the first.
- An optional param directly followed by a required one (`/:a?/:b`) is ambiguous and throws when the app is composed.

### Precedence and backtrack

When multiple branches could match, the trie chooses in this order:

1. **Static** segments win over params.
2. **Param** segments win over wildcards.
3. **Wildcard** is last resort.

If the chosen branch leads nowhere, the matcher goes back and tries the next one, at every level. With `/users/me/x` and `/users/:id/y`, the path `/users/me/y` reaches the second route. With `/files/:scope` and `/files/*path`, `/files/foo` resolves to `:scope` and `/files/foo/bar` to `*path`.

A route that has no handler for the request method also counts as leading nowhere. Only when no matching route serves the method do you get a 405, whose `Allow` header lists the methods of all of them. See [ADR 0007](../adr/0007-router-backtracking-and-optional-params.md).

### `HEAD`

`GET` routes answer `HEAD` requests with the same status and headers and no body. Register a `HEAD` handler if you want to skip the work of building the body.

## `HttpMethod` and `HTTP_METHODS`

```ts
type HttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'HEAD' | 'OPTIONS'

const HTTP_METHODS: readonly HttpMethod[] = [
  'GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS',
] as const
```

The string union and the corresponding readonly array. Both are exported from `'ingenium'`. Useful for iterating every method when wiring per-method middleware or for typing `app.method(...)` arguments.

## `ExtractParams<Path>`

A template-literal type that recursively extracts named params from a path string. **Applied automatically** by every verb registration on both `Router` and `IngeniumApp` — handlers receive `IngeniumHandler<ExtractParams<P>>` so `ctx.params` is narrowed without any manual annotation:

```ts
app.get('/users/:id/posts/:slug?', (ctx) => {
  ctx.params.id      // string
  ctx.params.slug    // string | undefined
  ctx.params.bogus   // TS error — not in the path
})
```

The type is exported, in case you need the param shape without a handler.

Examples:

```ts
type A = ExtractParams<'/users/:id'>
// { id: string }

type B = ExtractParams<'/users/:id/posts/:slug?'>
// { id: string; slug?: string | undefined }

type C = ExtractParams<'/files/*path'>
// { path: string }

type D = ExtractParams<'/health'>
// Record<string, never>

type E = ExtractParams<'/v/:version(\\d+)/*'>
// { version: string; wildcard: string }
```

A path that is only known at runtime gives `Record<string, string>`. So does a path without params in a handler on `app`, which lets you write `ctx as IngeniumContext & { user: User }`. Inside a scope or plugin the type also allows other names, because the prefix can contain params.

Inline regex constraints (`/users/:id(\\d+)`) are enforced at runtime: the whole segment must match the pattern, or the route doesn't match. See [ADR 0006](../adr/0006-param-constraints.md). Routes without a constraint pay nothing for this.

Known limitation: the constrained param value is still typed (and returned) as `string`, not `number`. Type-level narrowing of numeric constraints to `number` (and the matching runtime coercion) is deferred — see the roadmap.
