import type { IngeniumContext, ResponseFilter } from '../context/context.ts'
import { IngeniumHaltError, IngeniumResponseValidationError, IngeniumValidationError } from '../errors.ts'
import { reflectsAsJson } from '../response/reflect.ts'
import {
  isThenable,
  isValidator,
  runValidator,
  type AnyValidator,
  type InferInput,
  type InferOutput,
  type ValidationOutcome,
} from '../schema/validate.ts'
import type { RouteSchema } from './route-schema-types.ts'
import type { HttpMethod } from './types.ts'

export type { RouteSchema, RouteSchemaOptions } from './route-schema-types.ts'

type Slot<S, K extends string> = S extends { [P in K]: infer V } ? (V extends AnyValidator ? InferOutput<V> : undefined) : undefined

/** What `ctx.valid` holds on a route registered with the schema options `S`. */
export interface ValidOf<S> {
  readonly params: Slot<S, 'params'>
  readonly query: Slot<S, 'query'>
  readonly body: Slot<S, 'body'>
}

type StatusKey = `${number}` | `${number}XX` | `${number}xx` | number

/**
 * The JSON a handler may return under the response schema `R`: the INPUT side
 * of the validator, because the framework sends its output. `unknown` where
 * nothing is enforced, so those routes type exactly as they did before.
 */
export type ResponseBodyOf<R> = R extends AnyValidator
  ? InferInput<R>
  : R extends Record<StatusKey, unknown>
    ? { [K in keyof R]: R[K] extends AnyValidator ? InferInput<R[K]> : unknown }[keyof R]
    : unknown

/** What a handler on a schema route may return. */
export type SchemaHandlerReturn<S> = S extends { filterResponse: false }
  ? unknown
  : S extends { response: infer R }
    ? unknown extends ResponseBodyOf<R>
      ? unknown
      : // `void` for handlers that call `ctx.json()`, the context for `return ctx.status(204)`.
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        ResponseBodyOf<R> | void | undefined | null | IngeniumContext<any>
    : unknown

/**
 * A handler for a route with schema options. The return type is checked
 * against the response schema, which catches a missing or mistyped field
 * where the object is written. It cannot catch an EXTRA field: TypeScript
 * accepts a wider object here. Those are removed at run time, by the
 * validator, which is the reason the filter exists.
 */
export type SchemaHandler<Params, S> = (
  ctx: IngeniumContext<Params> & { readonly valid: ValidOf<S> },
) => SchemaHandlerReturn<S> | Promise<SchemaHandlerReturn<S>>

/** @internal The option keys that {@link compileRouteSchema} reads. */
export const ROUTE_SCHEMA_KEYS: ReadonlySet<string> = new Set(['params', 'query', 'body', 'response', 'filterResponse'])

/** @internal */
export interface CompiledRouteSchema {
  readonly params: AnyValidator | undefined
  readonly query: AnyValidator | undefined
  readonly body: AnyValidator | undefined
  readonly select: ((status: number) => AnyValidator | undefined) | null
}

function where(method: HttpMethod, path: string, key: string): string {
  return `app.${method.toLowerCase()}('${path}', { ${key}: ... }, handler)`
}

/** Same rule as the OpenAPI side: three characters, digits or X, no leading zero. */
function isStatusKey(k: string): boolean {
  return /^[1-9][0-9Xx]{2}$/.test(k)
}

/**
 * Build the status lookup for a `response` option. Returns `null` when there
 * is nothing to enforce.
 *
 * A single validator covers every 2xx status. In a map, a 2xx status that is
 * not listed throws: `ctx.json(row, 201)` on a route that only declares 200
 * would otherwise leave unchecked, which is the leak the schema is there to
 * prevent. Other statuses that are not listed pass, because error bodies are
 * written by hand and by the framework in shapes no route declares. The
 * OpenAPI key `default` stands for every status without an entry of its own.
 *
 * A map that holds a validator must consist of status keys and `default`
 * only, and throws otherwise. It used to be taken for a plain JSON Schema as
 * soon as one key was not a status: a typo, or `default`, switched the whole
 * filter off without a word while the handler was still typed against it.
 */
function compileResponse(method: HttpMethod, path: string, response: unknown): CompiledRouteSchema['select'] {
  if (isValidator(response)) {
    return (status) => (status >= 200 && status < 300 ? response : undefined)
  }
  if (response === null || typeof response !== 'object') return null
  const keys = Object.keys(response)
  const map = response as Record<string, unknown>
  if (!keys.some((key) => isValidator(map[key]))) return null

  // `null` marks a status that is declared for documentation only.
  const byStatus = new Map<string, AnyValidator | null>()
  let fallback: AnyValidator | null | undefined
  for (const key of keys) {
    const entry = isValidator(map[key]) ? map[key] : null
    if (key === 'default') {
      fallback = entry
    } else if (isStatusKey(key)) {
      byStatus.set(key.toUpperCase(), entry)
    } else {
      throw new TypeError(
        `${where(method, path, 'response')}: '${key}' is not a status code. ` +
          `A response map takes keys such as 200, '2XX' and 'default'.`,
      )
    }
  }

  return (status) => {
    const exact = String(status)
    let found = byStatus.get(exact)
    if (found === undefined) found = byStatus.get(`${exact[0]}XX`)
    if (found === undefined) found = fallback
    if (found === undefined) {
      if (status >= 200 && status < 300) {
        throw new IngeniumResponseValidationError(
          { _: `status ${status} is not in the route's response schema` },
        )
      }
      return undefined
    }
    return found ?? undefined
  }
}

