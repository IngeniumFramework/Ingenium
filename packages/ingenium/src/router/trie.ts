import type { ComposedHandler } from '../middleware/types.ts'
import type { HttpMethod } from './types.ts'

/**
 * Method → handler table whose prototype chain is empty. HTTP/2 lets a client
 * send any token as `:method`; on a plain `{}` the lookup `handlers['constructor']`
 * finds `Object`, which would then be "dispatched" and skip every middleware.
 * A constructor with a null-prototype `prototype` keeps instances in V8's fast
 * mode, unlike `Object.create(null)`, and this lookup runs on every request.
 */
const HandlerTable = function () {} as unknown as {
  new (): Partial<Record<HttpMethod, ComposedHandler>>
  prototype: object
}
HandlerTable.prototype = Object.create(null) as object

/**
 * One node in the radix trie. Static segments win over `:param`, which wins
 * over `*wild`. Method-specific composed handlers live at the leaf.
 */
export class TrieNode {
  staticChildren: Map<string, TrieNode> = new Map()
  paramChild: TrieNode | null = null
  paramName: string | null = null
  wildcardChild: TrieNode | null = null
  wildcardName: string | null = null

  /**
   * Compiled inline constraint for this node *as a param child*, or `null`
   * when the param is unconstrained. Set at insert time when the registered
   * segment carries a `(regex)` group (e.g. `:id(\d+)`). The `find()` hot
   * path loads this field and only runs `.test()` when it is non-null, so
   * unconstrained routes pay zero extra cost. Lives on the param node itself
   * (the child) so the matcher can test it the instant it descends.
   */
  paramConstraint: RegExp | null = null

  /** Per-method composed handlers, populated by `RouteRegistry` after compose. */
  handlers: Partial<Record<HttpMethod, ComposedHandler>> = new HandlerTable()

  /**
   * Lazily-cached `Object.keys(handlers)` — the set of methods registered at
   * this leaf. `null` until first read, then memoized. Safe to cache because
   * `handlers` is only written at compose time and a recompose builds a brand-
   * new trie (nodes are never reused across composes), so the method set is
   * immutable for this node's lifetime. Hoisting it off the per-request hot
   * path matters: `find()` previously called `Object.keys(handlers)` on EVERY
   * successful match to populate `MatchResult.allowed` — a fresh string-array
   * allocation per request for data the dispatcher never reads on a hit.
   * Initialized as a class field so the constructor stamps the hidden class.
   */
  allowedMethods: readonly HttpMethod[] | null = null

  /**
   * Param names accumulated from root → this node, in order. Cached so
   * matching can fill the params object in O(k) without re-walking parents.
   */
  paramNames: readonly string[] = []
}

/** Result of a trie lookup. `params` may be empty if the route had none. */
export interface MatchResult {
  handler: ComposedHandler
  params: Record<string, string>
  /** Methods registered at this leaf — used to populate `Allow` on 405. */
  allowed: readonly HttpMethod[]
}

/** Why a lookup failed. */
export type MatchMiss =
  | { kind: 'not-found' }
  | { kind: 'method-not-allowed'; allowed: readonly HttpMethod[] }

/**
 * Radix trie router. `insert()` is called at registration; `find()` runs on
 * every request and is the single hottest piece of code in the framework.
 */
export class RouterTrie {
  readonly root = new TrieNode()

