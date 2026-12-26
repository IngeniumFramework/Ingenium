/** HTTP methods supported by the router. */
export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'HEAD' | 'OPTIONS'

export const HTTP_METHODS: readonly HttpMethod[] = [
  'GET',
  'POST',
  'PUT',
  'PATCH',
  'DELETE',
  'HEAD',
  'OPTIONS',
] as const

/**
 * Recursively extracts named params from a path string at the type level.
 *
 * - `:name`           → required string
 * - `:name?`          → optional string (becomes `string | undefined`)
 * - `:name(regex)`    → required string. The regex is type-stripped here, but
 *                       the constraint IS enforced at runtime by the trie
 *                       (`RouterTrie.find` tests the DECODED segment against the
 *                       compiled, fully-anchored pattern), so the `string`
 *                       type is honest about the matched shape — and a constraint
 *                       like `:file([^/]+)` is a real guard against a decoded
 *                       `%2f`. Note: number-narrowing (typing `:id(\d+)` as
 *                       `number`) remains deferred — constrained params stay
 *                       `string`.
 *                       SECURITY: an UNCONSTRAINED `:name` is NOT a traversal
 *                       guard — its value is URL-decoded, so it may contain '/'
 *                       (via `%2f`), '.', or NUL. Add a constraint, or sanitize
 *                       before using a param in a filesystem/URL/identifier sink.
 * - `*name`           → required string (greedy wildcard tail)
 *
 * @example
 * type P = ExtractParams<'/users/:id(\\d+)/posts/:slug?'>
 * // { id: string; slug?: string | undefined }
 */
export type ExtractParams<Path extends string> = string extends Path
  ? // A path built at runtime: the names are unknown, not absent.
    Record<string, string>
  : Path extends `${string}\\${'(' | ')'}${string}`
    ? // Matching parentheses past an escaped one is beyond this parser.
      Record<string, string>
    : // True for a template such as `${string}/:id`, whose unknown part may
      // hold more params than the ones we can read.
      {} extends Record<Path, 1>
      ? WithUnknownParams<ExtractNames<`/${DropConstraints<Path>}`>>
      : ExtractNames<`/${DropConstraints<Path>}`>

// `/:` and `/*`, not a bare `:` or `*`: the router reads either as a marker only
// at the start of a segment. `/v:version` and `/things:batchGet` are literal
// routes, and typing `ctx.params.version` there promised a value that is never set.
type ExtractNames<Path extends string> = unknown extends NamesIn<Path> ? EmptyParams : NamesIn<Path>

// `unknown` for "no params here", not `EmptyParams`: it is the identity of an
// intersection. With `EmptyParams` the static tail of `/orgs/:org/users` turned
// `{ org: string }` into `{ org: string } & Record<string, never>`, where
// every property is `never`; the verbs then took the path for one without
// params and typed `ctx.params.org` as `string | undefined`.
type NamesIn<Path extends string> = Path extends `${string}/:${infer Param}/${infer Rest}`
  ? ParamRecord<Param> & NamesIn<`/${Rest}`>
  : Path extends `${string}/:${infer Param}`
    ? ParamRecord<Param>
    : Path extends `${string}/*${infer Wild}`
      ? { [K in Wild extends '' ? 'wildcard' : Wild]: string }
      : unknown

type WithUnknownParams<Known> = Known extends EmptyParams
  ? Record<string, string>
  : Known & Record<string, string>

/**
 * Params for the app-level verbs. As `ExtractParams`, except that a path
 * without params keeps the default context type. An empty record would reject
 * `ctx as IngeniumContext & { user: User }`, the documented way to read what a
 * middleware attached, and would catch no mistake in return.
 */
export type VerbParams<Path extends string> =
  ExtractParams<Path> extends EmptyParams ? Record<string, string> : ExtractParams<Path>

/**
 * Params seen by a handler registered inside a scope: those of its own path,
 * plus an index signature, because the scope prefix may contribute more
 * (`app.scope('/orgs/:org', ...)`) and a plugin cannot know which.
 */
export type ScopedParams<Path extends string> = WithUnknownParams<ExtractParams<Path>>

type EmptyParams = Record<string, never>

/**
 * Remove every `(regex)` group from a path before looking for names: the regex
 * may itself contain '/', ':' or '*', as in `:file([^/]+)`.
 */
type DropConstraints<P extends string> = P extends `${infer Head}(${infer Tail}`
  ? `${Head}${DropConstraints<AfterGroup<Tail>>}`
  : P

/** What follows the ')' that closes a group whose '(' was just consumed. */
type AfterGroup<S extends string> = S extends `${infer Inside})${infer After}`
  ? CloseNested<Inside, After>
  : ''

/** Each '(' inside the group means one more ')' to skip. */
type CloseNested<Inside extends string, After extends string> = Inside extends `${string}(${infer Rest}`
  ? CloseNested<Rest, AfterGroup<After>>
  : After

type ParamRecord<P extends string> = P extends `${infer Name}?`
  ? { [K in Name]?: string }
  : { [K in P]: string }
