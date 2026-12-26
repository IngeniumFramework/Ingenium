import type { IngeniumApp } from '../app.ts'
import { Router, flattenRouter } from '../router/router.ts'
import { pathStartsWith } from '../router/scope-match.ts'
import type { HttpMethod } from '../router/types.ts'
import { descriptorKey, mergeDescriptor, type RouteDescriptor } from './describe.ts'
import { extractPathParams, parsePathSegments, type PathSegment } from './extract-params.ts'
import { toJsonSchema, type SchemaConverter, type SchemaDirection } from './convert-schema.ts'
import type {
  Components,
  Info,
  MediaType,
  OpenApiSpec,
  Operation,
  Parameter,
  PathItem,
  RequestBody,
  Response,
  Schema,
  SecurityRequirement,
  SecurityScheme,
  Server,
  Tag,
} from './types.ts'

/** Public options for `generateOpenApi(app, opts)`. */
export interface GenerateOpenApiOptions {
  info: Info
  servers?: Server[]
  tags?: Tag[]
  security?: SecurityRequirement[]
  /**
   * Auto-tag generated operations by path prefix. Prefixes match whole
   * segments (`/users` covers `/users/:id` but not `/users-export`) and the
   * longest match wins. Routes that already have `tags` in their descriptor are
   * left alone.
   *
   * @example { '/users': 'users', '/auth': 'auth' }
   */
  tagsByPrefix?: Record<string, string>
  /**
   * Hide routes whose path matches any entry. Strings match exactly,
   * RegExps are tested against the full path.
   */
  excludePaths?: (string | RegExp)[]
  /** Pass-through `components.securitySchemes`. */
  securitySchemes?: Record<string, SecurityScheme>
  /**
   * Optional additional schemas to merge into `components.schemas`. Useful
   * when you reference shared models via `$ref: '#/components/schemas/X'`.
   */
  componentSchemas?: Record<string, Schema>
  /**
   * Convert validators the generator can't read on its own. Needed for Zod
   * 3.25's `zod/v4` and Zod 4.0/4.1, whose converter is a standalone function
   * rather than a method on the schema:
   *
   * @example { toJsonSchema: (s, io) => s instanceof z.ZodType ? z.toJSONSchema(s, { io }) : undefined }
   */
  toJsonSchema?: SchemaConverter
}

/**
 * Generate an OpenAPI 3.1 spec from a composed (or uncomposed) IngeniumApp.
 * Walks the registration journal — does not require `compose()` to have run.
 *
 * Validators in `schema` slots are converted to JSON Schema where possible;
 * see `convert-schema.ts` for the order of strategies.
 */
export function generateOpenApi(
  app: IngeniumApp,
  opts: GenerateOpenApiOptions,
): OpenApiSpec {
  const router = getRouter(app)
  const descriptors = getDescriptors(app)
  const flat = flattenRouter(router)

  const paths: Record<string, PathItem> = {}
  const slots = new Map<string, PathSlot>()
  const tagsByPrefix = sortedTagsByPrefix(opts.tagsByPrefix)
  const exclude = opts.excludePaths ?? []
  const convert = opts.toJsonSchema

  for (const route of flat.routes) {
    if (isExcluded(route.path, exclude)) continue

    const desc = descriptors.get(descriptorKey(route.method, route.path))
    if (desc?.hidden) continue

    const op: Operation = {
      parameters: withSchemaParameters(extractPathParams(route.path), desc, convert),
      responses: { default: { description: 'Default response' } },
    }

    // Auto-tag by prefix if no descriptor tags were provided.
    if (!desc?.tags) {
      const tag = matchTag(route.path, tagsByPrefix)
      if (tag) op.tags = [tag]
    }

    mergeDescriptor(op, desc)

    // Convert any Standard/Zod-style schemas the descriptor carried.
    if (op.parameters) op.parameters = op.parameters.map((p) => convertParameter(p, convert))
    if (op.requestBody) op.requestBody = convertRequestBody(op.requestBody, convert)
    if (op.responses) {
      const r: Record<string, Response> = {}
      for (const k of Object.keys(op.responses)) {
        r[k] = convertResponse(op.responses[k]!, convert)
      }
      op.responses = r
    }

    placeOperation(paths, slots, route.method, route.path, op)
  }

  const components: Components = {}
  if (opts.securitySchemes) components.securitySchemes = opts.securitySchemes
  if (opts.componentSchemas) {
    components.schemas = {}
    for (const [name, schema] of Object.entries(opts.componentSchemas)) {
      components.schemas[name] = toJsonSchema(schema, 'output', convert)
    }
  }

  const spec: OpenApiSpec = {
    openapi: '3.1.0',
    info: opts.info,
    paths,
  }
  if (opts.servers) spec.servers = opts.servers
  if (opts.tags) spec.tags = opts.tags
  if (opts.security) spec.security = opts.security
  if (Object.keys(components).length > 0) spec.components = components

  return spec
}