  /**
   * Walks/creates trie nodes for the path. Returns the leaf where handlers
   * should be attached. Path must start with `/`.
   */
  insert(path: string): TrieNode {
    if (path.length === 0 || path[0] !== '/') {
      throw new Error(`Route path must start with '/': ${path}`)
    }
    const segments = splitPattern(path)
    let node = this.root
    const paramNames: string[] = []

    for (const seg of segments) {
      if (seg.length === 0) continue

      if (seg[0] === ':') {
        const { name, constraint } = parseParamSegment(seg)
        if (!node.paramChild) {
          node.paramChild = new TrieNode()
          node.paramName = name
          node.paramChild.paramConstraint = constraint
        } else {
          if (node.paramName !== name) {
            throw new Error(
              `Conflicting param names at the same trie level: ':${node.paramName}' vs ':${name}'`,
            )
          }
          // Same name, but the constraint may differ. Rule: a constraint is a
          // promise about the shape of matched segments; two registrations of
          // the same param must agree on that promise. We require the *source*
          // of the compiled regex to match (or both to be unconstrained).
          // Last-writer-wins would silently let one route's `:id(\d+)` weaken
          // another's, which is a footgun, so we throw instead — same style as
          // the param-name conflict above.
          const existing = node.paramChild.paramConstraint
          const incoming = constraint
          const existingSrc = existing ? existing.source : ''
          const incomingSrc = incoming ? incoming.source : ''
          if (existingSrc !== incomingSrc) {
            const fmt = (n: string, c: RegExp | null) => (c ? `:${n}(...)` : `:${n}`)
            throw new Error(
              `Conflicting param constraints at the same trie level: ` +
                `'${fmt(name, existing)}' vs '${fmt(name, incoming)}' for param ':${name}'`,
            )
          }
        }
        paramNames.push(name)
        node = node.paramChild
      } else if (seg[0] === '*') {
        const name = seg.slice(1) || 'wildcard'
        if (!node.wildcardChild) {
          node.wildcardChild = new TrieNode()
          node.wildcardName = name
        }
        paramNames.push(name)
        node = node.wildcardChild
        // Wildcards consume the rest of the path; later segments are ignored
        // by the matcher anyway, but we don't allow more registration past *.
        break
      } else {
        let child = node.staticChildren.get(seg)
        if (!child) {
          child = new TrieNode()
          node.staticChildren.set(seg, child)
        }
        node = child
      }
    }

    node.paramNames = paramNames
    return node
  }

  /**
   * Look up a route. At every level the order is static, `:param`, `*wild`;
   * when the preferred branch leads nowhere, the walk returns to the nearest
   * level that still has an untried branch. See ADR 0007.
   *
   * Cost: a frame is recorded only where a level offers more than one branch,
   * so a lookup without ambiguity allocates nothing extra. Each trie node sits
   * at a fixed depth and is entered at most once per lookup, so the work is
   * bounded by the registered routes and never by what a client sends.
   */
  find(method: HttpMethod, path: string): MatchResult | MatchMiss {
    const segments = splitPath(path)
    const paramValues: string[] = []
    let frames: Frame[] | null = null
    let allowed: readonly HttpMethod[] | null = null

    let node: TrieNode = this.root
    let i = 0
    let stage: Stage = TRY_STATIC

    for (;;) {
      let deadEnd = false
      while (i < segments.length) {
        const seg = segments[i]!
        if (seg.length === 0) {
          i++
          continue
        }

        if (stage === TRY_STATIC) {
          const staticChild = node.staticChildren.get(seg)
          if (staticChild) {
            if (node.paramChild || node.wildcardChild) {
              ;(frames ??= []).push({ node, segIdx: i, paramCount: paramValues.length, stage: TRY_PARAM })
            }
            node = staticChild
            i++
            continue
          }
        }

        if (stage !== TRY_WILDCARD && node.paramChild) {
          // Hot-path gate: only constrained params (a tiny minority of routes)
          // run a regex; for the rest this is one field load and a branch.
          //
          // SECURITY: a constrained param MUST be tested against the SAME string
          // the handler receives, i.e. the DECODED value, not the raw
          // percent-encoded segment. Testing the raw segment lets `%2f`/`%2e`/`%00`
          // smuggle a '/' '.' or NUL past a constraint that was written to forbid
          // them (e.g. `:file([^/]+)` used as a traversal guard).
          const constraint = node.paramChild.paramConstraint
          const decoded = decodeParam(seg)
          if (constraint === null || constraint.test(decoded)) {
            if (node.wildcardChild) {
              ;(frames ??= []).push({ node, segIdx: i, paramCount: paramValues.length, stage: TRY_WILDCARD })
            }
            paramValues.push(decoded)
            node = node.paramChild
            i++
            stage = TRY_STATIC
            continue
          }
        }

        if (node.wildcardChild) {
          paramValues.push(decodeParam(segments.slice(i).join('/')))
          node = node.wildcardChild
          break
        }

        deadEnd = true
        break
      }

      if (!deadEnd) {
        const handler = node.handlers[method]
        if (handler) {
          return { handler, params: buildParams(node.paramNames, paramValues), allowed: methodsOf(node) }
        }
        // The path exists, but not for this method. A less specific route may
        // still serve it; if none does, `Allow` has to name all of them.
        const here = methodsOf(node)
        if (here.length > 0) allowed = allowed === null ? here : [...new Set([...allowed, ...here])]
      }

      const frame = frames?.pop()
      if (frame === undefined) {
        return allowed === null ? { kind: 'not-found' } : { kind: 'method-not-allowed', allowed }
      }
      node = frame.node
      i = frame.segIdx
      paramValues.length = frame.paramCount
      stage = frame.stage
    }
  }
}

