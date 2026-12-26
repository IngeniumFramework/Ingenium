/**
 * Random apps and random spellings of request paths.
 *
 * The vocabulary is deliberately tiny. With six literals, a guard prefix, a
 * route and a request collide all the time, and collisions are where a guard
 * can be skipped. The spellings are the ones the 0.0.7 bypasses used, plus
 * their neighbours: letter case, percent escapes (of letters, slashes, dots),
 * doubled and trailing slashes, dot segments, a missing first slash.
 */
import type { HttpMethod } from '../../src/router/types.ts'
import type { AppSpec, GuardSpec, Item, MountSpec, RouteSpec, Seg } from './app-model.ts'
import { flatten, lit, param, wild } from './app-model.ts'
import type { FuzzRequest } from './guard-oracle.ts'
import type { Rng } from './prng.ts'

const LITERALS = ['admin', 'public', 'api', 'users', 'x', 'me'] as const
/** Literals that have more than one spelling or reading. Rare, on purpose. */
const ODD_LITERALS = ['Admin', 'ADMIN', '%61dmin', 'admin.', 'caf\u00e9', 'admin%2Fx', 'x\\me', '..', 'v1.0'] as const
const CONSTRAINTS = ['\\d+', '[a-z]+', '[^/]+', 'admin|me'] as const
const PARAM_NAMES = ['id', 'name', 'section', 'lang', 'page', 'key', 'tenant'] as const

function genLiteral(rng: Rng): Seg {
  return lit(rng.chance(0.12) ? rng.pick(ODD_LITERALS) : rng.pick(LITERALS))
}

// ── Keeping generated routes registrable ───────────────────────────────────

/**
 * The trie refuses two params at one position unless name and constraint are
 * the same. A random app would fail to compose most of the time, so the
 * generator remembers what each position already holds and reuses it.
 */
class ParamSlots {
  private readonly slots = new Map<string, { name: string; constraint: string | null }>()

  private static key(before: readonly Seg[]): string {
    return before.map((s) => (s.kind === 'lit' ? 'L' + s.text : s.kind === 'param' ? ':' : '*')).join('/')
  }

  /**
   * Make an absolute pattern agree with what is registered, then register it.
   * Changes `segs` in place; `false` when no agreement is possible.
   *
   * @param fixed number of leading segments that belong to a mount and are settled already
   */
  claim(segs: Seg[], fixed: number): boolean {
    // Every concrete pattern the route stands for, as index lists into `segs`.
    let forms: number[][] = [[]]
    for (let i = 0; i < segs.length; ) {
      const seg = segs[i] as Seg
      if (seg.kind !== 'param' || !seg.optional) {
        for (const form of forms) form.push(i)
        i++
        continue
      }
      let end = i
      while (end < segs.length && isOptional(segs[end] as Seg)) end++
      const next: number[][] = []
      for (let keep = end - i; keep >= 0; keep--) {
        for (const form of forms) next.push(form.concat(range(i, i + keep)))
      }
      forms = next
      i = end
    }

    const positions = new Map<number, Set<string>>()
    for (const form of forms) {
      form.forEach((index, at) => {
        if ((segs[index] as Seg).kind !== 'param') return
        const key = ParamSlots.key(form.slice(0, at).map((j) => segs[j] as Seg))
        let keys = positions.get(index)
        if (keys === undefined) positions.set(index, (keys = new Set()))
        keys.add(key)
      })
    }

    for (const [index, keys] of positions) {
      const seg = segs[index] as Extract<Seg, { kind: 'param' }>
      let taken: { name: string; constraint: string | null } | undefined
      for (const key of keys) {
        const slot = this.slots.get(key)
        if (slot === undefined) continue
        if (taken !== undefined && (taken.name !== slot.name || taken.constraint !== slot.constraint)) return false
        taken = slot
      }
      if (taken === undefined) continue
      if (index < fixed) {
        if (taken.name !== seg.name || taken.constraint !== seg.constraint) return false
      } else {
        seg.name = taken.name
        seg.constraint = taken.constraint
      }
    }
    const names = segs.filter((s) => s.kind === 'param').map((s) => (s as { name: string }).name)
    if (new Set(names).size !== names.length) return false

    for (const [index, keys] of positions) {
      const seg = segs[index] as Extract<Seg, { kind: 'param' }>
      for (const key of keys) this.slots.set(key, { name: seg.name, constraint: seg.constraint })
    }
    return true
  }
}

