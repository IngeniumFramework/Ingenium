/**
 * Regression: nothing one request puts on its context may be visible to the
 * next request that gets the same pooled instance.
 *
 * `reset()` only knows declared fields. `ctx.user = ...`, `ctx.session`,
 * decorator values and patched methods used to survive it, so an
 * unauthenticated request could read the identity of the previous caller.
 */
import { describe, it, expect } from 'vitest'
import { IngeniumApp } from '../src/app.ts'
import { IngeniumContext } from '../src/context/context.ts'
import { IngeniumContextPool } from '../src/context/pool.ts'

type Loose = IngeniumContext & Record<PropertyKey, unknown>

describe('security: pooled context does not leak between requests', () => {
  it('ctx.user set by auth middleware is gone for the next, anonymous request', async () => {
    const app = new IngeniumApp({ poolSize: 1 })
    app.use(async (ctx, next) => {
      if (ctx.headers.authorization) (ctx as Loose).user = 'root'
      await next()
    })
    app.get('/me', (ctx) => ({ user: (ctx as Loose).user ?? null, has: 'user' in ctx }))

    const first = await app.inject({ url: '/me', headers: { authorization: 'x' } })
    expect(first.json()).toEqual({ user: 'root', has: true })
    const second = await app.inject({ url: '/me' })
    expect(second.json()).toEqual({ user: null, has: false })
  })

  it('decorator values are not visible to the next request in onRequest hooks', async () => {
    const app = new IngeniumApp({ poolSize: 1 })
    const seen: unknown[] = []
    app.hooks.onRequest((ctx) => {
      seen.push((ctx as Loose).user, (ctx as Loose).at)
    })
    app.decorate('user', (ctx) => ctx.headers['x-user'])
    app.decorateRequest('at', (ctx) => ctx.headers['x-user'])
    app.get('/', (ctx) => ({ user: (ctx as Loose).user ?? null }))

    await app.inject({ url: '/', headers: { 'x-user': 'alice' } })
    const res = await app.inject({ url: '/' })
    expect(res.json()).toEqual({ user: null })
    expect(seen).toEqual([undefined, undefined, undefined, undefined])
  })

  const contaminations: Record<string, (ctx: Loose) => void> = {
    'plain property': (ctx) => { ctx.user = 1 },
    'property set to undefined': (ctx) => { ctx.user = undefined },
    'integer-like key': (ctx) => { (ctx as Record<PropertyKey, unknown>)[0] = 1 },
    'non-enumerable property': (ctx) => { Object.defineProperty(ctx, 'user', { value: 1 }) },
    'symbol key': (ctx) => { ctx[Symbol('user')] = 1 },
    accessor: (ctx) => { Object.defineProperty(ctx, 'user', { get: () => 1, configurable: true }) },
    'patched writer': (ctx) => { ctx.json = () => {} },
    'shadowed prototype getter': (ctx) => { Object.defineProperty(ctx, 'ip', { value: '10.0.0.1' }) },
    'replaced body accessor': (ctx) => { (ctx as { body: unknown }).body = { admin: true } },
    'patched body accessor': (ctx) => { ctx.body.json = async <T>() => ({ admin: true }) as T },
    'property on the body accessor': (ctx) => { (ctx.body as unknown as Loose).parsed = 1 },
    'frozen instance': (ctx) => { Object.freeze(ctx) },
    'deletion hiding an addition': (ctx) => {
      delete (ctx as { state?: unknown }).state
      ctx.user = 1
    },
  }
  for (const [name, contaminate] of Object.entries(contaminations)) {
    it(`drops the instance: ${name}`, () => {
      const pool = new IngeniumContextPool(4)
      const ctx = pool.acquire()
      contaminate(ctx as Loose)
      expect(() => pool.release(ctx)).not.toThrow()
      expect(pool.size).toBe(0)
      expect(pool.acquire()).not.toBe(ctx)
    })
  }

  it('does not run a lazy decorator factory while releasing', async () => {
    const app = new IngeniumApp()
    let calls = 0
    app.decorate('db', () => { calls++ })
    app.get('/', () => 'ok')
    await app.inject({ url: '/' })
    expect(calls).toBe(0)
  })

  it('still reuses clean contexts, with and without a request timeout', async () => {
    for (const options of [{ poolSize: 1 }, { poolSize: 1, requestTimeoutMs: 1000 }]) {
      const app = new IngeniumApp(options)
      const seen = new Set<unknown>()
      app.get('/', (ctx) => { seen.add(ctx); return 'ok' })
      app.post('/', async (ctx) => { seen.add(ctx); return ctx.body.json() })
      app.post('/stream', async (ctx) => {
        seen.add(ctx)
        for await (const _ of ctx.body.stream()) void _
        ctx.cookies.set('a', 'b')
        return ctx.query.get('q')
      })
      for (let i = 0; i < 5; i++) {
        await app.inject({ url: '/' })
        await app.inject({ method: 'POST', url: '/', body: { a: 1 } })
        await app.inject({ method: 'POST', url: '/stream?q=1', body: 'x' })
      }
      expect(seen.size).toBe(1)
    }
  })

  it('a double release does not hand one context to two requests', () => {
    const pool = new IngeniumContextPool(4)
    const ctx = pool.acquire()
    pool.release(ctx)
    pool.release(ctx)
    expect(pool.size).toBe(1)
    expect(pool.acquire()).not.toBe(pool.acquire())
  })
})

describe('release always moves the epoch', () => {
  it.each<[string, (ctx: IngeniumContext) => void]>([
    ['clean', () => {}],
    ['extra property', (ctx) => { (ctx as unknown as Record<string, unknown>).user = 1 }],
    ['replaced body', (ctx) => { (ctx as unknown as Record<string, unknown>).body = {} }],
    ['throwing field', (ctx) => {
      Object.defineProperty(ctx, 'headers', { get: () => ({}), set: () => { throw new Error('no') } })
    }],
  ])('%s', (_name, tamper) => {
    const pool = new IngeniumContextPool(1)
    const ctx = pool.acquire()
    const before = ctx._epoch
    tamper(ctx)
    pool.release(ctx)
    expect(ctx._epoch).not.toBe(before)
  })
})