const TRY_STATIC = 0
const TRY_PARAM = 1
const TRY_WILDCARD = 2
type Stage = typeof TRY_STATIC | typeof TRY_PARAM | typeof TRY_WILDCARD

/** A level the walk can return to, and the next branch to try there. */
interface Frame {
  node: TrieNode
  segIdx: number
  /** `paramValues.length` at that level; later captures are dropped. */
  paramCount: number
  stage: Stage
}

function methodsOf(node: TrieNode): readonly HttpMethod[] {
  return (node.allowedMethods ??= Object.keys(node.handlers) as HttpMethod[])
}

/**
 * One allocation per match. Stable key insertion order (driven by the names
 * recorded at insert time) keeps one V8 hidden class per route.
 */
function buildParams(names: readonly string[], values: readonly string[]): Record<string, string> {
  if (names.length === 0) return EMPTY_PARAMS
  const params: Record<string, string> = {}
  for (let j = 0; j < names.length; j++) params[names[j]!] = values[j]!
  return params
}

/** Shared frozen empty-params sentinel — exported so the dispatcher can identity-compare. */
export const EMPTY_PARAMS: Record<string, string> = Object.freeze({}) as Record<string, string>

/**
 * Split `/users/42/posts` into `['users', '42', 'posts']`. Reused by both
 * insert and lookup, so the implementation is hot — manual scan beats
 * `String.prototype.split` only marginally; we use split for clarity.
 */
function splitPath(path: string): string[] {
  // Strip leading and trailing slash for a stable segment count.
  let start = 0
  let end = path.length
  if (start < end && path[start] === '/') start++
  if (end > start && path[end - 1] === '/') end--
  if (start >= end) return []
  return path.slice(start, end).split('/')
}

/**
 * Split a route PATTERN into segments. Unlike a request path, a pattern may
 * contain '/' inside a constraint group (`:file([^/]+)`, the traversal guard
 * the docs recommend), which must not end the segment. Insert-time only.
 */
export function splitPattern(path: string): string[] {
  if (path.indexOf('(') === -1) return splitPath(path)
  const out: string[] = []
  let depth = 0
  let inClass = false
  let current = ''
  for (let i = 0; i < path.length; i++) {
    const c = path[i]!
    // Only a param segment can open a group: '(' elsewhere is literal text.
    if (depth === 0) {
      if (c === '/') {
        out.push(current)
        current = ''
        continue
      }
      if (c === '(' && current[0] === ':') depth = 1
    } else if (c === '\\') {
      current += c + (path[++i] ?? '')
      continue
    } else if (inClass) {
      if (c === ']') inClass = false
    } else if (c === '[') {
      inClass = true
    } else if (c === '(') {
      depth++
    } else if (c === ')') {
      depth--
    }
    current += c
  }
  // An unbalanced group is not a group: fall back to the plain split.
  if (depth !== 0) return splitPath(path)
  out.push(current)
  // Same outer-slash trimming as splitPath.
  if (out.length > 1 && out[0] === '') out.shift()
  if (out.length > 0 && out[out.length - 1] === '') out.pop()
  return out
}