function isOptional(seg: Seg): boolean {
  return seg.kind === 'param' && seg.optional
}

function range(from: number, to: number): number[] {
  const out: number[] = []
  for (let i = from; i < to; i++) out.push(i)
  return out
}

// ── Apps ───────────────────────────────────────────────────────────────────

export interface AppShape {
  /** Top-level registrations: at least this many, at most `maxItems`. */
  minItems: number
  maxItems: number
  /** Routers, scopes and guards. Off for the router tests, which want routes only. */
  guards: boolean
}

export const GUARDED_APP: AppShape = { minItems: 3, maxItems: 7, guards: true }

interface GenState {
  rng: Rng
  slots: ParamSlots
  nextId: number
}

function genRouteSegs(rng: Rng): Seg[] {
  const length = rng.weighted([
    [1, 0],
    [5, 1],
    [6, 2],
    [3, 3],
  ])
  const segs: Seg[] = []
  for (let i = 0; i < length; i++) {
    const last = i === length - 1
    const kind = rng.weighted([
      [10, 'lit'],
      [8, 'param'],
      [last ? 3 : 0, 'wild'],
    ] as const)
    if (kind === 'lit') segs.push(genLiteral(rng))
    else if (kind === 'wild') segs.push(wild(rng.chance(0.5) ? 'rest' : null))
    else segs.push(param(rng.pick(PARAM_NAMES), rng.chance(0.25) ? rng.pick(CONSTRAINTS) : null, rng.chance(0.18)))
  }
  return segs
}

/**
 * An optional param directly before a required one is refused at compose
 * time (one segment could be either), so such a param becomes required.
 */
function settleOptionals(segs: Seg[]): void {
  for (let i = segs.length - 2; i >= 0; i--) {
    const seg = segs[i] as Seg
    const next = segs[i + 1] as Seg
    if (seg.kind === 'param' && seg.optional && next.kind === 'param' && !next.optional) seg.optional = false
  }
}

function genRoute(state: GenState, mount: readonly Seg[], methods: readonly HttpMethod[], withInline: boolean): RouteSpec | null {
  const { rng } = state
  for (let attempt = 0; attempt < 8; attempt++) {
    const segs = genRouteSegs(rng)
    const absolute = [...mount.map((s) => ({ ...s })), ...segs]
    settleOptionals(absolute)
    if (!state.slots.claim(absolute, mount.length)) continue
    const inline: number[] = []
    if (withInline && rng.chance(0.12)) inline.push(state.nextId++)
    return { kind: 'route', id: state.nextId++, method: rng.pick(methods), segs: absolute.slice(mount.length), inline }
  }
  return null
}

function genGuard(state: GenState, inRouter: boolean): GuardSpec {
  const { rng } = state
  const length = rng.weighted([
    [2, 0],
    [9, 1],
    [5, 2],
    [1, 3],
  ])
  const segs: Seg[] = []
  for (let i = 0; i < length; i++) {
    if (rng.chance(0.75)) segs.push(genLiteral(rng))
    else segs.push(param(rng.pick(PARAM_NAMES), rng.chance(0.4) ? rng.pick(CONSTRAINTS) : null, rng.chance(0.25)))
  }
  return {
    kind: 'guard',
    id: state.nextId++,
    segs,
    via: !inRouter && rng.chance(0.2) ? 'before' : 'use',
    star: rng.chance(0.1),
  }
}

function genMount(state: GenState, mount: readonly Seg[], inRouter: boolean, depth: number): MountSpec | null {
  const { rng } = state
  const segs: Seg[] = []
  const length = rng.chance(0.8) ? 1 : 2
  for (let i = 0; i < length; i++) {
    segs.push(rng.chance(0.8) ? genLiteral(rng) : param(rng.pick(PARAM_NAMES), rng.chance(0.2) ? rng.pick(CONSTRAINTS) : null))
  }
  const absolute = [...mount, ...segs]
  // Settles the names of the mount's own params before anything is put inside.
  if (!state.slots.claim(absolute, mount.length)) return null
  const via = inRouter || rng.chance(0.5) ? 'router' : 'scope'
  return {
    kind: 'mount',
    via,
    segs,
    mountFirst: rng.chance(0.5),
    items: genItems(state, absolute, via === 'router', depth + 1, rng.range(1, 4), true),
  }
}

