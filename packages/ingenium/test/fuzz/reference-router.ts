/**
 * A router that is slow and easy to check by reading it.
 *
 * It keeps no tree. For a request it tries every registered pattern, one
 * after the other, and then picks among those that fit by the documented
 * rules (ADR 0001 and 0007):
 *
 * - a literal segment beats a `:param`, which beats a `*wildcard`, decided at
 *   the first segment where two patterns differ in kind;
 * - the first pattern in that order that has a handler for the method wins;
 * - if patterns fit but none has the method, the answer is 405 with the
 *   methods of all of them; if none fits, 404.
 *
 * Patterns arrive as segment lists, so nothing here parses pattern text.
 */
import type { Seg } from './app-model.ts'

export interface RefRoute {
  id: number
  method: string
  segs: Seg[]
}

interface Entry {
  id: number
  /** Names of the route's params and wildcard, in order. */
  names: string[]
}

/** All routes with the same concrete pattern: one place in any router. */
export interface RefLeaf {
  /** The pattern, optional params either kept as required or dropped. */
  segs: Seg[]
  handlers: Map<string, Entry>
}

export type RefResult =
  | { kind: 'hit'; id: number; params: Record<string, string>; allowed: string[] }
  | { kind: 'method-not-allowed'; allowed: string[] }
  | { kind: 'not-found' }

function decode(text: string): string {
  if (text.indexOf('%') === -1) return text
  try {
    return decodeURIComponent(text)
  } catch {
    return text
  }
}

/** Same pattern means same literals in the same places; names and constraints do not count. */
export function shapeOf(segs: readonly Seg[]): string {
  return segs.map((s) => (s.kind === 'lit' ? 'L' + s.text : s.kind === 'param' ? ':' : '*')).join('/')
}

export function namesOf(segs: readonly Seg[]): string[] {
  const out: string[] = []
  for (const seg of segs) {
    if (seg.kind === 'param') out.push(seg.name)
    else if (seg.kind === 'wild') out.push(seg.name ?? 'wildcard')
  }
  return out
}

/**
 * The patterns an optional-param route stands for, the full one first. In a
 * run of optionals only the tail can be missing.
 */
function expand(segs: readonly Seg[]): Seg[][] {
  let forms: Seg[][] = [[]]
  for (let i = 0; i < segs.length; ) {
    const seg = segs[i] as Seg
    if (seg.kind !== 'param' || !seg.optional) {
      for (const form of forms) form.push(seg)
      i++
      continue
    }
    let end = i
    while (end < segs.length) {
      const next = segs[end] as Seg
      if (next.kind !== 'param' || !next.optional) break
      end++
    }
    const run = segs.slice(i, end)
    const next: Seg[][] = []
    for (let keep = run.length; keep >= 0; keep--) {
      for (const form of forms) next.push(form.concat(run.slice(0, keep)))
    }
    forms = next
    i = end
  }
  return forms
}

export interface LeafRules {
  /**
   * The app's rules on top of the trie's: optional params stand for several
   * patterns, a route written out in full beats one that is only implied, and
   * GET also answers HEAD. Without it, each route is exactly one pattern.
   */
  app: boolean
}

export function buildLeaves(routes: readonly RefRoute[], rules: LeafRules): RefLeaf[] {
  const leaves = new Map<string, RefLeaf>()
  const implied = new Map<string, Set<string>>()
  const leafOf = (segs: Seg[]): RefLeaf => {
    const key = shapeOf(segs)
    let leaf = leaves.get(key)
    if (leaf === undefined) leaves.set(key, (leaf = { segs, handlers: new Map() }))
    return leaf
  }

  // Routes as written: a later registration replaces an earlier one.
  for (const route of routes) {
    const full = rules.app ? (expand(route.segs)[0] as Seg[]) : route.segs
    leafOf(full).handlers.set(route.method, { id: route.id, names: namesOf(full) })
  }
  if (rules.app) {
    // Routes implied by leaving optional params out. They never replace a route
    // that was written out, and among themselves the later registration wins.
    for (const route of routes) {
      for (const form of expand(route.segs).slice(1)) {
        const leaf = leafOf(form)
        const key = shapeOf(form)
        let methods = implied.get(key)
        if (methods === undefined) implied.set(key, (methods = new Set()))
        if (leaf.handlers.has(route.method) && !methods.has(route.method)) continue
        leaf.handlers.set(route.method, { id: route.id, names: namesOf(form) })
        methods.add(route.method)
      }
    }
    // RFC 9110 section 9.3.2: HEAD is GET without the body.
    for (const leaf of leaves.values()) {
      const get = leaf.handlers.get('GET')
      if (get !== undefined && !leaf.handlers.has('HEAD')) leaf.handlers.set('HEAD', get)
    }
  }
  return [...leaves.values()]
}

/**
 * Fit one pattern to a path. Returns the captured values and, per pattern
 * segment, its kind as a rank: 0 literal, 1 param, 2 wildcard.
 */
function fit(segs: readonly Seg[], parts: readonly string[]): { values: string[]; ranks: number[] } | null {
  const values: string[] = []
  const ranks: number[] = []
  let at = 0
  const skipEmpty = (): void => {
    while (at < parts.length && parts[at] === '') at++
  }
  for (const seg of segs) {
    skipEmpty()
    if (at >= parts.length) return null
    const part = parts[at] as string
    if (seg.kind === 'wild') {
      // Everything that is left, slashes included, decoded in one go.
      values.push(decode(parts.slice(at).join('/')))
      ranks.push(2)
      return { values, ranks }
    }
    if (seg.kind === 'lit') {
      // Literals compare with the path as sent. `%61` is not `a` here.
      if (part !== seg.text) return null
      ranks.push(0)
    } else {
      const value = decode(part)
      if (seg.constraint !== null && !new RegExp(`^(?:${seg.constraint})$`).test(value)) return null
      values.push(value)
      ranks.push(1)
    }
    at++
  }
  skipEmpty()
  return at === parts.length ? { values, ranks } : null
}

function compareRanks(a: readonly number[], b: readonly number[]): number {
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    if (a[i] !== b[i]) return (a[i] as number) - (b[i] as number)
  }
  return a.length - b.length
}

export function refMatch(leaves: readonly RefLeaf[], method: string, path: string): RefResult {
  // One slash at each end carries no meaning. Empty segments in between are
  // skipped by `fit`, except inside what a wildcard captures.
  let inner = path
  if (inner.startsWith('/')) inner = inner.slice(1)
  if (inner.endsWith('/')) inner = inner.slice(0, -1)
  const parts = inner === '' ? [] : inner.split('/')

  const fits: { leaf: RefLeaf; values: string[]; ranks: number[] }[] = []
  for (const leaf of leaves) {
    const result = fit(leaf.segs, parts)
    if (result !== null) fits.push({ leaf, ...result })
  }
  fits.sort((a, b) => compareRanks(a.ranks, b.ranks))

  for (const { leaf, values } of fits) {
    const entry = leaf.handlers.get(method)
    if (entry === undefined) continue
    const params: Record<string, string> = {}
    entry.names.forEach((name, i) => (params[name] = values[i] as string))
    return { kind: 'hit', id: entry.id, params, allowed: [...leaf.handlers.keys()].sort() }
  }
  if (fits.length === 0) return { kind: 'not-found' }
  const allowed = new Set<string>()
  for (const { leaf } of fits) for (const m of leaf.handlers.keys()) allowed.add(m)
  return { kind: 'method-not-allowed', allowed: [...allowed].sort() }
}
