/**
 * What must have run, worked out from the app description alone.
 *
 * The promise under test is the one in the JSDoc of `app.use(prefix, mw)`:
 * the prefix is compared with the request path, whichever route serves it and
 * however the path is spelled (escapes, dot segments, letter case). The oracle
 * states a LOWER bound on that promise, as a handful of readings of a request
 * that need no knowledge of how the framework matches:
 *
 * - the router's reading: the path split on `/`, empty segments dropped, each
 *   segment percent-decoded;
 * - the handler's reading: the route's own pattern with the param values the
 *   handler received put back in, i.e. the resource it believes it serves;
 * - for both, what a file system makes of them: an escaped slash or a
 *   backslash separates too, and `.` and `..` are resolved.
 *
 * A guard whose prefix covers any of these must have run before whatever
 * answered. The framework runs guards for more spellings than these (what a
 * URL parser makes of the path, names that only Windows treats as equal);
 * that is allowed. Only for requests without any odd spelling is the bound
 * exact, and there the oracle also checks that no guard ran that should not
 * have.
 */
import type { FlatApp, FlatGuard, FlatRoute, Seg, TraceEvent } from './app-model.ts'
import { renderPath } from './app-model.ts'
import type { Violation } from './harness.ts'

export type TransportName = 'inject' | 'http1' | 'http2'

export interface FuzzRequest {
  /** Sent as written. Not limited to methods the router knows. */
  method: string
  /** The request target: the request line of HTTP/1, `:path` of HTTP/2, `url` of inject. */
  target: string
  /** HTTP/2 only. node:http2 accepts a `:path` without a slash when this is not http(s). */
  scheme?: string
}

/** What the client saw. `rejected` means the request never produced a response. */
export type Outcome = { status: number } | { rejected: string }

/** A guard violation, with the index of the request that caused it. */
export interface GuardViolation extends Violation {
  at: number
}

function decode(segment: string): string {
  if (segment.indexOf('%') === -1) return segment
  try {
    return decodeURIComponent(segment)
  } catch {
    return segment
  }
}

