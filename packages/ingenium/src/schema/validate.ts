import type { AnyValidator, ParseSchema, SafeParseSchema } from './validator-types.ts'
import { isStandardSchema, type StandardIssue } from './standard.ts'

const IS_DEV = process.env.NODE_ENV !== 'production'

export type { AnyValidator, InferInput, InferOutput } from './validator-types.ts'

/** The outcome of one validation, with failures already in the framework's field map. */
export type ValidationOutcome<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly fields: Record<string, string> }

/**
 * Tell a live validator from a plain JSON Schema literal. Both are objects
 * and both are legal in a route's `response` slot, where a validator is
 * enforced and a literal is documentation only, so a wrong guess either
 * skips filtering or tries to run a document.
 */
export function isValidator(v: unknown): v is AnyValidator {
  if (isStandardSchema(v)) return true
  if (v === null || (typeof v !== 'object' && typeof v !== 'function')) return false
  const candidate = v as { safeParse?: unknown; parse?: unknown }
  return typeof candidate.safeParse === 'function' || typeof candidate.parse === 'function'
}

function pathToField(path: StandardIssue['path']): string {
  if (!path || path.length === 0) return '_'
  const parts: string[] = []
  for (const seg of path) {
    parts.push(seg !== null && typeof seg === 'object' && 'key' in seg ? String(seg.key) : String(seg))
  }
  return parts.join('.') || '_'
}

function fromStandard<T>(result: { issues?: ReadonlyArray<StandardIssue> | undefined; value?: T }): ValidationOutcome<T> {
  if (result.issues) {
    const fields: Record<string, string> = {}
    for (const issue of result.issues) fields[pathToField(issue.path)] = issue.message
    return { ok: false, fields }
  }
  return { ok: true, value: result.value as T }
}

/**
 * Run a validator, in the same detection order as `ctx.body.json(schema)`.
 * Returns a promise only when the validator itself is asynchronous, so a
 * synchronous caller (`ctx.json()`) can refuse that case instead of sending
 * an unvalidated body.
 */
export function runValidator<T>(
  schema: AnyValidator<T>,
  input: unknown,
): ValidationOutcome<T> | Promise<ValidationOutcome<T>> {
  if (isStandardSchema(schema)) {
    const maybe = schema['~standard'].validate(input)
    if (maybe instanceof Promise) return maybe.then((r) => fromStandard<T>(r as { issues?: ReadonlyArray<StandardIssue>; value?: T }))
    return fromStandard<T>(maybe as { issues?: ReadonlyArray<StandardIssue>; value?: T })
  }
  if (typeof (schema as SafeParseSchema<T>).safeParse === 'function') {
    const result = (schema as SafeParseSchema<T>).safeParse(input)
    if (result.success) return { ok: true, value: result.data }
    const fields: Record<string, string> = {}
    for (const issue of result.error.issues) fields[issue.path.join('.') || '_'] = issue.message
    return { ok: false, fields }
  }
  try {
    return { ok: true, value: (schema as ParseSchema<T>).parse(input) }
  } catch (err) {
    // What a schema throws is its validation message. A TypeError or
    // ReferenceError is a bug inside the schema, and its text describes the
    // app's code, so production keeps that one back.
    const bug = err instanceof TypeError || err instanceof ReferenceError
    const message = bug && !IS_DEV ? undefined : (err as Error | undefined)?.message
    return { ok: false, fields: { _: message || 'validation failed' } }
  }
}