// ───── helpers ──────────────────────────────────────────────────────────────

/** Reach into the app's private `router` field — public surface intentionally narrow. */
function getRouter(app: IngeniumApp): Router {
  const r = (app as unknown as { router?: Router })['router']
  if (!(r instanceof Router)) {
    throw new TypeError(
      'generateOpenApi: app.router is not a Router instance — pass the value returned by `ingenium()`.',
    )
  }
  return r
}

/** Reach into the descriptor map (set up by the integration in app.ts). */
function getDescriptors(app: IngeniumApp): Map<string, RouteDescriptor> {
  const m = (app as unknown as { _routeDescriptors?: Map<string, RouteDescriptor> })['_routeDescriptors']
  return m instanceof Map ? m : new Map()
}

/** Where a set of structurally identical paths lives in the document. */
interface PathSlot {
  /** The key under `paths`, e.g. `/users/{id}`. */
  key: string
  /** Param names in `key`, in order. */
  names: string[]
  /** Which methods came from a route ending in a wildcard. */
  wildcardMethods: Set<HttpMethod>
}

/**
 * Add an operation under its templated path. OpenAPI treats two templates that
 * differ only in param names as the same path and forbids having both, but
 * `/files/:name` next to `/files/*path` is a legal pair of routes. Such routes
 * share the first template; the later one's params are renamed to fit.
 *
 * If both define the same method, one has to give: the param route stays, as
 * it is the one the router prefers. A repeated identical route replaces the
 * earlier one, again like the router.
 */
function placeOperation(
  paths: Record<string, PathItem>,
  slots: Map<string, PathSlot>,
  method: HttpMethod,
  routePath: string,
  op: Operation,
): void {
  const segments = parsePathSegments(routePath)
  const isWildcard = segments[segments.length - 1]?.kind === 'wildcard'
  const names = segments.flatMap((s) => (s.kind === 'static' ? [] : [s.name]))
  // `/api/` (the root route of a router mounted at `/api`) keeps its slash.
  const tail = routePath.length > 1 && routePath.endsWith('/') ? '/' : ''
  const shape = toOpenApiPath(segments, () => '') + tail

  let slot = slots.get(shape)
  if (!slot) {
    slot = { key: toOpenApiPath(segments, (s) => s.name) + tail, names, wildcardMethods: new Set() }
    slots.set(shape, slot)
    paths[slot.key] = {}
  }

  const item = paths[slot.key] as Record<string, Operation>
  const key = methodKey(method)
  if (item[key] !== undefined && isWildcard && !slot.wildcardMethods.has(method)) return

  if (op.parameters) {
    const target = slot.names
    op.parameters = op.parameters.map((p) => {
      if (p.in !== 'path') return p
      const i = names.indexOf(p.name)
      return i === -1 || target[i] === p.name ? p : { ...p, name: target[i]! }
    })
  }
  item[key] = op
  if (isWildcard) slot.wildcardMethods.add(method)
  else slot.wildcardMethods.delete(method)
}

/** Join parsed segments into an OpenAPI template: `:id` → `{id}`, `*path` → `{path}`. */
function toOpenApiPath(
  segments: PathSegment[],
  nameOf: (seg: Exclude<PathSegment, { kind: 'static' }>) => string,
): string {
  return `/${segments.map((s) => (s.kind === 'static' ? s.text : `{${nameOf(s)}}`)).join('/')}`
}

