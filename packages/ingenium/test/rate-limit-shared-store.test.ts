import { afterEach, describe, expect, it, vi } from 'vitest'
import { ingenium, type HttpMethod } from '../src/index.ts'
import { rateLimit } from '../src/rate-limit/middleware.ts'
import { MemoryStore } from '../src/rate-limit/store.ts'

afterEach(() => {
  vi.restoreAllMocks()
})

/**
 * Two limiters on one store counted into the same key: the login limit was
 * replaced by the global one, and page views locked users out of login.
 */
describe('limiters that share a store', () => {
  function app(store: MemoryStore) {
    const a = ingenium()
    const login = rateLimit({ max: 2, windowMs: 60_000, store })
    a.use(rateLimit({ max: 100, windowMs: 1_000, store }))
    a.use('/login', login)
    a.post('/login', () => 'ok')
    a.get('/page', () => 'ok')
    return { a, login }
  }
  const statuses = async (a: ReturnType<typeof ingenium>, method: HttpMethod, url: string, n: number) => {
    const out: number[] = []
    for (let i = 0; i < n; i++) out.push((await a.inject({ method, url })).status)
    return out
  }

  it('keep separate counters when their settings differ', async () => {
    const { a } = app(new MemoryStore())
    expect(await statuses(a, 'GET', '/page', 5)).toEqual([200, 200, 200, 200, 200])
    // Page views did not use up the login budget, and the login limit holds.
    expect(await statuses(a, 'POST', '/login', 3)).toEqual([200, 200, 429])
  })

  it('reset() clears only this limiter, under the key its generator returns', async () => {
    const store = new MemoryStore()
    const a = ingenium()
    const login = rateLimit({ max: 1, windowMs: 60_000, store, keyGenerator: () => 'alice' })
    a.use(login)
    a.post('/login', () => 'ok')
    expect(await statuses(a, 'POST', '/login', 2)).toEqual([200, 429])
    await login.reset('alice')
    expect(await statuses(a, 'POST', '/login', 1)).toEqual([200])
  })

  it('reset(ctx) finds the key of an IPv6 client, which is its network and not its address', async () => {
    const store = new MemoryStore()
    const login = rateLimit({ max: 1, windowMs: 60_000, store })
    const a = ingenium()
    a.use('/login', login)
    a.post('/login', () => 'ok')
    a.post('/unlock', async (ctx) => {
      await login.reset(ctx)
      return 'ok'
    })
    const from = { remoteAddress: '2001:db8:1:2:aaaa::1' }
    const post = async (url: string): Promise<number> => (await a.inject({ method: 'POST', url, ...from })).status
    expect([await post('/login'), await post('/login')]).toEqual([200, 429])
    // The address itself is not the key, so this clears nothing.
    await login.reset(from.remoteAddress)
    expect(await post('/login')).toBe(429)
    expect(await post('/unlock')).toBe(200)
    expect(await post('/login')).toBe(200)
  })

  it('warns when two limiters would still share counters', () => {
    const warn = vi.spyOn(process, 'emitWarning').mockImplementation(() => {})
    const store = new MemoryStore()
    rateLimit({ max: 5, windowMs: 1_000, store })
    rateLimit({ max: 5, windowMs: 1_000, store, name: 'signup' })
    expect(warn).not.toHaveBeenCalled()
    rateLimit({ max: 5, windowMs: 1_000, store })
    expect(warn.mock.calls.map((c) => (c[1] as { type: string }).type)).toEqual(['IngeniumRateLimitWarning'])
  })

  it('leaves the keys of the built-in store alone', async () => {
    const seen: string[] = []
    const a = ingenium()
    a.use(rateLimit({ keyGenerator: (ctx) => { seen.push(ctx.path); return 'k' } }))
    a.get('/', () => 'ok')
    expect((await a.inject({ url: '/' })).headers['x-ratelimit-remaining']).toBe('99')
  })

  it.each(['', 7])('rejects the name %j', (name) => {
    expect(() => rateLimit({ store: new MemoryStore(), name: name as string })).toThrow(/name/)
  })
})
