import { describe, it, expect } from 'vitest'
import { RedisSessionStore } from '../src/session.ts'
import { RedisIdempotencyStore } from '../src/idempotency.ts'
import { RedisRateLimitStore } from '../src/rate-limit.ts'
import { FakeRedisClient } from './fake-client.ts'

/** Expiry values Redis would reject, and stored values nobody should trust. */

const response = { statusCode: 200, headers: {}, body: 'x' }

describe('fractional and expired TTLs', () => {
  it('rounds up instead of failing the request', async () => {
    const client = new FakeRedisClient()
    const sessions = new RedisSessionStore({ client })
    await sessions.set('s', { v: 1 }, 1.5)
    await sessions.touch('s', 2.5)
    expect(await sessions.get('s')).toEqual({ v: 1 })
    const idem = new RedisIdempotencyStore({ client })
    await idem.set('k', response, 1000 / 3)
    expect(await idem.get('k')).not.toBeNull()
    expect((await new RedisRateLimitStore({ client }).hit('r', 1000 / 3)).count).toBe(1)
  })

  it('a TTL of zero or less removes the entry', async () => {
    const client = new FakeRedisClient()
    const sessions = new RedisSessionStore({ client })
    await sessions.set('s', { v: 1 }, 60)
    await sessions.set('s', { v: 2 }, 0)
    expect(await sessions.get('s')).toBeNull()
    await sessions.set('s', { v: 1 }, 60)
    await sessions.touch('s', -1)
    expect(await sessions.get('s')).toBeNull()
    const idem = new RedisIdempotencyStore({ client })
    await idem.set('k', response, 60_000)
    await idem.set('k', response, 0)
    expect(await idem.get('k')).toBeNull()
  })

  it.each([NaN, Infinity])('rejects %s', async (ttl) => {
    const client = new FakeRedisClient()
    await expect(new RedisSessionStore({ client }).set('s', {}, ttl)).rejects.toThrow(RangeError)
    await expect(new RedisIdempotencyStore({ client }).set('k', response, ttl)).rejects.toThrow(RangeError)
    await expect(new RedisRateLimitStore({ client }).hit('r', ttl)).rejects.toThrow(RangeError)
  })
})

describe('rate-limit counter without an expiry', () => {
  it('gets a new window instead of blocking the client forever', async () => {
    const client = new FakeRedisClient()
    let t = 0
    client.now = () => t
    const store = new RedisRateLimitStore({ client })
    await store.hit('u', 1_000)
    client.call('PERSIST', 'ingenium:rl:u')
    expect((await store.hit('u', 1_000)).count).toBe(2)
    t += 1_000
    expect((await store.hit('u', 1_000)).count).toBe(1)
  })
})

describe('stored values', () => {
  it.each(['{"a":1,"__proto__":{"admin":true}}', '{"a":1,"\\u005f_proto__":{"admin":true}}'])(
    'session data loses its __proto__ key: %s',
    async (raw) => {
      const client = new FakeRedisClient()
      await client.set('ingenium:sess:s', raw)
      const data = (await new RedisSessionStore({ client }).get('s'))!
      expect(Object.getOwnPropertyNames(data)).toEqual(['a'])
      expect((Object.assign({}, data) as { admin?: boolean }).admin).toBeUndefined()
    },
  )

  it.each(['{}', '[]', '"x"', 'null', '{"s":200,"h":{}}', '{"s":200,"h":null,"b":null}', '{"s":200,"h":{},"b":{"t":"b"}}'])(
    'a cached response that is not an envelope is a miss: %s',
    async (raw) => {
      const client = new FakeRedisClient()
      await client.set('ingenium:idem:k', raw)
      expect(await new RedisIdempotencyStore({ client }).get('k')).toBeNull()
    },
  )
})
