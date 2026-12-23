import { describe, it, expect, vi, afterEach } from 'vitest'
import { ingenium, IdempotencyMemoryStore, RateLimitMemoryStore, SessionMemoryStore } from '../src/index.ts'
import type { RateLimitOptions, RateLimitStore } from '../src/rate-limit/types.ts'

function setup(opts: RateLimitOptions) {
  const app = ingenium()
  app.use(ingenium.rateLimit(opts))
  app.get('/', () => 'ok')
  return async (remoteAddress = '198.51.100.1', headers: Record<string, string> = {}) =>
    (await app.inject({ url: '/', remoteAddress, headers })).status
}
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks() })

describe('security: rateLimit configuration', () => {
  it.each([NaN, Infinity, 0, -1, '60000', undefined])('windowMs %j', (windowMs) => {
    const make = () => ingenium.rateLimit({ windowMs: windowMs as number })
    if (windowMs === undefined) expect(make).not.toThrow()
    else expect(make).toThrow(/windowMs/)
  })
  it.each([NaN, Infinity, 0, -1, 1.5, '100'])('max %j throws', (max) => {
    expect(() => ingenium.rateLimit({ max: max as number })).toThrow(/max/)
  })
  it.each([NaN, 0, 129, 6.4])('ipv6Subnet %j throws', (ipv6Subnet) => {
    expect(() => ingenium.rateLimit({ ipv6Subnet })).toThrow(/ipv6Subnet/)
  })
})

describe('security: rateLimit keys', () => {
  it('rotating addresses inside one IPv6 /64 does not evade the limit', async () => {
    const send = setup({ max: 1 })
    expect(await send('2001:db8:1:2::1')).toBe(200)
    expect(await send('2001:db8:1:2:ffff::9')).toBe(429)
    expect(await send('2001:db8:1:3::1')).toBe(200)
  })

  it('ipv6Subnet widens or narrows the group', async () => {
    const wide = setup({ max: 1, ipv6Subnet: 48 })
    await wide('2001:db8:1:2::1')
    expect(await wide('2001:db8:1:3::1')).toBe(429)
    const exact = setup({ max: 1, ipv6Subnet: 128 })
    await exact('2001:db8::1')
    expect(await exact('2001:db8::2')).toBe(200)
  })

  it('an IPv4 client shares one bucket with its mapped form', async () => {
    const send = setup({ max: 1 })
    expect(await send('198.51.100.7')).toBe(200)
    expect(await send('::ffff:198.51.100.7')).toBe(429)
    expect(await send('198.51.100.8')).toBe(200)
  })

  it('async callbacks are awaited instead of failing open', async () => {
    const keyed = setup({ max: 1, keyGenerator: async () => 'same' })
    expect([await keyed(), await keyed()]).toEqual([200, 429])
    const skipped = setup({ max: 1, skip: async () => false })
    expect([await skipped(), await skipped()]).toEqual([200, 429])
  })

  it('oversized keys are hashed, and still distinct', async () => {
    const keys: string[] = []
    const inner = new RateLimitMemoryStore()
    const store: RateLimitStore = {
      hit: (key, w) => { keys.push(key); return inner.hit(key, w) },
      reset: (key) => inner.reset(key),
    }
    const send = setup({ max: 1, store, keyGenerator: (ctx) => ctx.headers['x-api-key'] as string })
    const big = 'k'.repeat(8_000)
    expect(await send(undefined, { 'x-api-key': big })).toBe(200)
    expect(await send(undefined, { 'x-api-key': big })).toBe(429)
    expect(await send(undefined, { 'x-api-key': `${big}2` })).toBe(200)
    expect(Math.max(...keys.map((k) => k.length))).toBeLessThan(100)
    inner.destroy()
  })
})

describe('in-memory store sweeping', () => {
  const MONTH = 30 * 24 * 60 * 60 * 1000

  it('a TTL beyond the timer range does not become a 1 ms loop', async () => {
    const setIntervalSpy = vi.spyOn(globalThis, 'setInterval')
    const limiter = new RateLimitMemoryStore()
    await limiter.hit('a', MONTH)
    const idem = new IdempotencyMemoryStore()
    await idem.set('a', { statusCode: 200, headers: {}, body: null }, MONTH)
    const sessions = new SessionMemoryStore(MONTH)
    const delays = setIntervalSpy.mock.calls.map((c) => c[1]!)
    expect(delays).toHaveLength(3)
    for (const d of delays) expect(d).toBeLessThanOrEqual(2 ** 31 - 1)
    limiter.destroy(); idem.destroy(); sessions.stop()
  })

  it('two windows on one store do not starve the sweep', async () => {
    vi.useFakeTimers()
    const store = new RateLimitMemoryStore()
    await store.hit('stale', 1_000)
    for (let i = 0; i < 20; i++) {
      vi.advanceTimersByTime(500)
      await store.hit('a', 2_000)
      await store.hit('b', 60_000)
    }
    expect(store.size).toBe(2)
    store.destroy()
  })
})
