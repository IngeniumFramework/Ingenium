import type { HttpMethod } from '../router/types.ts'
import type {
  Operation,
  Parameter,
  RequestBody,
  Response,
  SecurityRequirement,
} from './types.ts'

/**
 * Per-route metadata supplied via `app.describe('METHOD', '/path', meta)`.
 * Merged into the generated Operation by `generateOpenApi`.
 *
 * Anything you put here ends up on the operation object verbatim, except:
 * - `hidden: true` skips the route entirely (won't appear in the spec).
 * - `parameters` are merged with the path-param parameters extracted from
 *   the route syntax. An entry with the same `in` and `name` refines the
 *   extracted one (e.g. an integer schema for `:id`); the rest are appended.
 */
export interface RouteDescriptor {
  summary?: string
  description?: string
  operationId?: string
  tags?: string[]
  deprecated?: boolean
  hidden?: boolean
  parameters?: Parameter[]
  requestBody?: RequestBody
  responses?: Record<string | number, Response>
  security?: SecurityRequirement[]
  /**
   * A validator or JSON Schema for the whole query object. The generator
   * turns its properties into `in: query` parameters; an entry in
   * `parameters` with the same name refines the generated one. Set by the
   * `query` route option, so the document cannot drift from what is validated.
   */
  querySchema?: unknown
  /** As `querySchema`, for path parameters: refines the schemas of the params in the route path. */
  paramsSchema?: unknown
  /** Extension passthrough — anything starting with `x-` is preserved. */
  [extension: `x-${string}`]: unknown
}

/**
 * Stable lookup key used by the descriptor map. Adds a missing leading slash
 * the way the router does, or metadata on `app.get('users', { tags }, h)`
 * would be filed under a path no route has.
 */
export function descriptorKey(method: HttpMethod, path: string): string {
  return `${method} ${path[0] === '/' ? path : `/${path}`}`
}

/**
 * Combine parameter lists by identity (`in` + `name`). OpenAPI forbids two
 * entries with the same identity, and refining an extracted path param is the
 * documented way to give it a tighter schema.
 */
function mergeParameters(base: Parameter[], extra: Parameter[]): Parameter[] {
  const out = [...base]
  for (const param of extra) {
    // `$ref` entries have neither; they can only be appended.
    const i = param.name === undefined
      ? -1
      : out.findIndex((p) => p.in === param.in && p.name === param.name)
    const merged = i === -1 ? { ...param } : { ...out[i]!, ...param }
    if (merged.in === 'path') merged.required = true
    if (i === -1) out.push(merged)
    else out[i] = merged
  }
  return out
}

/**
 * Merge a `RouteDescriptor` onto a base `Operation` (which already carries
 * the path parameters extracted from the route syntax). Mutates and returns
 * the base operation for caller convenience.
 *
 * Order rules:
 * - `parameters` keep path params first; see {@link mergeParameters}.
 * - `responses` map keys are normalized to strings (200 → '200'). An empty map
 *   leaves the default response in place: OpenAPI requires at least one.
 * - Extensions (`x-*`) are copied verbatim.
 */
export function mergeDescriptor(
  base: Operation,
  desc: RouteDescriptor | undefined,
): Operation {
  if (!desc) return base
  if (desc.summary !== undefined) base.summary = desc.summary
  if (desc.description !== undefined) base.description = desc.description
  if (desc.operationId !== undefined) base.operationId = desc.operationId
  if (desc.tags !== undefined) base.tags = [...desc.tags]
  if (desc.deprecated !== undefined) base.deprecated = desc.deprecated
  if (desc.security !== undefined) base.security = desc.security
  if (desc.requestBody !== undefined) base.requestBody = desc.requestBody
  if (desc.parameters && desc.parameters.length > 0) {
    base.parameters = mergeParameters(base.parameters ?? [], desc.parameters)
  }
  if (desc.responses && Object.keys(desc.responses).length > 0) {
    const out: Record<string, Response> = {}
    for (const k of Object.keys(desc.responses)) {
      out[String(k)] = desc.responses[k as keyof typeof desc.responses] as Response
    }
    base.responses = out
  }
  // Copy x-* extensions verbatim.
  for (const k of Object.keys(desc)) {
    if (k.startsWith('x-')) {
      ;(base as Record<string, unknown>)[k] = (desc as Record<string, unknown>)[k]
    }
  }
  return base
}
