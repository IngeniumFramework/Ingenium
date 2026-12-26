/**
 * `ingenium/client`: a typed HTTP client built from route contracts.
 *
 * This entry point runs in browsers. It must not import a Node built-in or
 * read `process`, directly or through another module of the framework, so
 * everything it takes from the rest of the package is a type.
 */
import type { RouteSchemaOptions } from '../router/route-schema-types.ts'
import type { ExtractParams, HttpMethod } from '../router/types.ts'
import type { AnyValidator, InferInput, InferOutput } from '../schema/validator-types.ts'
import type { RouteContract } from './contract.ts'
import { buildPath, buildQuery } from './path.ts'

export { defineRoute, type RouteContract } from './contract.ts'

type SchemaOf<C> = C extends RouteContract<HttpMethod, string, infer S> ? S : never
type PathOf<C> = C extends RouteContract<HttpMethod, infer P, RouteSchemaOptions> ? P : never

type InputOf<S, K extends string> = S extends { [P in K]: infer V } ? (V extends AnyValidator ? InferInput<V> : never) : never

/** A key is required exactly when its value type does not accept `undefined`. */
type Field<K extends string, T> = [T] extends [never]
  ? { [P in K]?: undefined }
  : {} extends T
    ? { [P in K]?: T }
    : undefined extends T
      ? { [P in K]?: T }
      : { [P in K]: T }

type Simplify<T> = { [K in keyof T]: T[K] } & {}

/** A value the client can put in a query string. */
export type QueryValue = string | number | boolean | null | undefined | ReadonlyArray<string | number | boolean>

/**
 * What one call takes. `params` follows the path, `query` and `body` follow
 * the contract's validators (their INPUT side: defaults and transforms are
 * applied by the server). A route without a query schema still accepts a free
 * query object, since the server may read it without validating.
 */
export type ClientInput<C> = Simplify<
  Field<'params', ExtractParams<PathOf<C>>> &
    ([InputOf<SchemaOf<C>, 'query'>] extends [never]
      ? { query?: Readonly<Record<string, QueryValue>> }
      : Field<'query', InputOf<SchemaOf<C>, 'query'>>) &
    ([InputOf<SchemaOf<C>, 'body'>] extends [never]
      ? { body?: unknown }
      : Field<'body', InputOf<SchemaOf<C>, 'body'>>) & {
      /** Sent after the client's default headers, so these win. */
      headers?: Readonly<Record<string, string>>
      signal?: AbortSignal
    }
>

type StatusNumber<K> = K extends number ? K : K extends `${infer N extends number}` ? N : number
type IsSuccessKey<K> = `${K & (string | number)}` extends `2${string}` ? true : false

type SuccessOf<S> = S extends { response: infer R }
  ? R extends AnyValidator
    ? { readonly status: number; readonly data: InferOutput<R> }
    : SuccessFromMap<R>
  : { readonly status: number; readonly data: unknown }

type SuccessFromMap<R> = [SuccessEntries<R>] extends [never]
  ? { readonly status: number; readonly data: unknown }
  : SuccessEntries<R>

type SuccessEntries<R> = {
  [K in keyof R]: IsSuccessKey<K> extends true
    ? {
        readonly status: StatusNumber<K>
        readonly data: R[K] extends AnyValidator ? InferOutput<R[K]> : unknown
      }
    : never
}[keyof R]

interface ResultBase {
  readonly headers: Headers
  /** The underlying response, already read. For its URL and redirect state. */
  readonly response: Response
}

/**
 * The outcome of one call. `ok` tells the two apart: a 2xx answer carries the
 * contract's response type, anything else carries `unknown`, because an error
 * body can come from the framework, a proxy or a load balancer, in shapes no
 * contract declares. A failed connection rejects; it is not a result.
 */
export type ClientResult<C> =
  | Simplify<{ readonly ok: true } & SuccessOf<SchemaOf<C>> & ResultBase>
  | Simplify<{ readonly ok: false; readonly status: number; readonly data: unknown } & ResultBase>

