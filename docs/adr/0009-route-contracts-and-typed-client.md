# ADR 0009: Route contracts and the typed client

## Status
Accepted (2026-12-26). Builds on [ADR 0008](0008-route-schemas-and-response-filtering.md).

## Context
A front end that calls an Ingenium server had no types for it. The usual
answers are to generate a client from the OpenAPI document, or to derive the
client's types from the server's app object.

Deriving from the app object needs every route registration to change the
type of the app, which only works for chained calls and is lost inside
plugins, scopes and loops. It also needs the client to import the server
module. That import is meant to be type-only, and one value import by mistake
puts the handlers and what they import into the browser bundle.

## Decision
A **contract** is plain data: method, path and the route's schema options.

```ts
export const getUser = defineRoute('GET', '/users/:id', { response: User })
```

The server registers a handler for it with `app.implement(contract, handler)`.
The handler is typed exactly as with the inline options of ADR 0008. An options
object may add declarators and OpenAPI keys. It may not contain a schema key:
the client is typed from the contract, and a second definition would let the
two sides disagree without a compile error.

The client is `createClient(contracts, options)` from `ingenium/client`. It
has one function per contract. Input is typed from the path and the input side
of the validators. The result is a union discriminated by `ok`: a 2xx answer
has the contract's response type, anything else has `unknown`, because an
error body can come from the framework, a proxy or a load balancer.

`ingenium/client` is a separate bundle with no Node built-in and no read of
`process`. Its declaration file does not reach `node:` types either, so it
compiles in a project without `@types/node`.

## Security notes
- Path params are percent-encoded, and a value of `.` or `..` is refused. URL
  parsers remove dot segments before the request is sent, so `..` as a user id
  would otherwise call a different endpoint.
- A wildcard value keeps its slashes and each piece is checked the same way.
- The client object has no prototype, so a contract may have any name and a
  typo reads as `undefined`.
- Response validation in the client is opt-in (`validateResponse`). Without
  it the result types rest on trusting the server.

## Limits
- `app.implement` exists on the app only. Inside `app.scope()` the prefix
  would change the path and the client would call an address nobody serves.
- Response types describe the validator's output. A schema that outputs a
  `Date` produces a string on the wire; use `validateResponse` with a schema
  that parses it back, or describe JSON values.
- Errors are untyped by design.

## Rejected
- **Types from `typeof app`.** See Context.
- **Only documenting OpenAPI code generation.** It works today with any
  generator and stays available. It adds a build step and a generated file to
  keep in sync, for projects that already share a TypeScript codebase.
