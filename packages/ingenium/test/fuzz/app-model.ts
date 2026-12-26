/**
 * A description of an app as data: routes, prefix middleware ("guards"),
 * mounted routers and scopes.
 *
 * The fuzz tests never look at how the framework decides which middleware
 * applies. They build the app from this description, watch what ran, and
 * compare with what the description says must have run. Keeping the app as
 * data is also what makes a failure printable and shrinkable.
 */
import { IngeniumApp, type IngeniumAppOptions } from '../../src/app.ts'
import type { IngeniumHandler, IngeniumMiddleware } from '../../src/middleware/types.ts'
import type { PluginTarget } from '../../src/plugin/types.ts'
import { Router } from '../../src/router/router.ts'
import type { HttpMethod } from '../../src/router/types.ts'

// ── Patterns ───────────────────────────────────────────────────────────────

/** One segment of a route pattern or middleware prefix. */
export type Seg =
  | { kind: 'lit'; text: string }
  | { kind: 'param'; name: string; constraint: string | null; optional: boolean }
  | { kind: 'wild'; name: string | null }

export const lit = (text: string): Seg => ({ kind: 'lit', text })
export const param = (name: string, constraint: string | null = null, optional = false): Seg => ({
  kind: 'param',
  name,
  constraint,
  optional,
})
export const wild = (name: string | null = null): Seg => ({ kind: 'wild', name })

export function renderSeg(seg: Seg): string {
  if (seg.kind === 'lit') return seg.text
  if (seg.kind === 'wild') return '*' + (seg.name ?? '')
  return ':' + seg.name + (seg.constraint === null ? '' : `(${seg.constraint})`) + (seg.optional ? '?' : '')
}

export function renderPath(segs: readonly Seg[]): string {
  return '/' + segs.map(renderSeg).join('/')
}

/**
 * Read a pattern written by hand, for the regression cases. Not a copy of the
 * framework's parser: it splits on every `/`, so a constraint that contains one
 * has to be built with `param()` instead.
 */
export function pattern(text: string): Seg[] {
  return text
    .split('/')
    .filter((s) => s.length > 0)
    .map((s): Seg => {
      if (s[0] === '*') return wild(s.length > 1 ? s.slice(1) : null)
      if (s[0] !== ':') return lit(s)
      const m = /^:([A-Za-z_]\w*)(?:\((.*)\))?(\?)?$/.exec(s)
      if (m === null) throw new Error(`pattern(): cannot read segment '${s}'`)
      return param(m[1] as string, m[2] ?? null, m[3] === '?')
    })
}

// ── App description ────────────────────────────────────────────────────────

export interface RouteSpec {
  kind: 'route'
  id: number
  method: HttpMethod
  /** Relative to the container the route is registered in. */
  segs: Seg[]
  /** Ids of guards passed positionally: `app.get(path, guard, handler)`. */
  inline: number[]
}

export interface GuardSpec {
  kind: 'guard'
  id: number
  /** Relative prefix. Empty means "everything below the container". */
  segs: Seg[]
  /** `before` wraps the same registration in a Sinatra-style filter. */
  via: 'use' | 'before'
  /** Written with a trailing `/*`, which the docs say changes nothing. */
  star: boolean
}

export interface MountSpec {
  kind: 'mount'
  /** `app.use(prefix, router)` or `app.scope(prefix, fn)`. */
  via: 'router' | 'scope'
  segs: Seg[]
  items: Item[]
  /** Routers only: mount first and fill afterwards, or the other way round. */
  mountFirst: boolean
}

export type Item = RouteSpec | GuardSpec | MountSpec

export interface AppSpec {
  items: Item[]
}

// ── What ran ───────────────────────────────────────────────────────────────

export type TraceEvent =
  | { kind: 'guard'; id: number }
  | { kind: 'route'; id: number; params: Record<string, string | undefined>; path: string }
  /** No route answered; the catch-all middleware did, as a static file server would. */
  | { kind: 'fallback'; path: string }

export interface BuiltApp {
  app: IngeniumApp
  /** Events of the request in flight. The caller empties it between requests. */
  trace: TraceEvent[]
}

type Target =
  | { kind: 'app'; app: PluginTarget }
  | { kind: 'router'; router: Router }