function genItems(state: GenState, mount: readonly Seg[], inRouter: boolean, depth: number, count: number, guards: boolean): Item[] {
  const { rng } = state
  const items: Item[] = []
  for (let i = 0; i < count; i++) {
    const kind = guards
      ? rng.weighted([
          [5, 'route'],
          [4, 'guard'],
          [depth < 2 ? 2 : 0, 'mount'],
        ] as const)
      : 'route'
    let item: Item | null
    if (kind === 'route') item = genRoute(state, mount, guards ? GUARD_METHODS : ROUTER_METHODS, guards)
    else if (kind === 'guard') item = genGuard(state, inRouter)
    else item = genMount(state, mount, inRouter, depth)
    if (item !== null) items.push(item)
  }
  return items
}

/** Mostly GET, so that most requests reach a route rather than a 405. */
const GUARD_METHODS: readonly HttpMethod[] = ['GET', 'GET', 'GET', 'GET', 'POST']
const ROUTER_METHODS: readonly HttpMethod[] = ['GET', 'GET', 'POST', 'DELETE', 'HEAD']

export function genApp(rng: Rng, shape: AppShape = GUARDED_APP): AppSpec {
  const state: GenState = { rng, slots: new ParamSlots(), nextId: 1 }
  return { items: genItems(state, [], false, 0, rng.range(shape.minItems, shape.maxItems), shape.guards) }
}

// ── Requests ───────────────────────────────────────────────────────────────

const VALUES = ['7', '42', 'abc', 'q'] as const

function hex(code: number, rng: Rng): string {
  const text = code.toString(16).padStart(2, '0')
  return '%' + (rng.chance(0.5) ? text.toUpperCase() : text)
}

/** Percent-encode one character the way a client would: UTF-8, byte by byte. */
function escapeChar(char: string, rng: Rng): string {
  return [...Buffer.from(char, 'utf8')].map((byte) => hex(byte, rng)).join('')
}

/** Another spelling of one segment. Most of them decode to the same text; some do not. */
function respell(segment: string, rng: Rng): string {
  if (segment.length === 0) return segment
  const at = rng.int(segment.length)
  const kind = rng.weighted([
    [5, 'upper'],
    [4, 'capital'],
    [8, 'escape-one'],
    [3, 'escape-all'],
    [2, 'escape-twice'],
    [3, 'dot-tail'],
    [2, 'space-tail'],
    [1, 'nul-tail'],
    [1, 'matrix'],
    [4, 'slash-inside'],
    [2, 'slash-before'],
    [2, 'slash-after'],
    [2, 'backslash'],
    [2, 'unicode'],
    [2, 'escaped-dot-tail'],
    [1, 'bad-escape'],
  ] as const)
  switch (kind) {
    case 'upper':
      return segment.toUpperCase()
    case 'capital':
      return (segment[0] as string).toUpperCase() + segment.slice(1)
    case 'escape-one':
      return segment.slice(0, at) + escapeChar(segment[at] as string, rng) + segment.slice(at + 1)
    case 'escape-all':
      return [...segment].map((c) => (c === '%' ? c : escapeChar(c, rng))).join('')
    case 'escape-twice':
      return segment.slice(0, at) + escapeChar(segment[at] as string, rng).replace(/%/g, '%25') + segment.slice(at + 1)
    case 'dot-tail':
      return segment + '.'
    case 'space-tail':
      return segment + '%20'
    case 'nul-tail':
      return segment + '%00'
    case 'matrix':
      return segment + ';a=1'
    case 'slash-inside':
      return segment.length < 2 ? segment : segment.slice(0, 1) + hex(0x2f, rng) + segment.slice(1)
    case 'slash-before':
      return rng.pick(['x', 'e', '..', '']) + hex(0x2f, rng) + segment
    case 'slash-after':
      return segment + hex(0x2f, rng) + rng.pick(['x', '..', ''])
    case 'backslash':
      return rng.chance(0.5) ? 'x\\' + segment : segment + '\\x'
    case 'unicode':
      // Dotless i, long s, a precomposed accent: characters that case folding
      // or normalization may or may not map onto ASCII.
      return segment.replace(/[is]/, (c) => (c === 'i' ? '\u0131' : '\u017f'))
    case 'escaped-dot-tail':
      return segment + hex(0x2e, rng)
    case 'bad-escape':
      return segment + '%zz'
  }
}