/** A client: one function per contract, under the name the contract has in the map. */
export type Client<C> = {
  readonly [K in keyof C]: (
    ...args: {} extends ClientInput<C[K]> ? [input?: ClientInput<C[K]>] : [input: ClientInput<C[K]>]
  ) => Promise<ClientResult<C[K]>>
}

export interface ClientOptions {
  /** Origin and optional path prefix, such as `https://api.example.com/v1`. A path alone works in a browser. */
  baseUrl: string
  /** Defaults to the global `fetch`. For tests, retries, or a runtime without one. */
  fetch?: (input: string, init: RequestInit) => Promise<Response>
  /**
   * Headers for every request. A function is called per request, which is the
   * place to read a token that can change.
   */
  headers?:
    | Readonly<Record<string, string>>
    | (() => Readonly<Record<string, string>> | Promise<Readonly<Record<string, string>>>)
  /** Passed to every `fetch` call, for `credentials`, `mode` or `cache`. */
  init?: Omit<RequestInit, 'method' | 'headers' | 'body' | 'signal'>
  /**
   * Run the contract's response validator on 2xx bodies. Off by default: the
   * server already did, and the types then rest on trusting it. Turn it on
   * when the server is not yours to trust, or to get the validator's own
   * transforms (a string turned back into a `Date`).
   */
  validateResponse?: boolean
}

/** Thrown when a response cannot be read as the contract says. `issues` is set after a failed validation. */
export class IngeniumClientError extends Error {
  readonly status: number
  readonly issues: Readonly<Record<string, string>> | undefined
  constructor(message: string, status: number, issues?: Record<string, string>) {
    super(message)
    this.name = 'IngeniumClientError'
    this.status = status
    this.issues = issues
  }
}

type AnyContract = RouteContract<HttpMethod, string, RouteSchemaOptions>

function isValidator(v: unknown): boolean {
  if (v === null || (typeof v !== 'object' && typeof v !== 'function')) return false
  const c = v as { '~standard'?: { validate?: unknown }; safeParse?: unknown; parse?: unknown }
  return (
    typeof c['~standard']?.validate === 'function' ||
    typeof c.safeParse === 'function' ||
    typeof c.parse === 'function'
  )
}

/** The validator a contract declares for a status, by the server's rule: exact, then the `2XX` class. */
function validatorFor(schema: RouteSchemaOptions, status: number): unknown {
  const response = schema.response
  if (isValidator(response)) return response
  if (response === null || typeof response !== 'object') return undefined
  const map = response as Record<string, unknown>
  const text = String(status)
  const found = map[text] ?? map[`${text[0]}XX`] ?? map[`${text[0]}xx`]
  return isValidator(found) ? found : undefined
}

/**
 * Its own small copy of the server's validator runner. The server's reads
 * `process.env` at load, which does not exist in a browser.
 */
async function validate(validator: unknown, value: unknown, status: number): Promise<unknown> {
  const v = validator as {
    '~standard'?: { validate(input: unknown): unknown }
    safeParse?(input: unknown): { success: boolean; data?: unknown; error?: { issues: Array<{ path: ReadonlyArray<PropertyKey>; message: string }> } }
    parse?(input: unknown): unknown
  }
  const fail = (issues: Record<string, string>): never => {
    throw new IngeniumClientError('Response did not match the contract', status, issues)
  }
  if (typeof v['~standard']?.validate === 'function') {
    const result = (await v['~standard'].validate(value)) as {
      value?: unknown
      issues?: ReadonlyArray<{ message: string; path?: ReadonlyArray<PropertyKey | { key: PropertyKey }> }>
    }
    if (!result.issues) return result.value
    const issues: Record<string, string> = {}
    for (const issue of result.issues) {
      const key = (issue.path ?? [])
        .map((seg) => String(seg !== null && typeof seg === 'object' ? seg.key : seg))
        .join('.')
      issues[key || '_'] = issue.message
    }
    return fail(issues)
  }
  if (typeof v.safeParse === 'function') {
    const result = v.safeParse(value)
    if (result.success) return result.data
    const issues: Record<string, string> = {}
    for (const issue of result.error?.issues ?? []) issues[issue.path.map(String).join('.') || '_'] = issue.message
    return fail(issues)
  }
  try {
    return v.parse!(value)
  } catch (err) {
    return fail({ _: err instanceof Error ? err.message : 'validation failed' })
  }
}