/** `scheme://authority` of an absolute-form target (RFC 9112 section 3.2.2). */
const ABSOLUTE_FORM = /^[a-z][a-z0-9+.-]*:\/\/[^/?#]*/i

/** The router's reading. Transports drop the authority of an absolute form; inject takes the URL as it is. */
export function requestView(target: string, transport: TransportName): string[] {
  let path = target
  if (transport !== 'inject') path = path.replace(ABSOLUTE_FORM, '')
  const query = path.indexOf('?')
  if (query !== -1) path = path.slice(0, query)
  return path
    .split('/')
    .filter((s) => s.length > 0)
    .map(decode)
}

/** One way to read a request as path segments, with a name for the report. */
export interface Reading {
  label: string
  segments: string[]
}

function resolveDots(segments: readonly string[]): string[] {
  const out: string[] = []
  for (const segment of segments) {
    if (segment === '.') continue
    if (segment === '..') out.pop()
    else out.push(segment)
  }
  return out
}

/**
 * A reading plus what a file system makes of it. A decoded param value goes
 * into a file path or another URL as it is, so `a%2Fb` ends up as two
 * segments there, `a\\b` does on Windows, and `x/..` as none.
 */
export function readings(label: string, segments: readonly string[]): Reading[] {
  const separated = segments.flatMap((s) => s.split(/[/\\]/)).filter((s) => s.length > 0)
  const out: Reading[] = [
    { label, segments: [...segments] },
    { label: `${label}, escaped slashes and backslashes separating`, segments: separated },
    { label: `${label}, dot segments resolved`, segments: resolveDots(segments) },
    { label: `${label}, separators and dot segments resolved`, segments: resolveDots(separated) },
  ]
  const seen = new Set<string>()
  return out.filter((r) => {
    const key = JSON.stringify(r.segments)
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

/**
 * The handler's reading: the path of the resource it served, which is its
 * route pattern with the values it received in `ctx.params` filled in, read
 * like any other path. `null` when a required param never arrived. An
 * optional param the request left out is absent from the path as well.
 *
 * The values are decoded already and are not decoded again here.
 */
export function handlerView(route: FlatRoute, params: Record<string, string | undefined>): string[] | null {
  const pieces: string[] = []
  for (const seg of route.segs) {
    if (seg.kind === 'lit') {
      pieces.push(decode(seg.text))
    } else if (seg.kind === 'param') {
      const value = params[seg.name]
      if (value === undefined) {
        if (seg.optional) continue
        return null
      }
      pieces.push(value)
    } else {
      const value = params[seg.name ?? 'wildcard']
      if (value === undefined) return null
      pieces.push(value)
    }
  }
  return pieces
    .join('/')
    .split('/')
    .filter((s) => s.length > 0)
}

/**
 * The prefixes an optional param stands for. In a run of optionals only the
 * tail can be missing, as documented for routes: `/:year?/:month?` is never
 * "month without year".
 */
export function prefixForms(prefix: readonly Seg[]): Seg[][] {
  let forms: Seg[][] = [[]]
  for (let i = 0; i < prefix.length; ) {
    const seg = prefix[i] as Seg
    if (seg.kind !== 'param' || !seg.optional) {
      for (const form of forms) form.push(seg)
      i++
      continue
    }
    let end = i
    while (end < prefix.length) {
      const next = prefix[end] as Seg
      if (next.kind !== 'param' || !next.optional) break
      end++
    }
    const run = prefix.slice(i, end)
    const next: Seg[][] = []
    for (let keep = run.length; keep >= 0; keep--) {
      for (const form of forms) next.push(form.concat(run.slice(0, keep)))
    }
    forms = next
    i = end
  }
  return forms
}

/**
 * Whether a prefix covers a path given as decoded segments. Literals compare
 * without regard to ASCII letter case, which is the least the documented
 * case-insensitive comparison can mean.
 */
export function covers(prefix: readonly Seg[], have: readonly string[]): boolean {
  return prefixForms(prefix).some((form) => {
    if (form.length > have.length) return false
    return form.every((seg, i) => {
      const segment = have[i] as string
      if (seg.kind === 'lit') return decode(seg.text).toLowerCase() === segment.toLowerCase()
      if (seg.kind === 'wild') return true
      return seg.constraint === null || new RegExp(`^(?:${seg.constraint})$`).test(segment)
    })
  })
}

const PLAIN_TARGET = /^(?:\/[A-Za-z0-9_-]+)*\/?$/
const PLAIN_LITERAL = /^[A-Za-z0-9_-]+$/

/** A target with one reading only: no escapes, dots, doubled slashes, query. */
export function isPlainTarget(target: string): boolean {
  return target.length > 0 && PLAIN_TARGET.test(target)
}

function isPlainPrefix(prefix: readonly Seg[]): boolean {
  return prefix.every((seg) => seg.kind !== 'lit' || PLAIN_LITERAL.test(seg.text))
}

function describeGuard(guard: FlatGuard): string {
  return `guard${guard.id} (absolute prefix ${renderPath(guard.prefix)})`
}

function describeEvent(event: TraceEvent): string {
  if (event.kind === 'guard') return `guard${event.id}`
  if (event.kind === 'route') return `route${event.id} ${JSON.stringify(event.params)}`
  return 'fallback'
}

/**
 * Compare the trace of one request with what the description requires.
 *
 * @param index position of the request in its case, carried into the violation
 */
export function judge(
  flat: FlatApp,
  request: FuzzRequest,
  transport: TransportName,
  outcome: Outcome,
  trace: readonly TraceEvent[],
  index: number,
): GuardViolation | null {
  const fail = (kind: string, message: string): GuardViolation => ({
    kind,
    at: index,
    message:
      `${message}\n` +
      `request: ${request.method} ${JSON.stringify(request.target)} over ${transport}` +
      (request.scheme === undefined ? '' : ` with :scheme ${request.scheme}`) +
      `\noutcome: ${'status' in outcome ? `status ${outcome.status}` : `rejected (${outcome.rejected})`}` +
      `\nran: ${trace.map(describeEvent).join(', ') || 'nothing'}`,
  })

  const served = trace.findIndex((e) => e.kind !== 'guard')
  if (served === -1) {
    // Refused before dispatch (a malformed request line, an oversized header)
    // is fine. An answer nothing in the app produced is not: that is what a
    // handler table with `Object.prototype` behind it looked like.
    if (trace.length > 0) return fail('unserved', 'guards ran, but neither a route nor the fallback answered')
    if ('status' in outcome && outcome.status >= 200 && outcome.status < 300) {
      return fail('unserved', `status ${outcome.status} came from neither a route nor the fallback`)
    }
    return null
  }
  if (trace.some((e, i) => i !== served && e.kind !== 'guard')) {
    return fail('served-twice', 'more than one handler answered the request')
  }
  const event = trace[served] as Exclude<TraceEvent, { kind: 'guard' }>
  if (!('status' in outcome) || outcome.status !== 200) {
    return fail('bad-status', 'the request was answered by the app, but the client did not get its 200')
  }

  // "One reading for everyone": a transport that hands on a target without its
  // first slash lets `ctx.path.startsWith('/admin')` in user code miss it.
  if (transport !== 'inject' && event.path[0] !== '/' && event.path !== '*') {
    return fail('path-shape', `ctx.path is ${JSON.stringify(event.path)}: a transport must deliver a path that starts with '/'`)
  }

  const views: Reading[] = readings('the request as the router reads it', requestView(request.target, transport))
  let route: FlatRoute | undefined
  if (event.kind === 'route') {
    route = flat.routes.find((r) => r.id === event.id)
    if (route === undefined) return fail('unknown-route', `route${event.id} is not part of the app`)
    const view = handlerView(route, event.params)
    if (view === null) {
      return fail('missing-param', `route${event.id} (${renderPath(route.segs)}) ran without one of its required params`)
    }
    views.push(...readings('the resource the handler served', view))
  }

  const before = trace.slice(0, served)
  const ranBefore = (id: number): boolean => before.some((e) => e.kind === 'guard' && e.id === id)
  const runs = (id: number): number => trace.filter((e) => e.kind === 'guard' && e.id === id).length
  const who = route === undefined ? 'the fallback' : `route${route.id} (${renderPath(route.segs)})`
  const exact = isPlainTarget(request.target)

  for (const guard of flat.guards) {
    const covered = views.find((view) => covers(guard.prefix, view.segments))
    const must = covered !== undefined
    if (covered !== undefined && !ranBefore(guard.id)) {
      return fail(
        'guard-skipped',
        `${describeGuard(guard)} did not run before ${who} answered.\n` +
          `in scope by this reading: /${covered.segments.join('/')}  (${covered.label})`,
      )
    }
    if (runs(guard.id) > 1) return fail('guard-repeated', `${describeGuard(guard)} ran ${runs(guard.id)} times for one request`)
    if (exact && !must && runs(guard.id) > 0 && isPlainPrefix(guard.prefix)) {
      return fail('guard-overran', `${describeGuard(guard)} ran for a plainly spelled request outside its prefix`)
    }
  }

  // Guards passed positionally belong to one route and to nothing else.
  for (const other of flat.routes) {
    for (const id of other.inline) {
      if (other === route) {
        if (!ranBefore(id)) return fail('guard-skipped', `inline guard${id} did not run before ${who} answered`)
      } else if (runs(id) > 0 && !(route?.inline.includes(id) ?? false)) {
        return fail('guard-overran', `inline guard${id} of route${other.id} ran, but ${who} answered`)
      }
    }
  }
  return null
}