/**
 * Read the schema keys of a route's options once, at registration. Returns
 * `null` when the route declares nothing to validate, so it keeps its original
 * handler and pays nothing per request.
 */
export function compileRouteSchema(
  method: HttpMethod,
  path: string,
  schema: RouteSchema,
): CompiledRouteSchema | null {
  for (const key of ['params', 'query', 'body'] as const) {
    const value = schema[key]
    if (value !== undefined && !isValidator(value)) {
      throw new TypeError(
        `${where(method, path, key)}: expected a validator (Standard Schema, safeParse or parse). ` +
          `A plain JSON Schema cannot be run; use 'parameters' or 'requestBody' to document without validating.`,
      )
    }
  }
  if (schema.filterResponse !== undefined && typeof schema.filterResponse !== 'boolean') {
    throw new TypeError(`${where(method, path, 'filterResponse')}: expected a boolean`)
  }
  const select = schema.filterResponse === false ? null : compileResponse(method, path, schema.response)
  const params = schema.params as AnyValidator | undefined
  const query = schema.query as AnyValidator | undefined
  const body = schema.body as AnyValidator | undefined
  if (!params && !query && !body && select === null) return null
  return { params, query, body, select }
}

function checked(outcome: ValidationOutcome<unknown>): unknown {
  if (!outcome.ok) throw new IngeniumResponseValidationError(outcome.fields)
  return outcome.value
}

/**
 * Wrap a handler with its route's schemas.
 *
 * Input is validated here, after all of the route's middleware, and not in a
 * middleware of its own: an `auth` declarator or guard runs first, so a caller
 * who is not allowed in learns nothing about the body the route expects.
 *
 * The response filter is on the context only while the handler runs. The
 * error boundary and `onError` hooks write after it is cleared, so their
 * bodies are never held to a route's success schema.
 */
export function withRouteSchema(
  compiled: CompiledRouteSchema,
  handler: (ctx: IngeniumContext) => unknown,
): (ctx: IngeniumContext) => Promise<unknown> {
  const { params, query, body, select } = compiled
  const hasInput = params !== undefined || query !== undefined || body !== undefined

  // For `ctx.json()`, which cannot wait for an asynchronous validator.
  const filter: ResponseFilter | null =
    select === null
      ? null
      : (ctx, status, value) => {
          // After a timeout the handler is still running, so this is still
          // installed, and the writer is the error boundary with its 503.
          if (ctx._timedOut) return value
          // Remembered, so that a status set after this call is noticed.
          ctx._judgedStatus = status
          const schema = select(status)
          if (schema === undefined) return value
          const outcome = runValidator(schema, value)
          if (isThenable(outcome)) {
            outcome.then(undefined, () => {})
            throw new IngeniumResponseValidationError({
              _: 'the response validator is asynchronous: return the value from the handler instead of calling ctx.json()',
            })
          }
          return checked(outcome)
        }

  return async function schemaHandler(ctx) {
    // Moves when `requestTimeoutMs` fires. The request has its 503 by then,
    // so a handler that has not started yet has no one left to answer.
    const epoch = ctx._epoch

    if (hasInput) {
      let validParams: unknown
      let validQuery: unknown
      let validBody: unknown
      if (params !== undefined) {
        const pending = runValidator(params, ctx.params)
        const outcome = isThenable(pending) ? await pending : pending
        if (!outcome.ok) throw new IngeniumValidationError(outcome.fields)
        validParams = outcome.value
      }
      if (query !== undefined) validQuery = ctx.query.parse(query)
      if (body !== undefined) validBody = await ctx.body.json(body)
      if (ctx._epoch !== epoch) return undefined
      ctx.valid = { params: validParams, query: validQuery, body: validBody }
    }

    if (filter === null || select === null) return handler(ctx)

    ctx._responseFilter = filter
    let result: unknown
    try {
      result = await handler(ctx)
    } catch (err) {
      // `ctx.halt(200, row)` is the handler answering, by another door. The
      // error boundary would send the body as it is.
      if (err instanceof IngeniumHaltError && err.bodyShape === 'json' && ctx._epoch === epoch) {
        const schema = select(err.statusCode)
        if (schema !== undefined) {
          const pending = runValidator(schema, err.body)
          const body = checked(isThenable(pending) ? await pending : pending)
          throw new IngeniumHaltError(err.statusCode, body as Record<string, unknown>)
        }
      }
      throw err
    } finally {
      // Before the error boundary or an `after` filter writes.
      ctx._responseFilter = null
    }
    if (ctx._epoch !== epoch) return result
    if (ctx._written) {
      // `ctx.json(row, 400); ctx.status(200)`: the body was judged as an error
      // body, which no schema covers, and would now leave as a success.
      const judged = ctx._judgedStatus
      if (judged !== 0 && judged !== ctx._statusCode) {
        const needed = select(ctx._statusCode)
        if (needed !== undefined && needed !== select(judged)) {
          throw new IngeniumResponseValidationError({
            _: `the status changed from ${judged} to ${ctx._statusCode} after the body was written`,
          })
        }
      }
      return result
    }
    if (!reflectsAsJson(ctx, result)) return result

    const schema = select(ctx._statusCode)
    if (schema === undefined) return result
    const pending = runValidator(schema, result)
    return checked(isThenable(pending) ? await pending : pending)
  }
}
