import { isStandardSchema } from '../schema/standard.ts'
import type { Schema } from './types.ts'

/**
 * Which side of a validator to describe. A schema with transforms or defaults
 * accepts one shape and produces another: clients SEND the input of a request
 * schema and RECEIVE the output of a response schema.
 */
export type SchemaDirection = 'input' | 'output'

/**
 * User hook for validators that can't convert themselves. Return a JSON
 * Schema, or `undefined` to fall through to the built-in detection.
 */
export type SchemaConverter = (schema: unknown, direction: SchemaDirection) => Schema | undefined

/** JSON Schema dialect of OpenAPI 3.1. */
const TARGET = 'draft-2020-12'

/**
 * Turn whatever sits in a `schema` slot into a JSON Schema. In order:
 *   1. the user's converter,
 *   2. Standard JSON Schema (`schema['~standard'].jsonSchema`; Zod 4.2+, ArkType),
 *   3. a `toJSONSchema()` (Zod 4) or `toJsonSchema()` (ArkType) method,
 *   4. a live validator nothing above can read: an empty schema carrying
 *      `x-schema-source` as a visible TODO marker,
 *   5. anything else is assumed to be JSON Schema already.
 *
 * Step 4 must win over step 5: serializing a validator instance leaks library
 * internals into the document, or throws on its circular references.
 */
export function toJsonSchema(
  schema: unknown,
  direction: SchemaDirection,
  convert?: SchemaConverter,
): Schema {
  if (convert) {
    const custom = convert(schema, direction)
    if (isObject(custom)) return custom
  }
  // ArkType schemas are callable, so functions count as candidates too.
  if (schema === null || (typeof schema !== 'object' && typeof schema !== 'function')) {
    return schema as unknown as Schema
  }

  const candidate = schema as {
    '~standard'?: { vendor?: unknown; jsonSchema?: Record<SchemaDirection, unknown> }
    toJSONSchema?: unknown
    toJsonSchema?: unknown
    safeParse?: unknown
    parse?: unknown
  }
  const standard = candidate['~standard']

  const native = standard?.jsonSchema?.[direction]
  if (typeof native === 'function') {
    const out = attempt(() => native.call(standard!.jsonSchema, { target: TARGET }))
    if (out) return out
  }
  if (typeof candidate.toJSONSchema === 'function') {
    const method = candidate.toJSONSchema
    const out = attempt(() => method.call(schema, { target: TARGET, io: direction }))
    if (out) return out
  }
  if (typeof candidate.toJsonSchema === 'function') {
    const method = candidate.toJsonSchema
    const out = attempt(() => method.call(schema))
    if (out) return out
  }

  if (
    isStandardSchema(schema) ||
    typeof candidate.safeParse === 'function' ||
    // A bare `{ parse }` validator is legal in the route options. Taken for a
    // JSON Schema, a class instance would put its own fields in the document.
    typeof candidate.parse === 'function' ||
    typeof schema === 'function'
  ) {
    const vendor = typeof standard?.vendor === 'string' && standard.vendor ? standard.vendor : 'unknown'
    return { 'x-schema-source': `${vendor}-untranslated` }
  }
  return schema as Schema
}

/** A converter that throws (Zod does for unrepresentable types) counts as "no answer". */
function attempt(fn: () => unknown): Schema | null {
  try {
    const out = fn()
    return isObject(out) ? out : null
  } catch {
    return null
  }
}

function isObject(v: unknown): v is Schema {
  return v !== null && typeof v === 'object'
}