function methodKey(m: HttpMethod): keyof PathItem {
  return m.toLowerCase() as keyof PathItem
}

function isExcluded(path: string, excludes: (string | RegExp)[]): boolean {
  for (const ex of excludes) {
    if (typeof ex === 'string') {
      if (ex === path) return true
    } else if (path.search(ex) !== -1) {
      // Not `ex.test()`: with a /g or /y flag that resumes from `lastIndex`,
      // so every other matching path would slip into the document.
      return true
    }
  }
  return false
}

function sortedTagsByPrefix(map: Record<string, string> | undefined): [string, string][] {
  if (!map) return []
  return Object.entries(map).sort((a, b) => b[0].length - a[0].length)
}

function matchTag(path: string, tagsByPrefix: [string, string][]): string | undefined {
  for (const [prefix, tag] of tagsByPrefix) {
    const p = prefix.endsWith('/') ? prefix.slice(0, -1) : prefix
    if (pathStartsWith(path, p)) return tag
  }
  return undefined
}

/** The `properties` of an object schema, or `null` when the validator did not convert to one. */
function objectProperties(
  schema: unknown,
  convert: SchemaConverter | undefined,
): { properties: Record<string, unknown>; required: readonly unknown[] } | null {
  if (schema === undefined) return null
  const json = toJsonSchema(schema, 'input', convert) as { properties?: unknown; required?: unknown } | null
  if (json === null || typeof json !== 'object') return null
  const properties = json.properties
  if (properties === null || typeof properties !== 'object') return null
  return {
    properties: properties as Record<string, unknown>,
    required: Array.isArray(json.required) ? json.required : [],
  }
}

/**
 * Parameters that follow from a route's `params` and `query` schemas. They go
 * in before the descriptor's own `parameters` are merged, so an explicit
 * entry still refines a generated one. A validator that cannot be converted
 * adds nothing: a wrong parameter list is worse than a short one.
 */
function withSchemaParameters(
  pathParams: Parameter[],
  desc: RouteDescriptor | undefined,
  convert: SchemaConverter | undefined,
): Parameter[] {
  if (!desc || (desc.querySchema === undefined && desc.paramsSchema === undefined)) return pathParams
  const out = pathParams.map((p) => ({ ...p }))
  const params = objectProperties(desc.paramsSchema, convert)
  if (params) {
    for (const p of out) {
      const schema = params.properties[p.name]
      if (schema !== null && typeof schema === 'object') p.schema = schema as Schema
    }
  }
  const query = objectProperties(desc.querySchema, convert)
  if (query) {
    for (const [name, schema] of Object.entries(query.properties)) {
      const param: Parameter = { name, in: 'query', required: query.required.includes(name) }
      if (schema !== null && typeof schema === 'object') param.schema = schema as Schema
      out.push(param)
    }
  }
  return out
}

function convertRequestBody(rb: RequestBody, convert: SchemaConverter | undefined): RequestBody {
  // No `content` means a `$ref` to components.requestBodies.
  if (!rb.content) return rb
  return { ...rb, content: convertContent(rb.content, 'input', convert) }
}

function convertResponse(res: Response, convert: SchemaConverter | undefined): Response {
  if ('$ref' in res) return res
  const next: Response = { ...res }
  // Required by the spec, easy to forget from untyped code.
  if (typeof next.description !== 'string') next.description = ''
  if (next.content) next.content = convertContent(next.content, 'output', convert)
  return next
}

function convertParameter(param: Parameter, convert: SchemaConverter | undefined): Parameter {
  if (!param.schema) return param
  return { ...param, schema: toJsonSchema(param.schema, 'input', convert) }
}

function convertContent(
  content: Record<string, MediaType>,
  direction: SchemaDirection,
  convert: SchemaConverter | undefined,
): Record<string, MediaType> {
  const out: Record<string, MediaType> = {}
  for (const [type, media] of Object.entries(content)) {
    out[type] = media.schema
      ? { ...media, schema: toJsonSchema(media.schema, direction, convert) }
      : media
  }
  return out
}
