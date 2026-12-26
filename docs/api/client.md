# Route contracts and the typed client

A contract describes a route as plain data. The server implements it, a client calls it, and both are typed from the same value. Design and trade-offs: [ADR 0009](../adr/0009-route-contracts-and-typed-client.md).

```ts
// contracts.ts: imported by the server and by the front end
import { z } from 'zod'
import { defineRoute } from 'ingenium/client'

const User = z.object({ id: z.number(), name: z.string() })

export const getUser = defineRoute('GET', '/users/:id', { response: User })
export const createUser = defineRoute('POST', '/users', {
  body: z.object({ name: z.string().min(1) }),
  response: { 201: User },
})
```

```ts
// server.ts
import { ingenium } from 'ingenium'
import { getUser, createUser } from './contracts.ts'

const app = ingenium()
app.implement(getUser, (ctx) => db.users.find(ctx.params.id))
app.implement(createUser, async (ctx) => ctx.json(await db.users.insert(ctx.valid.body), 201))
```

```ts
// front end
import { createClient } from 'ingenium/client'
import * as contracts from './contracts.ts'

const api = createClient(contracts, { baseUrl: 'https://api.example.com' })

const res = await api.getUser({ params: { id: '42' } })
if (res.ok) res.data.name        // string
else console.error(res.status, res.data)
```

Keep contract modules free of server imports. They should import validators and `ingenium/client`, nothing else.

## `defineRoute(method, path, schema?)`

Returns a frozen `{ method, path, schema }`. `schema` takes the [route schema options](./route-schemas.md) and may carry OpenAPI keys such as `tags` and `summary`. Throws a `TypeError` for an unknown method, an empty path or a schema that is not an object.

Exported from both `ingenium` and `ingenium/client`.

## `app.implement(contract, ...middleware, handler)`

Registers the handler for a contract. Equivalent to `app.method(contract.method, contract.path, contract.schema, ...)`, with the handler typed from the contract.

```ts
app.implement(getUser, handler)
app.implement(getUser, requireLogin, handler)
app.implement(getUser, { auth: ['admin'], tags: ['users'] }, handler)
```

- An options object may hold declarator keys and OpenAPI keys.
- A schema key in the options (`params`, `query`, `body`, `response`, `filterResponse`) throws: the contract is the only place for them.
- Only on the app. `app.scope()` has no `implement`, because the scope prefix would change the path the client calls.

## `createClient(contracts, options)`

`contracts` is an object of contracts. The client has one function per key.

| Option | Type | Notes |
|---|---|---|
| `baseUrl` | `string` | Required. Origin and optional prefix. Trailing slashes are removed. A path alone works in a browser. A query string or fragment throws. |
| `fetch` | `(url, init) => Promise<Response>` | Defaults to the global `fetch`. |
| `headers` | object, or a function returning one (may be async) | Sent with every request. The function runs per request. |
| `init` | `RequestInit` without `method`, `headers`, `body`, `signal` | For `credentials`, `mode`, `cache`. |
| `validateResponse` | `boolean` | Default `false`. Runs the contract's response validator on 2xx bodies. |

### Call input

| Field | Type | Required when |
|---|---|---|
| `params` | from the path (`:id` gives `{ id: string }`) | the path has a required param |
| `query` | the input type of the `query` validator, or a free object | the validator has a required key |
| `body` | the input type of the `body` validator | the contract has a `body` validator |
| `headers` | `Record<string, string>` | never. Replaces a default header of the same name, in any case |
| `signal` | `AbortSignal` | never |

The argument itself is optional when nothing in it is required.

### Result

```ts
type Result =
  | { ok: true;  status: number; data: Output; headers: Headers; response: Response }
  | { ok: false; status: number; data: unknown; headers: Headers; response: Response }
```

- `ok` is `true` for 2xx. `data` then has the output type of the response validator. With a status map, `status` and `data` are a union over the listed 2xx entries.
- For any other status `data` is `unknown`: the body may come from the framework's error boundary, a proxy or a load balancer.
- `data` is the parsed JSON for a JSON content type, the text for anything else, and `undefined` for an empty body, 204, 205, 304 and `HEAD`.
- A connection failure or an abort rejects, as `fetch` does.
- `IngeniumClientError` is thrown for a body that declares JSON and does not parse, and for a failed `validateResponse` (with `issues`).

### How requests are built

- The pattern is split into segments the way the server's router splits it, constraints included.
- Path params are percent-encoded. A value of `.` or `..`, or an empty value, throws a `TypeError`: a URL parser would remove the segment and the request would reach another route.
- A wildcard param (`*path`) keeps its slashes. Each piece is encoded and checked the same way.
- In `query`, an array repeats the key and `undefined` or `null` is left out.
- `body` is sent as JSON with `content-type: application/json`. A body on `GET` or `HEAD` throws.
- `accept: application/json` is sent unless a header replaces it.

## Limits

- Response types describe what the validator outputs on the server. A `Date` there is a string in JSON. Describe JSON values, or turn on `validateResponse` with a schema that parses them back.
- Without `validateResponse` the result types rest on trusting the server.
- The client does not retry, time out or cache. Pass a `fetch` wrapper or a `signal` for those.