async function readBody(res: Response, method: string): Promise<unknown> {
  if (method === 'HEAD' || res.status === 204 || res.status === 205 || res.status === 304) return undefined
  const type = res.headers.get('content-type') ?? ''
  const text = await res.text()
  if (text.length === 0) return undefined
  if (!/^application\/(?:[\w.-]+\+)?json\b/i.test(type)) return text
  try {
    return JSON.parse(text) as unknown
  } catch {
    throw new IngeniumClientError('Response declared JSON and is not valid JSON', res.status)
  }
}

/**
 * Build a client from a map of contracts.
 *
 * @example
 * const api = createClient({ getUser, createUser }, { baseUrl: 'https://api.example.com' })
 * const res = await api.getUser({ params: { id: '42' } })
 * if (res.ok) res.data.name
 */
export function createClient<const C extends Readonly<Record<string, AnyContract>>>(
  contracts: C,
  options: ClientOptions,
): Client<C> {
  if (typeof options?.baseUrl !== 'string') throw new TypeError('createClient: baseUrl is required')
  // The path and query of each call are appended to it. After a '?' or '#'
  // they would land in the base URL's query or fragment, and every call would
  // go to the base path.
  if (/[?#]/.test(options.baseUrl)) {
    throw new TypeError('createClient: baseUrl must not contain a query string or a fragment')
  }
  const base = options.baseUrl.replace(/\/+$/, '')
  const doFetch =
    options.fetch ??
    ((input: string, init: RequestInit): Promise<Response> => {
      if (typeof globalThis.fetch !== 'function') {
        throw new TypeError('createClient: no global fetch in this runtime; pass options.fetch')
      }
      return globalThis.fetch(input, init)
    })
  const shouldValidate = options.validateResponse === true

  // No prototype: a contract may be named `constructor` or `toString`, and a
  // typo should read as `undefined`, not as something inherited.
  const client = Object.create(null) as Record<string, unknown>

  for (const name of Object.keys(contracts)) {
    const contract = contracts[name] as AnyContract
    if (contract === null || typeof contract !== 'object' || typeof contract.path !== 'string') {
      throw new TypeError(`createClient: '${name}' is not a route contract`)
    }
    const method = contract.method

    client[name] = async (input?: {
      params?: Record<string, unknown>
      query?: Record<string, unknown>
      body?: unknown
      headers?: Record<string, string>
      signal?: AbortSignal
    }): Promise<unknown> => {
      const url = base + buildPath(contract.path, input?.params) + buildQuery(input?.query)

      const headers: Record<string, string> = { accept: 'application/json' }
      const defaults = typeof options.headers === 'function' ? await options.headers() : options.headers
      // Lowercased so that a per-call header replaces a default instead of
      // being sent next to it.
      for (const source of [defaults, input?.headers]) {
        if (!source) continue
        for (const key of Object.keys(source)) headers[key.toLowerCase()] = source[key]!
      }

      const init: RequestInit = { ...options.init, method, headers }
      if (input?.body !== undefined) {
        if (method === 'GET' || method === 'HEAD') {
          throw new TypeError(`${name}: a ${method} request cannot carry a body`)
        }
        headers['content-type'] ??= 'application/json'
        init.body = JSON.stringify(input.body)
      }
      if (input?.signal) init.signal = input.signal

      const response = await doFetch(url, init)
      let data = await readBody(response, method)
      const ok = response.status >= 200 && response.status < 300
      if (ok && shouldValidate) {
        const validator = validatorFor(contract.schema, response.status)
        if (validator !== undefined) data = await validate(validator, data, response.status)
      }
      return { ok, status: response.status, data, headers: response.headers, response }
    }
  }
  return client as Client<C>
}