/** Build the real app. Every guard and handler only records that it ran. */
export function buildApp(spec: AppSpec, options: IngeniumAppOptions = {}): BuiltApp {
  const app = new IngeniumApp(options)
  const trace: TraceEvent[] = []

  const guard =
    (id: number): IngeniumMiddleware =>
    async (_ctx, next) => {
      trace.push({ kind: 'guard', id })
      await next()
    }
  // A `before` filter has no `next`: the framework continues after it returns.
  const filter =
    (id: number): IngeniumMiddleware =>
    () => {
      trace.push({ kind: 'guard', id })
    }
  const handler =
    (id: number): IngeniumHandler =>
    (ctx) => {
      trace.push({ kind: 'route', id, params: { ...ctx.params }, path: ctx.path })
      return 'route:' + id
    }

  const fill = (target: Target, items: readonly Item[]): void => {
    for (const item of items) {
      if (item.kind === 'route') {
        const path = renderPath(item.segs)
        const args = [...item.inline.map(guard), handler(item.id)] as [...IngeniumMiddleware[], IngeniumHandler]
        if (target.kind === 'router') target.router.method(item.method, path, ...args)
        else target.app.method(item.method, path, ...args)
      } else if (item.kind === 'guard') {
        const prefix = renderPath(item.segs) + (item.star ? (item.segs.length === 0 ? '*' : '/*') : '')
        const bare = item.segs.length === 0 && !item.star
        if (item.via === 'before') {
          if (target.kind === 'router') throw new Error('a Router has no before()')
          if (bare) target.app.before(filter(item.id))
          else target.app.before(prefix, filter(item.id))
        } else if (target.kind === 'router') {
          if (bare) target.router.use(guard(item.id))
          else target.router.use(prefix, guard(item.id))
        } else if (bare) {
          target.app.use(guard(item.id))
        } else {
          target.app.use(prefix, guard(item.id))
        }
      } else if (item.via === 'scope') {
        if (target.kind === 'router') throw new Error('a Router has no scope()')
        void target.app.scope(renderPath(item.segs), (scope) => fill({ kind: 'app', app: scope }, item.items))
      } else {
        const router = new Router()
        const mount = (): void => {
          if (target.kind === 'router') target.router.use(renderPath(item.segs), router)
          else target.app.use(renderPath(item.segs), router)
        }
        if (item.mountFirst) mount()
        fill({ kind: 'router', router }, item.items)
        if (!item.mountFirst) mount()
      }
    }
  }
  fill({ kind: 'app', app }, spec.items)

  // Answers what no route did, the way `ingenium.static()` would for a file.
  // It writes after `next()` returns, so it comes last whatever its position.
  app.use(async (ctx, next) => {
    await next()
    if (trace.some((e) => e.kind === 'route')) return
    trace.push({ kind: 'fallback', path: ctx.path })
    ctx.text('fallback')
  })
  return { app, trace }
}

// ── The description, flattened ─────────────────────────────────────────────

export interface FlatGuard {
  id: number
  /** Absolute prefix: the container's prefix followed by the guard's own. */
  prefix: Seg[]
}

export interface FlatRoute {
  id: number
  method: HttpMethod
  /** Absolute pattern. */
  segs: Seg[]
  inline: number[]
}

export interface FlatApp {
  guards: FlatGuard[]
  routes: FlatRoute[]
}

/**
 * Absolute prefixes and patterns. This is the whole contract of mounting: a
 * container adds its prefix in front of everything registered inside it.
 */
export function flatten(spec: AppSpec): FlatApp {
  const flat: FlatApp = { guards: [], routes: [] }
  const walk = (items: readonly Item[], prefix: readonly Seg[]): void => {
    for (const item of items) {
      if (item.kind === 'route') {
        flat.routes.push({ id: item.id, method: item.method, segs: [...prefix, ...item.segs], inline: item.inline })
      } else if (item.kind === 'guard') {
        flat.guards.push({ id: item.id, prefix: [...prefix, ...item.segs] })
      } else {
        walk(item.items, [...prefix, ...item.segs])
      }
    }
  }
  walk(spec.items, [])
  return flat
}

// ── Printing ───────────────────────────────────────────────────────────────

const quote = (text: string): string => JSON.stringify(text)

/** The description as the code that registers it. */
export function showSpec(spec: AppSpec): string {
  const lines: string[] = []
  let routers = 0
  const walk = (items: readonly Item[], target: string, depth: number): void => {
    const pad = '  '.repeat(depth)
    for (const item of items) {
      if (item.kind === 'route') {
        const inline = item.inline.map((id) => `guard${id}, `).join('')
        lines.push(`${pad}${target}.${item.method.toLowerCase()}(${quote(renderPath(item.segs))}, ${inline}route${item.id})`)
      } else if (item.kind === 'guard') {
        const prefix = renderPath(item.segs) + (item.star ? (item.segs.length === 0 ? '*' : '/*') : '')
        const arg = item.segs.length === 0 && !item.star ? '' : quote(prefix) + ', '
        lines.push(`${pad}${target}.${item.via}(${arg}guard${item.id})`)
      } else if (item.via === 'scope') {
        const name = `s${depth + 1}`
        lines.push(`${pad}${target}.scope(${quote(renderPath(item.segs))}, (${name}) => {`)
        walk(item.items, name, depth + 1)
        lines.push(`${pad}})`)
      } else {
        const name = `router${++routers}`
        const mount = `${pad}${target}.use(${quote(renderPath(item.segs))}, ${name})`
        lines.push(`${pad}const ${name} = new Router()`)
        if (item.mountFirst) lines.push(mount)
        walk(item.items, name, depth)
        if (!item.mountFirst) lines.push(mount)
      }
    }
  }
  walk(spec.items, 'app', 0)
  return lines.join('\n')
}