/** Raw segments for a pattern: literals as written, params and wildcards filled in. */
function instantiate(segs: readonly Seg[], words: readonly string[], rng: Rng): string[] {
  const value = (): string => (rng.chance(0.6) ? rng.pick(words) : rng.pick(VALUES))
  const out: string[] = []
  for (const seg of segs) {
    if (seg.kind === 'lit') {
      out.push(seg.text)
    } else if (seg.kind === 'param') {
      if (seg.optional && rng.chance(0.3)) continue
      out.push(value())
    } else {
      for (let n = rng.range(1, 3); n > 0; n--) out.push(value())
    }
  }
  return out
}

const REQUEST_METHODS = [
  [80, 'GET'],
  [6, 'HEAD'],
  [8, 'POST'],
  [2, 'OPTIONS'],
  // Not methods at all. HTTP/2 passes any token on, and a lookup table with
  // `Object.prototype` behind it once "found" a handler for these.
  [2, 'constructor'],
  [1, '__proto__'],
  [1, 'get'],
] as const

/**
 * One request aimed at the app: built from one of its routes or guard
 * prefixes, then respelled.
 */
export function genRequest(rng: Rng, spec: AppSpec): FuzzRequest {
  const flat = flatten(spec)
  const words = new Set<string>(LITERALS)
  const collect = (segs: readonly Seg[]): void => {
    for (const seg of segs) if (seg.kind === 'lit') words.add(seg.text)
  }
  flat.routes.forEach((r) => collect(r.segs))
  flat.guards.forEach((g) => collect(g.prefix))
  const vocabulary = [...words]

  const source = rng.weighted([
    [flat.routes.length > 0 ? 6 : 0, 'route'],
    [flat.guards.length > 0 ? 3 : 0, 'guard'],
    [2, 'random'],
  ] as const)
  let segments: string[]
  if (source === 'route') {
    segments = instantiate(rng.pick(flat.routes).segs, vocabulary, rng)
  } else if (source === 'guard') {
    segments = instantiate(rng.pick(flat.guards).prefix, vocabulary, rng)
    for (let n = rng.range(0, 2); n > 0; n--) segments.push(rng.chance(0.7) ? rng.pick(vocabulary) : rng.pick(VALUES))
  } else {
    segments = []
    for (let n = rng.range(0, 4); n > 0; n--) segments.push(rng.chance(0.8) ? rng.pick(vocabulary) : rng.pick(VALUES))
  }
  // A guarded word where the route has something else: the request a guard on
  // `/admin` exists for, arriving at `/:section/report`.
  if (segments.length > 0 && rng.chance(0.25)) segments[rng.int(segments.length)] = rng.pick(vocabulary)

  // About half of all requests stay exactly as built; the oracle is exact for those.
  if (rng.chance(0.55)) {
    segments = segments.map((s) => (rng.chance(0.3) ? respell(s, rng) : s))
    const insertAt = (): number => rng.int(segments.length + 1)
    if (rng.chance(0.12)) segments.splice(insertAt(), 0, '')
    if (rng.chance(0.08)) segments.splice(insertAt(), 0, rng.pick(['.', '%2e', '%2E']))
    if (rng.chance(0.1)) segments.splice(insertAt(), 0, rng.pick(['x', 'public', 'x%2Fy']), rng.pick(['..', '%2e%2e', '.%2E', '%2E.']))
    if (segments.length > 1 && rng.chance(0.08)) {
      const at = rng.int(segments.length - 1)
      segments.splice(at, 2, (segments[at] as string) + rng.pick(['%2F', '%2f', '\\', '%5C']) + (segments[at + 1] as string))
    }
  }

  let target = '/' + segments.join('/')
  if (rng.chance(0.1)) target += '/'
  if (rng.chance(0.08)) target = target.slice(1)
  else if (rng.chance(0.04)) target = '/' + target
  else if (rng.chance(0.04)) target = rng.pick(['http://host', 'x://h', 'HTTP://user@host:80']) + target
  if (rng.chance(0.12)) target += rng.pick(['?x=1', '?', '?next=/admin', '?a=%2Fadmin', '#x', '?x#/admin'])

  const request: FuzzRequest = { method: rng.weighted(REQUEST_METHODS), target }
  if (target[0] !== '/' ? rng.chance(0.85) : rng.chance(0.05)) request.scheme = 'x'
  return request
}

