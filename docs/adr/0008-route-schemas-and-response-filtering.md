# ADR 0008: Route schemas and response filtering

## Status
Accepted (2026-12-26). Extends [ADR 0003](0003-handler-return-value-reflection.md).

## Context
A route's shape was declared in up to three places: a validator passed to
`ctx.body.json(schema)` inside the handler, a hand-written type for what the
handler reads, and a JSON Schema for the OpenAPI document. Nothing tied them
together, and an inline validator in the route options threw at registration.

Nothing checked the response at all. A handler that returns a database row
sends every column, including the ones added next month.

## Decision
Four route options make up the route's schema: `params`, `query`, `body` and
`response`. Each takes a validator (Standard Schema, Zod-style `safeParse`, or
`parse`).

**Input.** The three input schemas run before the handler. Their outputs are on
`ctx.valid`, a new context field that follows the pool rules (declared with an
initialiser, reset by reassignment to a frozen sentinel). `ctx.params`,
`ctx.query` and `ctx.body` are unchanged.

Validation wraps the handler. It is not a middleware, so it runs after every
middleware of the route: a guard answers 401 before the body is parsed, and an
unauthenticated caller learns nothing about the expected shape.

**Response.** A validator in `response` is run on the JSON the handler sends,
and the validator's output is what goes out. With a validator that drops
unknown keys, which is the default in Zod, a field that the schema does not
list cannot leave.

- A single validator covers every 2xx status.
- A map (`{ 201: User, 404: Problem }`) is checked per status, exact code
  first, then the class (`2XX`).
- `default` in a map stands for every status without an entry of its own. A
  map that holds a validator and any key that is not a status or `default`
  throws at registration: read as a plain schema, one typo turned the check off.
- A 2xx status that the map does not list is an error. `ctx.json(row, 201)` on
  a route that only declares 200 would otherwise leave unchecked.
- Other statuses that are not listed pass. Error bodies are written by hand
  and by the framework in shapes no route declares.
- A mismatch is a 500 with code `RESPONSE_VALIDATION_FAILED`. The details are on
  `error.issues` for `onError` hooks and are not sent to the client.
- `filterResponse: false` keeps the schema for types and documentation only.

The filter covers a returned value, `ctx.json()`, `ctx.jsonWithEtag()` and a
JSON body given to `ctx.halt()`. A status that changes after the body was
written is compared with the one the body was judged under when the handler
is done. It
is on the context only while the handler runs, and steps aside once the request
has timed out, so the error boundary, `onError` hooks and `after` filters are
never held to a route's schema. `ctx.send()`, `ctx.text()` and streams are not
JSON and are not checked.

`ctx.json()` is synchronous and cannot wait for an asynchronous validator. It
refuses with a 500 instead of sending an unchecked body. A returned value is
awaited and works with either kind.

**Documentation.** The same values go to the OpenAPI descriptor, and the
generator converts them when the document is built. `body` becomes the request
body, `query` becomes query parameters, `params` refines the path parameters.
An explicit `requestBody` or `parameters` entry still wins.

**Types.** The verbs take a third overload whose handler sees
`ctx.valid` typed from the schemas and whose return type is the input side of
the response validator. This catches a missing or mistyped field. It cannot
catch an extra one, because TypeScript accepts a wider object in a return
position; that is what the run-time filter is for.

## Compatibility
- A plain JSON Schema in `response` or `requestBody` is documentation only, as
  before.
- A validator in `response` or `requestBody` used to throw at registration. It
  is now accepted. In `response` it is also enforced.
- `app.declare('body' | 'query' | 'params' | 'filterResponse', ...)` keeps
  working: a declarator registered under one of those names takes the key.

## Cost
Routes without schema options keep their original handler: no wrapper, no
extra work. `ctx.json()` gains one field load and comparison. A route with a
response validator pays for one validation per response, which is slower than
sending the value as it is. This is a safety feature, not a faster serialiser.

## Rejected
- **Validation as a middleware.** It would run before the positional middleware
  of the same route, so before its guards.
- **Filtering from a plain JSON Schema.** It needs a JSON Schema implementation
  in the core, and a partial one that skips `allOf` or `$ref` would strip too
  little without saying so.
- **Passing unlisted 2xx statuses.** The first handler that changes its status
  code would turn the filter off for that route.
- **Sending the response and logging the mismatch.** The mismatch is the leak.
