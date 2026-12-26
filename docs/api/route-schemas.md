# Route schemas: `params`, `query`, `body`, `response`

Declare a route's shape once, in its options. The same four values validate the request, type the handler, fill the OpenAPI document and check what the handler sends back. Design and trade-offs: [ADR 0008](../adr/0008-route-schemas-and-response-filtering.md).

```ts
import { z } from 'zod'

const User = z.object({ id: z.number(), name: z.string() })

app.post(
  '/orgs/:org/users',
  {
    params: z.object({ org: z.coerce.number() }),
    query: z.object({ notify: z.enum(['yes', 'no']).default('no') }),
    body: z.object({ name: z.string().min(1) }),
    response: { 201: User },
  },
  async (ctx) => {
    const { org } = ctx.valid.params      // number
    const { name } = ctx.valid.body       // string
    const row = await db.users.insert({ org, name })
    return ctx.json(row, 201)             // sent as { id, name }, whatever else `row` has
  },
)
```

Each value is a validator: a [Standard Schema](./schema.md), an object with `safeParse`, or an object with `parse`.

## Options

| Key | Validates | Result | In the OpenAPI document |
|---|---|---|---|
| `params` | `ctx.params` | `ctx.valid.params` | refines the path parameters |
| `query` | the query string, as `ctx.query.parse()` does | `ctx.valid.query` | `in: query` parameters |
| `body` | the JSON body, as `ctx.body.json()` does | `ctx.valid.body` | the request body |
| `response` | JSON the handler sends | the validator's output is sent | the responses |
| `filterResponse` | `false` turns the response check off | | |

A plain JSON Schema object in `params`, `query` or `body` throws a `TypeError` at registration: it cannot be run. Use `parameters` and `requestBody` to document without validating.

A declarator registered under `params`, `query`, `body` or `filterResponse` with `app.declare()` keeps that name on the app.

## Input

- The schemas run in the order `params`, `query`, `body`, after all middleware of the route and before the handler. A guard that answers 401 does so before the body is parsed.
- The first failure answers 422 with `IngeniumValidationError` and its `fields` map. The handler does not run.
- `ctx.valid` holds the outputs. A slot without a schema is `undefined`. On a route without schemas it is one shared frozen object whose three slots are `undefined`.
- `ctx.params`, `ctx.query` and `ctx.body` are unchanged. `ctx.params.org` is still the string from the path.

## Response

A validator in `response` is run on the JSON the handler sends. The **output** of the validator is what goes on the wire, so a validator that drops unknown keys (the default for `z.object`) keeps unlisted fields from leaving.

| `response` value | Checked |
|---|---|
| a validator | every 2xx response |
| `{ 200: A, 404: B }` | each listed status against its entry, exact code first, then the class (`2XX`), then `default` |
| a plain JSON Schema, or a map of them | nothing. Documentation only |

- **Map keys:** status codes (`200`), classes (`'2XX'`) and `default`, which stands for every status without an entry of its own. A map that holds a validator and any other key throws a `TypeError` at registration, so a typo cannot switch the check off.
- **Unlisted 2xx in a map without `default`:** an error. Add the status or the body leaves unchecked.
- **Unlisted other statuses:** pass. Error bodies have shapes that routes do not declare.
- **A mismatch:** 500 with code `RESPONSE_VALIDATION_FAILED` and the fixed message `Response did not match the route schema`. The details are on `error.issues` for `onError` hooks and are not sent to the client.
- **What is checked:** a returned object or array, `ctx.json()`, `ctx.jsonWithEtag()` (and `respondJsonWithEtag()`), and `ctx.halt(status, object)`.
- **A status set after the body:** `ctx.json(row, 400); ctx.status(200)` is a 500. The body was judged under the status it was written with, and may not leave under one that needs a check it did not get.
- **What is not:** `ctx.send()`, `ctx.text()`, `ctx.html()`, streams, and anything written outside the handler: by a middleware of the route (inline or `app.use`), by `app.onError`, `onError` hooks, `after` filters or the default error boundary. The schema describes what the handler answers; a guard's 401 is not that.
- **Asynchronous validators:** work for a returned value. `ctx.json()` cannot wait for one and answers 500; return the value instead.
- **Cost:** one validation per response. This is a safety check, not a faster serialiser. `filterResponse: false` keeps the schema for types and documentation and sends the value as it is.

## Types

```ts
app.get('/users/:id', { response: User }, (ctx) => ({ id: 1 }))
//                                                  ^ error: `name` is missing
```

- `ctx.valid.params`, `ctx.valid.query` and `ctx.valid.body` have the validators' output types.
- The handler's return type is the **input** type of the response validator, or `void` for handlers that call `ctx.json()`.
- A missing or mistyped field is a compile error. An extra field is not: TypeScript accepts a wider object in a return position. The validator removes it at run time.
- Inside `app.scope()` and plugins the options work and type the same way. `ctx.params` there also accepts names that the scope prefix may add.

Exported types: `RouteSchema`, `RouteSchemaOptions`, `SchemaHandler`, `SchemaHandlerReturn`, `ResponseBodyOf`, `ValidOf`, `ValidatedInput`, `AnyValidator`, `InferInput`, `InferOutput`.

## OpenAPI

`generateOpenApi()` converts the validators when it builds the document, in the order described in [app.md](./app.md#openapi). A validator that cannot be converted leaves an `x-schema-source` marker in place of the schema and adds no parameters. It is never serialized itself.

An explicit `requestBody` replaces what `body` would produce. An entry in `parameters` with the same `in` and `name` refines the one generated from `query` or `params`.

## With a contract

`defineRoute()` holds the same options apart from the handler, for a client to share. See [client.md](./client.md).
