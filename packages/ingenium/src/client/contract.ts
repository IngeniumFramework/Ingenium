import type { RouteSchemaOptions } from '../router/route-schema-types.ts'
import type { HttpMethod } from '../router/types.ts'

/**
 * A route described apart from its handler: method, path and schemas. The
 * server implements it with `app.implement(contract, handler)` and a client
 * calls it through `createClient()`, so both sides are typed from one value.
 *
 * It is plain data on purpose. A client that derived its types from the app
 * object would have to import the server module, and one stray value import
 * there puts the handlers, the database driver and their secrets in a browser
 * bundle. A contract module imports validators and nothing else.
 */
export interface RouteContract<
  M extends HttpMethod = HttpMethod,
  P extends string = string,
  S extends RouteSchemaOptions = RouteSchemaOptions,
> {
  readonly method: M
  readonly path: P
  readonly schema: S
}

const METHODS: ReadonlySet<string> = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'])

/**
 * Declare a route contract. Checks the method and path here, where the
 * mistake is, and not later inside `app.implement()` or a client call.
 *
 * @example
 * export const getUser = defineRoute('GET', '/users/:id', { response: User })
 */
export function defineRoute<M extends HttpMethod, P extends string, const S extends RouteSchemaOptions = {}>(
  method: M,
  path: P,
  schema?: S,
): RouteContract<M, P, S> {
  if (typeof method !== 'string' || !METHODS.has(method)) {
    throw new TypeError(`defineRoute: unknown method ${JSON.stringify(method)}`)
  }
  if (typeof path !== 'string' || path.length === 0) {
    throw new TypeError('defineRoute: path must be a non-empty string')
  }
  if (schema !== undefined && (schema === null || typeof schema !== 'object' || Array.isArray(schema))) {
    throw new TypeError(`defineRoute('${method}', '${path}'): schema must be an object`)
  }
  return Object.freeze({ method, path, schema: (schema ?? {}) as S })
}
