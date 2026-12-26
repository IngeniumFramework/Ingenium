/**
 * Property: the router finds what a brute-force matcher finds.
 *
 * Once against `RouterTrie` itself (handler, params, allowed methods, kind of
 * miss), and once through `app.inject()`, where composition adds optional
 * params, HEAD for GET and the 404/405 responses. The reference is in
 * `reference-router.ts`.
 */
import { IngeniumApp } from '../../src/app.ts'
import type { ComposedHandler } from '../../src/middleware/types.ts'
import { RouterTrie } from '../../src/router/trie.ts'
import type { HttpMethod } from '../../src/router/types.ts'
import type { AppSpec, RouteSpec } from './app-model.ts'
import { renderPath, showSpec } from './app-model.ts'
import { genApp, shrinkApp } from './generate.ts'
import { fuzzSuite, property, type Stats, type Violation } from './harness.ts'
import type { Rng } from './prng.ts'
import { buildLeaves, namesOf, refMatch, shapeOf, type RefResult } from './reference-router.ts'

interface Lookup {
  method: string
  path: string
}

interface RouterCase {
  /** Routes only, all at the top level. */
  spec: AppSpec
  lookups: Lookup[]
}

const METHODS = [
  [10, 'GET'],
  [4, 'POST'],
  [3, 'DELETE'],
  [3, 'HEAD'],
  [1, 'OPTIONS'],
  // Not a method. Whatever the router does with it, it must not find a handler.
  [1, 'constructor'],
] as const

const WORDS = ['admin', 'public', 'api', 'users', 'x', 'me', 'Admin', '7', '42', 'abc', '%61dmin', 'a%2Fb', 'x%zz', 'admin.', ''] as const

function routesOf(spec: AppSpec): RouteSpec[] {
  return spec.items.filter((item): item is RouteSpec => item.kind === 'route')
}

/** A path near one of the routes: mostly its own segments, sometimes not. */
function genLookup(rng: Rng, routes: readonly RouteSpec[]): Lookup {
  const segments: string[] = []
  const base = routes.length > 0 && rng.chance(0.85) ? rng.pick(routes).segs : []
  for (const seg of base) {
    if (seg.kind === 'lit') segments.push(rng.chance(0.9) ? seg.text : rng.pick(WORDS))
    else if (seg.kind === 'param') {
      if (!(seg.optional && rng.chance(0.4))) segments.push(rng.pick(WORDS))
    } else {
      for (let n = rng.range(0, 3); n > 0; n--) segments.push(rng.pick(WORDS))
    }
  }
  if (rng.chance(0.15)) segments.push(rng.pick(WORDS))
  if (segments.length > 0 && rng.chance(0.15)) segments.pop()
  if (rng.chance(0.1)) segments.splice(rng.int(segments.length + 1), 0, '')
  let path = '/' + segments.join('/')
  if (rng.chance(0.12)) path += '/'
  if (rng.chance(0.04)) path = path.slice(1)
  return { method: rng.weighted(METHODS), path }
}

function genRouterCase(rng: Rng, lookups: number, optionals: boolean): RouterCase {
  const spec = genApp(rng, { minItems: 1, maxItems: 7, guards: false })
  if (!optionals) {
    // The trie has no notion of "optional"; composition expands such routes
    // before it inserts them.
    for (const route of routesOf(spec)) {
      for (const seg of route.segs) if (seg.kind === 'param') seg.optional = false
    }
  }
  const list: Lookup[] = []
  for (let i = 0; i < lookups; i++) list.push(genLookup(rng, routesOf(spec)))
  return { spec, lookups: list }
}

function showRouterCase(c: RouterCase): string {
  return [showSpec(c.spec) || '(no routes)', '', 'lookups:', ...c.lookups.map((l) => `  ${l.method} ${JSON.stringify(l.path)}`)].join('\n')
}

function* shrinkRouterCase(c: RouterCase, violation: Violation): Iterable<RouterCase> {
  if (c.lookups.length > 1) {
    const at = (violation as { at?: number }).at
    if (at !== undefined) yield { ...c, lookups: [c.lookups[at] as Lookup] }
    return
  }
  for (const spec of shrinkApp(c.spec)) yield { ...c, spec }
  const lookup = c.lookups[0]
  if (lookup === undefined) return
  const pieces = lookup.path.split('/')
  for (let i = 1; i < pieces.length; i++) {
    yield { ...c, lookups: [{ ...lookup, path: [...pieces.slice(0, i), ...pieces.slice(i + 1)].join('/') }] }
  }
  if (lookup.method !== 'GET') yield { ...c, lookups: [{ ...lookup, method: 'GET' }] }
}

const sorted = (list: readonly string[]): string => [...list].sort().join(',')