// ── Shrinking ──────────────────────────────────────────────────────────────

function clone<T>(value: T): T {
  return structuredClone(value)
}

/** Every item with the list that holds it, depth first. */
function* locate(items: Item[]): Iterable<{ list: Item[]; index: number; item: Item }> {
  for (let index = 0; index < items.length; index++) {
    const item = items[index] as Item
    yield { list: items, index, item }
    if (item.kind === 'mount') yield* locate(item.items)
  }
}

/** Smaller apps: fewer registrations first, then flatter, then plainer. */
export function* shrinkApp(spec: AppSpec): Iterable<AppSpec> {
  const count = [...locate(spec.items)].length
  for (let n = 0; n < count; n++) {
    const copy = clone(spec)
    const at = [...locate(copy.items)][n] as { list: Item[]; index: number }
    at.list.splice(at.index, 1)
    yield copy
  }
  for (let n = 0; n < count; n++) {
    const copy = clone(spec)
    const at = [...locate(copy.items)][n] as { list: Item[]; index: number; item: Item }
    const item = at.item
    if (item.kind === 'mount') {
      // The mount's content, registered where the mount was, prefix in front.
      const lifted = item.items.map((child): Item => ({ ...child, segs: [...item.segs, ...child.segs] }))
      at.list.splice(at.index, 1, ...lifted)
      yield copy
    } else if (item.kind === 'guard') {
      if (item.via === 'before' || item.star) {
        item.via = 'use'
        item.star = false
        yield copy
      }
    } else if (item.inline.length > 0) {
      item.inline = []
      yield copy
    }
  }
  for (let n = 0; n < count; n++) {
    const original = [...locate(spec.items)][n] as { item: Item }
    for (let s = 0; s < original.item.segs.length; s++) {
      const seg = original.item.segs[s] as Seg
      if (seg.kind !== 'param' || (seg.constraint === null && !seg.optional)) continue
      const copy = clone(spec)
      const target = ([...locate(copy.items)][n] as { item: Item }).item.segs[s] as Extract<Seg, { kind: 'param' }>
      target.constraint = null
      target.optional = false
      yield copy
    }
  }
}

/** Shorter and plainer spellings of one request. */
export function* shrinkRequest(request: FuzzRequest): Iterable<FuzzRequest> {
  const { target } = request
  if (request.method !== 'GET') yield { ...request, method: 'GET' }
  if (request.scheme !== undefined) yield { method: request.method, target }
  const cut = target.search(/[?#]/)
  if (cut !== -1) yield { ...request, target: target.slice(0, cut) }
  const authority = /^[a-z][a-z0-9+.-]*:\/\/[^/?#]*/i.exec(target)
  if (authority !== null) yield { ...request, target: target.slice(authority[0].length) }
  // The first slash stays while anything else can go: a case that fails with
  // it is a different finding from one that needs it gone.
  const slash = target[0] === '/' ? 1 : 0
  const pieces = target.split('/')
  for (let i = slash; i < pieces.length; i++) {
    if (pieces.length > 1) yield { ...request, target: [...pieces.slice(0, i), ...pieces.slice(i + 1)].join('/') }
  }
  const decoded = target.replace(/%([0-9a-f]{2})/gi, (escape, digits: string) => {
    const code = parseInt(digits, 16)
    return code > 0x20 && code < 0x7f && code !== 0x25 ? String.fromCharCode(code) : escape
  })
  if (decoded !== target) {
    yield { ...request, target: decoded }
    // One escape at a time, for the case that only some of them matter.
    const escapes = [...target.matchAll(/%[0-9a-f]{2}/gi)]
    for (const m of escapes) {
      const code = parseInt(m[0].slice(1), 16)
      if (code <= 0x20 || code >= 0x7f || code === 0x25) continue
      const at = m.index as number
      yield { ...request, target: target.slice(0, at) + String.fromCharCode(code) + target.slice(at + 3) }
    }
  }
  if (target.toLowerCase() !== target) yield { ...request, target: target.toLowerCase() }
  if (target.length <= 48) {
    for (let i = slash; i < target.length; i++) yield { ...request, target: target.slice(0, i) + target.slice(i + 1) }
  }
}

