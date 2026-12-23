import { splitPattern } from '../router/trie.ts'
import type { Parameter } from './types.ts'

/** One segment of a route pattern, split the way the router reads it. */
export type PathSegment =
  | { kind: 'static'; text: string }
  | { kind: 'param'; name: string; pattern: string | null; optional: boolean }
  | { kind: 'wildcard'; name: string }

/**
 * Split a route pattern into segments. The single place in the OpenAPI code
 * that knows the route grammar, so the `{template}` in a path key and the
 * parameter objects under it can't disagree about a param's name.
 *
 * Uses the router's own splitter, so a slash inside a `(constraint)` doesn't
 * end a segment. Everything after a wildcard is dropped because the router
 * ignores it as well.
 */
export function parsePathSegments(path: string): PathSegment[] {
  const out: PathSegment[] = []
  for (const seg of splitPattern(path)) {
    if (seg[0] === ':') {
      out.push(parseParam(seg))
    } else if (seg[0] === '*') {
      out.push({ kind: 'wildcard', name: seg.slice(1) || 'wildcard' })
      break
    } else {
      out.push({ kind: 'static', text: seg })
    }
  }
  return out
}

/** `:name`, `:name?`, `:name(regex)`, `:name(regex)?`. Same grammar as the trie. */
function parseParam(seg: string): PathSegment {
  let body = seg.slice(1)
  const optional = body.endsWith('?')
  if (optional) body = body.slice(0, -1)
  const open = body.indexOf('(')
  if (open !== -1 && body.endsWith(')')) {
    // Anchored like the router's own check, so the documented pattern accepts
    // exactly the values the route accepts.
    return {
      kind: 'param',
      name: body.slice(0, open),
      pattern: `^(?:${body.slice(open + 1, -1)})$`,
      optional,
    }
  }
  return { kind: 'param', name: body, pattern: null, optional }
}

/**
 * Extract OpenAPI `path` parameter descriptors from an Ingenium route
 * pattern. Mirrors the path syntax documented in `API.md`:
 *
 * - `/users/:id`        → string param `id`
 * - `/users/:id(\d+)`   → string param `id` with a `pattern`
 * - `/users/:id?`       → string param `id`, marked `x-ingenium-optional`
 * - `/files/*path`      → string param `path`, marked `x-ingenium-wildcard`
 *
 * Every param is `required: true`: OpenAPI does not allow anything else for
 * `in: path`, because an absent segment is a different path. Optionality is
 * kept as an extension for tools that want it.
 *
 * All extracted params get `schema: { type: 'string' }` since Ingenium
 * preserves URL segments as raw strings; consumers can override the schema
 * via `app.describe()` if they want a tighter type (e.g. integer ids).
 *
 * @example
 * extractPathParams('/users/:id(\\d+)')
 * // [{ name: 'id', in: 'path', required: true,
 * //    schema: { type: 'string', pattern: '^(?:\\d+)$' } }]
 */
export function extractPathParams(path: string): Parameter[] {
  const params: Parameter[] = []
  for (const seg of parsePathSegments(path)) {
    if (seg.kind === 'static' || !seg.name) continue
    const param: Parameter = {
      name: seg.name,
      in: 'path',
      required: true,
      schema: { type: 'string' },
    }
    if (seg.kind === 'wildcard') {
      param['x-ingenium-wildcard'] = true
    } else {
      if (seg.pattern !== null) param.schema!.pattern = seg.pattern
      if (seg.optional) param['x-ingenium-optional'] = true
    }
    params.push(param)
  }
  return params
}