/**
 * Every concrete pattern an optional-param route stands for, the full one
 * first: `/users/:id?` gives `['/users/:id?', '/users']`. Compose-time only, so
 * the matcher needs no notion of "optional".
 *
 * In a run of optionals only the tail can be missing (`/:year?/:month?` never
 * means "month without year"), which keeps the result unambiguous.
 *
 * `allowAmbiguous` is for middleware prefixes. A route has to decide which
 * param a segment belongs to; a prefix only asks whether any form matches.
 */
export function expandOptionalParams(path: string, allowAmbiguous = false): string[] {
  if (path.indexOf('?') === -1) return [path]
  const segments = splitPattern(path).filter((s) => s.length > 0)
  const isOptional = (s: string | undefined): boolean =>
    s !== undefined && s[0] === ':' && s[s.length - 1] === '?'
  if (!segments.some(isOptional)) return [path]

  let variants: string[][] = [[]]
  for (let i = 0; i < segments.length; ) {
    if (!isOptional(segments[i])) {
      for (const v of variants) v.push(segments[i]!)
      i++
      continue
    }
    let end = i
    while (isOptional(segments[end])) end++
    if (!allowAmbiguous && segments[end]?.[0] === ':') {
      throw new Error(
        `Optional param '${segments[end - 1]}' cannot be followed by the required param ` +
          `'${segments[end]}' in '${path}': a single segment could mean either`,
      )
    }
    const run = segments.slice(i, end)
    const next: string[][] = []
    for (let keep = run.length; keep >= 0; keep--) {
      for (const v of variants) next.push(v.concat(run.slice(0, keep)))
    }
    variants = next
    i = end
  }
  return variants.map((v) => '/' + v.join('/'))
}

/**
 * Parse a `:param` segment into its clean name and an optional compiled
 * constraint. Runs at *insert* time only (never on the request hot path), so
 * the regex compile cost is paid once per route.
 *
 * Grammar handled:
 *   `:name`            → { name: 'name', constraint: null }
 *   `:name?`           → { name: 'name', constraint: null }
 *   `:name(regex)`     → { name: 'name', constraint: /^(?:regex)$/ }
 *   `:name(regex)?`    → { name: 'name', constraint: /^(?:regex)$/ }
 *
 * The constraint is anchored with `^(?:...)$` so it must match the *entire*
 * segment — a partial match (e.g. `\d+` against `12a`) does NOT slip through.
 * The `(?:...)` wrapper keeps the user's alternations (`a|b`) from binding
 * past the anchors.
 */
export function parseParamSegment(seg: string): { name: string; constraint: RegExp | null } {
  // Strip the leading ':'.
  let body = seg.slice(1)

  // Strip a trailing optional marker first; it sits *after* the constraint
  // group in the documented grammar (`:id(\d+)?`).
  if (body.length > 0 && body[body.length - 1] === '?') {
    body = body.slice(0, -1)
  }

  // Detect a constraint group: `name(regex)`. The regex body is everything
  // between the first '(' and the final ')'.
  const open = body.indexOf('(')
  if (open !== -1 && body[body.length - 1] === ')') {
    const name = body.slice(0, open)
    const pattern = body.slice(open + 1, -1)
    // Anchor fully so the constraint governs the whole segment.
    return { name, constraint: new RegExp(`^(?:${pattern})$`) }
  }
  // `:name([a-z]+).json` used to become an unconstrained param with the odd
  // name `name([a-z]+).json`: the check its author relied on was dropped
  // without a word, and `..%2F..%2Fetc%2Fpasswd` matched.
  if (open !== -1 || body.indexOf(')') !== -1) {
    throw new TypeError(
      `Invalid route segment '${seg}': a constraint must be the last thing in its segment, ` +
        `as in ':name([a-z]+)'. Put the rest into the pattern, for example ':name([a-z]+\\.json)'.`,
    )
  }

  return { name: body, constraint: null }
}

function decodeParam(raw: string): string {
  // Hot path: skip decode if no '%' present.
  if (raw.indexOf('%') === -1) return raw
  try {
    return decodeURIComponent(raw)
  } catch {
    return raw
  }
}
