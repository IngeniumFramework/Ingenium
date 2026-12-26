/**
 * Requests that once reached a handler without the middleware registered on
 * their path, written down as fuzz cases.
 *
 * Explicit cases rather than seeds: a seed stops reproducing its case the day
 * the generator changes, and nothing would say so. These go through the same
 * check as generated cases (`checkGuardCase`), on every transport that can
 * carry the request.
 *
 * To add one, paste the "minimal failing case" a fuzz run printed.
 */
import type { HttpMethod } from '../../src/router/types.ts'
import type { AppSpec, GuardSpec, Item, MountSpec, RouteSpec } from './app-model.ts'
import { pattern } from './app-model.ts'
import type { FuzzRequest, TransportName } from './guard-oracle.ts'

export interface RegressionCase {
  name: string
  /** What closed it, for whoever sees it fail again. */
  fixed: string
  spec: AppSpec
  request: FuzzRequest
  /**
   * Transports on which the request gets through to the app. On the others
   * the parser refuses it (HTTP/1 has no target without a slash), and the case
   * only checks that this stays harmless.
   */
  reaches: TransportName[]
  /** The route that answers and the guard that has to run first. */
  route: number
  guard: number
}

const use = (id: number, prefix: string): GuardSpec => ({ kind: 'guard', id, segs: pattern(prefix), via: 'use', star: false })
const before = (id: number, prefix: string): GuardSpec => ({ ...use(id, prefix), via: 'before' })
const get = (id: number, path: string, method: HttpMethod = 'GET'): RouteSpec => ({
  kind: 'route',
  id,
  method,
  segs: pattern(path),
  inline: [],
})
const router = (prefix: string, items: Item[]): MountSpec => ({ kind: 'mount', via: 'router', segs: pattern(prefix), items, mountFirst: true })
const scope = (prefix: string, items: Item[]): MountSpec => ({ ...router(prefix, items), via: 'scope' })

const ALL: TransportName[] = ['inject', 'http1', 'http2']
/** node:http2 passes a `:path` without a slash on when `:scheme` is not http(s). */
const NO_SLASH: TransportName[] = ['inject', 'http2']

const MISSING_SLASH =
  '0.0.7: transports add the missing first slash (request-target.ts) and the scope matcher treats such a path as irregular (isIrregularPath)'
const ROUTER_READING = "0.0.7: prefixes are also compared with the router's own reading, split first and decode each segment (pathForms)"
const LETTER_CASE = '0.0.7: literal route segments are compared with the prefix case-insensitively (relateScope)'
const ESCAPED_LITERAL =
  '0.0.8: a literal route written with an escape or a backslash gets the same runtime check as a param route (relateScope)'

export const REGRESSIONS: RegressionCase[] = [
  // ── A request target without a leading slash ───────────────────────────
  {
    name: 'no leading slash, param route',
    fixed: MISSING_SLASH,
    spec: { items: [use(1, '/admin'), get(2, '/:section/report')] },
    request: { method: 'GET', target: 'admin/report', scheme: 'x' },
    reaches: NO_SLASH,
    route: 2,
    guard: 1,
  },
  {
    name: 'no leading slash, wildcard route',
    fixed: MISSING_SLASH,
    spec: { items: [get(1, '/files/*path'), use(2, '/files/private')] },
    request: { method: 'GET', target: 'files/private/k', scheme: 'x' },
    reaches: NO_SLASH,
    route: 1,
    guard: 2,
  },
  {
    name: 'no leading slash, guard inside a mounted router',
    fixed: MISSING_SLASH,
    spec: { items: [router('/admin', [use(1, '/')]), get(2, '/:section/:page')] },
    request: { method: 'GET', target: 'admin/users?x=1', scheme: 'x' },
    reaches: NO_SLASH,
    route: 2,
    guard: 1,
  },

  // ── An escaped slash in one segment, an escaped letter in the next ──────
  {
    name: 'escaped slash shifts the guarded segment',
    fixed: ROUTER_READING,
    spec: { items: [use(1, '/:lang/admin'), get(2, '/:lang/:page')] },
    request: { method: 'GET', target: '/e%2Fn/%61dmin' },
    reaches: ALL,
    route: 2,
    guard: 1,
  },
  {
    name: 'escaped slash shifts the guarded segment, wildcard route',
    fixed: ROUTER_READING,
    spec: { items: [use(1, '/:lang/admin'), get(2, '/*')] },
    request: { method: 'GET', target: '/e%2Fn/%61dmin' },
    reaches: ALL,
    route: 2,
    guard: 1,
  },
  {
    name: 'escaped slash shifts the guarded segment, before filter in a scope',
    fixed: ROUTER_READING,
    spec: { items: [scope('/:lang', [before(1, '/admin'), get(2, '/:page')])] },
    request: { method: 'GET', target: '/e%2fn/a%64min' },
    reaches: ALL,
    route: 2,
    guard: 1,
  },

  // ── Prefix and literal route in different letter case ───────────────────
  {
    name: 'literal route in another letter case',
    fixed: LETTER_CASE,
    spec: { items: [use(1, '/admin'), get(2, '/Admin/panel')] },
    request: { method: 'GET', target: '/Admin/panel' },
    reaches: ALL,
    route: 2,
    guard: 1,
  },
  {
    name: 'literal start of a wildcard route in another letter case',
    fixed: LETTER_CASE,
    spec: { items: [use(1, '/admin'), get(2, '/ADMIN/*rest')] },
    request: { method: 'GET', target: '/ADMIN/x' },
    reaches: ALL,
    route: 2,
    guard: 1,
  },
  {
    name: 'prefix in another letter case than the literal route',
    fixed: LETTER_CASE,
    spec: { items: [get(1, '/admin/panel', 'POST'), use(2, '/Admin')] },
    request: { method: 'POST', target: '/admin/panel' },
    reaches: ALL,
    route: 1,
    guard: 2,
  },

  // ── Found by these fuzzers: a literal route written with a separator ────
  {
    name: 'literal route with an escaped slash',
    fixed: ESCAPED_LITERAL,
    spec: { items: [use(1, '/admin'), get(2, '/admin%2Fx')] },
    request: { method: 'GET', target: '/admin%2Fx' },
    reaches: ALL,
    route: 2,
    guard: 1,
  },
  {
    name: 'literal route with an escaped slash, prefix two segments deep',
    fixed: ESCAPED_LITERAL,
    spec: { items: [use(1, '/admin/x'), get(2, '/admin%2Fx/:id')] },
    request: { method: 'GET', target: '/admin%2Fx/7' },
    reaches: ALL,
    route: 2,
    guard: 1,
  },
  {
    name: 'literal route with a backslash',
    fixed: ESCAPED_LITERAL,
    spec: { items: [get(1, '/x\\me'), use(2, '/x')] },
    request: { method: 'GET', target: '/x\\me' },
    reaches: ALL,
    route: 1,
    guard: 2,
  },
]
