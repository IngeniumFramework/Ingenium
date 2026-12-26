import type { StandardSchemaV1 } from './standard.ts'

/**
 * The validator types, in a module that imports nothing from Node. The
 * browser client (`ingenium/client`) is typed from these, and a declaration
 * file that reaches `node:http` would not compile in a project without
 * `@types/node`.
 */

/** Minimal duck-type for any validation library that accepts unknown and returns a typed value. */
export interface ParseSchema<T> {
  parse(input: unknown): T
}

/** Optional Zod-like schema: success/failure object output (used internally for friendlier errors). */
export interface SafeParseSchema<T> {
  safeParse(input: unknown): { success: true; data: T } | { success: false; error: { issues: ZodLikeIssue[] } }
}

export interface ZodLikeIssue {
  path: ReadonlyArray<string | number>
  message: string
}

/** Any validator the framework can run: Standard Schema, Zod-style `safeParse`, or a bare `parse`. */
export type AnyValidator<T = unknown> = StandardSchemaV1<unknown, T> | SafeParseSchema<T> | ParseSchema<T>

/**
 * What a validator produces. Read from the Standard Schema type slot first:
 * it is the one place a library states its output type on purpose. The `parse`
 * return type is the fallback for validators that predate the spec.
 */
export type InferOutput<S> = S extends { readonly '~standard': { readonly types?: { readonly output: infer O } | undefined } }
  ? unknown extends O
    ? InferParseOutput<S>
    : O
  : InferParseOutput<S>

/**
 * What a validator accepts. Differs from the output for schemas with defaults
 * or transforms. A client sends this side of a request schema, and a handler
 * returns this side of a response schema.
 */
export type InferInput<S> = S extends { readonly '~standard': { readonly types?: { readonly input: infer I } | undefined } }
  ? unknown extends I
    ? InferOutput<S>
    : I
  : InferOutput<S>

type InferParseOutput<S> = S extends { safeParse(input: unknown): infer R }
  ? R extends { success: true; data: infer D }
    ? D
    : unknown
  : S extends { parse(input: unknown): infer O }
    ? O
    : unknown
