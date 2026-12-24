import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ingenium, type HttpMethod } from 'ingenium'
import { RedisRateLimitStore } from '../src/rate-limit.ts'
import { FakeRedisClient } from './fake-client.ts'

/**
 * Several limiters on one Redis, each with its own store and the default
 * prefix. The core limiter puts its name in front of every key, so the store
 * has nothing to tell apart and nothing to warn about.
 */

const CLIENT_KEY = '203.0.113.9'
const keyGenerator = (): string => CLIENT_KEY

let warnings: string[]
beforeEach(() => {
  warnings = []
  vi.spyOn(process, 'emitWarning').mockImplementation(((_message: string, options: { type: string }) => {
    warnings.push(options?.type)
  }) as typeof process.emitWarning)
})
afterEach(() => {
  vi.restoreAllMocks()
})

function setup() {
  const client = new FakeRedisClient()
  const app = ingenium()
  const global = ingenium.rateLimit({
    windowMs: 2_000, max: 1_000, keyGenerator, store: new RedisRateLimitStore({ client }),
  })
  const login = ingenium.rateLimit({
    windowMs: 900_000, max: 5, keyGenerator, store: new RedisRateLimitStore({ client }),
  })
  app.use(global)
  app.use('/login', login)
  app.post('/login', () => ({ ok: false }))
  app.get('/page', () => 'hi')
  const statuses = async (method: HttpMethod, url: string, n: number): Promise<number[]> => {
    const out: number[] = []
    for (let i = 0; i < n; i++) out.push((await app.inject({ method, url })).status)
    return out
  }
  const count = (name: string): string | null =>
    client.call('GET', `ingenium:rl:${name}:${CLIENT_KEY}`) as string | null
  return { client, global, login, statuses, count }
}

describe('two limiters with different settings on one Redis client', () => {
  it('keep separate counters', async () => {
    const { statuses, count } = setup()
    await statuses('GET', '/page', 6)
    expect(await statuses('POST', '/login', 1)).toEqual([200])
    expect(count('w2000m1000')).toBe('7')
    expect(count('w900000m5')).toBe('1')
  })

  it('the strict limit holds while the window of the loose one comes and goes', async () => {
    const { client, statuses } = setup()
    let allowed = 0
    for (let round = 0; round < 3; round++) {
      allowed += (await statuses('POST', '/login', 8)).filter((s) => s === 200).length
      client.now = () => Date.now() + (round + 1) * 2_100
    }
    expect(allowed).toBe(5)
  })

  it('ordinary traffic does not use up the login allowance', async () => {
    const { statuses } = setup()
    await statuses('GET', '/page', 6)
    expect(await statuses('POST', '/login', 6)).toEqual([200, 200, 200, 200, 200, 429])
  })

  it('reset() of one limiter clears only its own counter', async () => {
    const { login, global, statuses, count } = setup()
    expect(await statuses('POST', '/login', 6)).toContain(429)
    await login.reset(CLIENT_KEY)
    expect(count('w900000m5')).toBeNull()
    expect(count('w2000m1000')).toBe('6')
    expect(await statuses('POST', '/login', 1)).toEqual([200])

    await global.reset(CLIENT_KEY)
    expect(count('w2000m1000')).toBeNull()
    expect(count('w900000m5')).toBe('1')
  })

  it('is a setup the store has no warning for', () => {
    setup()
    const client = new FakeRedisClient()
    for (let i = 0; i < 3; i++) new RedisRateLimitStore({ client })
    expect(warnings).toEqual([])
  })

  it('one store hit with several windows is not the store’s business either', async () => {
    const store = new RedisRateLimitStore({ client: new FakeRedisClient() })
    await store.hit('a', 2_000)
    await store.hit('a', 900_000)
    expect(warnings).toEqual([])
  })
})

describe('limiters with the same windowMs and max', () => {
  it('share counters on one Redis unless each has a name', async () => {
    const client = new FakeRedisClient()
    const make = (name?: string) => ingenium.rateLimit({
      windowMs: 60_000, max: 5, keyGenerator, store: new RedisRateLimitStore({ client }),
      ...(name !== undefined && { name }),
    })
    const hit = async (limiter: ReturnType<typeof make>): Promise<string> => {
      const app = ingenium()
      app.use(limiter)
      app.get('/', () => 'ok')
      return String((await app.inject({ url: '/' })).headers['x-ratelimit-remaining'])
    }
    // Same settings, no names: one counter, and nothing in one process can see it
    // when the stores are separate objects. This is what `name` is for.
    expect(await hit(make())).toBe('4')
    expect(await hit(make())).toBe('3')
    expect(await hit(make('signup'))).toBe('4')
    expect(await hit(make('reset-password'))).toBe('4')
  })
})

describe('prefix', () => {
  it('still moves every key of the store', async () => {
    const client = new FakeRedisClient()
    const app = ingenium()
    app.use(ingenium.rateLimit({
      windowMs: 1_000, max: 3, keyGenerator, store: new RedisRateLimitStore({ client, prefix: 'tenant-a:rl:' }),
    }))
    app.get('/', () => 'ok')
    await app.inject({ url: '/' })
    expect(client.call('GET', `tenant-a:rl:w1000m3:${CLIENT_KEY}`)).toBe('1')
  })
})
