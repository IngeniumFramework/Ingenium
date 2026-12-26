// Types only, and nothing from Node: `ingenium/client` is typed from this file.

/**
 * The schema part of a route's options. One declaration drives four things:
 * validation before the handler, the handler's types, the OpenAPI document,
 * and the check on what the handler sends back.
 *
 * `params`, `query` and `body` take a validator (Standard Schema, Zod-style
 * `safeParse`, or anything with `parse`). `response` takes a validator, or a
 * map from status code to validator. A plain JSON Schema object in `response`
 * is documentation only, as it has always been: nothing in the framework can
 * run it.
 */
export interface RouteSchema {
  /** Validates `ctx.params`. The result is `ctx.valid.params`; `ctx.params` keeps the raw strings. */
  params?: unknown
  /** Validates the query string. The result is `ctx.valid.query`. */
  query?: unknown
  /** Validates the JSON request body. The result is `ctx.valid.body`. */
  body?: unknown
  /** Validates JSON the handler returns or passes to `ctx.json()`, and sends the validator's output. */
  response?: unknown
  /**
   * `false` keeps `response` for types and documentation and sends the
   * handler's value unchecked. For a route where validating every response
   * costs more than the guarantee is worth.
   */
  filterResponse?: boolean
}

/** Route options with schemas: the schema keys, plus declarator and OpenAPI keys. */
export type RouteSchemaOptions = RouteSchema & { [key: string]: unknown }