function describe(result: RefResult): string {
  if (result.kind === 'hit') return `route${result.id} with params ${JSON.stringify(result.params)}, allowed [${sorted(result.allowed)}]`
  if (result.kind === 'method-not-allowed') return `405, allowed [${sorted(result.allowed)}]`
  return '404'
}

function mismatch(at: number, lookup: Lookup, want: RefResult, got: string): Violation & { at: number } {
  return {
    kind: 'mismatch',
    at,
    message: `${lookup.method} ${JSON.stringify(lookup.path)}\n  reference: ${describe(want)}\n  router:    ${got}`,
  }
}

/** `RouterTrie` on its own, filled the way composition fills it. */
async function checkTrie(c: RouterCase, stats: Stats): Promise<Violation | null> {
  const routes = routesOf(c.spec)
  const trie = new RouterTrie()
  const ids = new Map<ComposedHandler, number>()
  // A leaf keeps the param names of the last pattern inserted there.
  const lastNames = new Map<string, string[]>()
  for (const route of routes) {
    const handler: ComposedHandler = async () => {}
    ids.set(handler, route.id)
    trie.insert(renderPath(route.segs)).handlers[route.method] = handler
    lastNames.set(shapeOf(route.segs), namesOf(route.segs))
  }
  const leaves = buildLeaves(routes, { app: false })
  for (const leaf of leaves) {
    const names = lastNames.get(shapeOf(leaf.segs)) as string[]
    for (const entry of leaf.handlers.values()) entry.names = names
  }

  for (let i = 0; i < c.lookups.length; i++) {
    const lookup = c.lookups[i] as Lookup
    stats.requests++
    const want = refMatch(leaves, lookup.method, lookup.path)
    const found = trie.find(lookup.method as HttpMethod, lookup.path)
    let got: RefResult
    if ('handler' in found) {
      const id = ids.get(found.handler)
      if (id === undefined) return mismatch(i, lookup, want, 'a handler that was never registered')
      got = { kind: 'hit', id, params: { ...found.params }, allowed: [...found.allowed] }
    } else if (found.kind === 'method-not-allowed') {
      got = { kind: 'method-not-allowed', allowed: [...found.allowed] }
    } else {
      got = { kind: 'not-found' }
    }
    if (describe(got) !== describe(want)) return mismatch(i, lookup, want, describe(got))
  }
  return null
}

/** The same routes behind a composed app: optional params, HEAD, 404 and 405. */
async function checkApp(c: RouterCase, stats: Stats): Promise<Violation | null> {
  const routes = routesOf(c.spec)
  const app = new IngeniumApp()
  let served: { id: number; params: Record<string, string> } | null = null
  for (const route of routes) {
    app.method(route.method, renderPath(route.segs), (ctx) => {
      served = { id: route.id, params: { ...ctx.params } }
      return 'ok'
    })
  }
  const leaves = buildLeaves(routes, { app: true })

  for (let i = 0; i < c.lookups.length; i++) {
    const lookup = c.lookups[i] as Lookup
    stats.requests++
    served = null
    const want = refMatch(leaves, lookup.method, lookup.path)
    const res = await app.inject({ method: lookup.method as 'GET', url: lookup.path })
    const ran = served as { id: number; params: Record<string, string> } | null
    let got: string
    if (ran !== null) got = `route${ran.id} with params ${JSON.stringify(ran.params)}, status ${res.status}`
    else if (res.status === 405) got = `405, allowed [${sorted(String(res.headers['allow'] ?? '').split(', ').filter((m) => m !== ''))}]`
    else got = String(res.status)
    let expected: string
    if (want.kind === 'hit') expected = `route${want.id} with params ${JSON.stringify(want.params)}, status 200`
    else expected = describe(want)
    if (got !== expected) return mismatch(i, lookup, want, got)
  }
  return null
}

function routerProperty(
  name: string,
  check: (c: RouterCase, stats: Stats) => Promise<Violation | null>,
  opts: { seed: number; iterations: number; optionals: boolean },
) {
  return property<RouterCase>({
    name,
    seed: opts.seed,
    iterations: opts.iterations,
    generate: (rng) => genRouterCase(rng, 16, opts.optionals),
    check,
    shrink: shrinkRouterCase,
    show: showRouterCase,
  })
}

fuzzSuite('packages/ingenium/test/fuzz/router.fuzz.test.ts', 'fuzz: the router against a reference matcher', [
  routerProperty('the trie finds what the reference matcher finds', checkTrie, { seed: 0x2b3c0000, iterations: 3000, optionals: false }),
  routerProperty('a composed app routes like the reference matcher', checkApp, { seed: 0x2b3d0000, iterations: 2000, optionals: true }),
])
