import { describe, it, expect } from 'vitest'
import { ingenium, sessionMiddleware, type Session } from 'ingenium'
import { RedisSessionStore } from '../src/session.ts'
import { FakeRedisClient } from './fake-client.ts'

/** A logged-out session must stay gone, whatever other requests are doing. */

const KEY = 'ingenium:sess:'

/** Runs `beforeWrite` immediately ahead of the next write command. */
class RacingClient extends FakeRedisClient {
  beforeWrite: (() => void) | null = null
  private race(): void {
    const hook = this.beforeWrite
    this.beforeWrite = null
    hook?.()
  }
  override async set(...args: Parameters<FakeRedisClient['set']>): Promise<string | null> {
    this.race()
    return super.set(...args)
  }
  override async eval(...args: Parameters<FakeRedisClient['eval']>): Promise<unknown> {
    this.race()
    return super.eval(...args)
  }
}

describe('RedisSessionStore.replace()', () => {
  it('overwrites an existing session and renews its TTL', async () => {
    const client = new FakeRedisClient()
    let t = 0
    client.now = () => t
    const store = new RedisSessionStore({ client })
    await store.set('s', { v: 1 }, 10)
    t = 9_000
    expect(await store.replace('s', { v: 2 }, 10)).toBe(true)
    t = 18_000
    expect(await store.get('s')).toEqual({ v: 2 })
    t = 19_000
    expect(await store.get('s')).toBeNull()
  })

  it('does not create a session that is gone', async () => {
    const store = new RedisSessionStore({ client: new FakeRedisClient() })
    expect(await store.replace('s', { v: 1 }, 10)).toBe(false)
    expect(await store.get('s')).toBeNull()
  })

  it('reports an expired TTL as not written', async () => {
    const store = new RedisSessionStore({ client: new FakeRedisClient() })
    await store.set('s', { v: 1 }, 10)
    expect(await store.replace('s', { v: 2 }, 0)).toBe(false)
    expect(await store.get('s')).toBeNull()
  })
})

describe('RedisSessionStore.touch()', () => {
  it.each([['v4 (boolean)', Boolean], ['v5 (number)', Number]])(
    'reports whether the session exists with node-redis %s',
    async (_label, reply) => {
      const client = new FakeRedisClient()
      const expire = client.expire.bind(client)
      client.expire = async (key, seconds) => reply(await expire(key, seconds))
      const store = new RedisSessionStore({ client })
      expect(await store.touch('s', 10)).toBe(false)
      await store.set('s', {}, 10)
      expect(await store.touch('s', 10)).toBe(true)
    },
  )
})

describe('logout racing with a save of the same session', () => {
  it('stays logged out when the logout lands right before the save', async () => {
    const client = new RacingClient()
    const app = ingenium()
    app.use(sessionMiddleware({ secret: 'x'.repeat(32), store: new RedisSessionStore({ client }) }))
    app.get('/write', (ctx) => {
      const session = (ctx as unknown as { session: Session }).session
      session.set('user', 'ada')
      return { id: session.id }
    })

    const login = await app.inject({ url: '/write' })
    const { id } = login.json<{ id: string }>()
    const cookie = String(login.headers['set-cookie']).split(';')[0]!
    expect(await client.get(KEY + id)).not.toBeNull()

    client.beforeWrite = () => { client.call('DEL', KEY + id) }
    const late = await app.inject({ url: '/write', headers: { cookie } })
    expect(late.json<{ id: string }>().id).toBe(id)
    expect(client.beforeWrite).toBeNull()
    expect(await client.get(KEY + id)).toBeNull()
    expect(late.headers['set-cookie']).toBeUndefined()
  })
})

describe('RedisSessionStore.rename()', () => {
  it('moves a session with a fresh TTL, and only one that exists', async () => {
    const client = new FakeRedisClient()
    let t = 0
    client.now = () => t
    const store = new RedisSessionStore({ client })
    expect(await store.rename('a', 'b', { v: 1 }, 10)).toBe(false)
    expect(await store.get('b')).toBeNull()
    await store.set('a', { v: 1 }, 10)
    t = 9_000
    expect(await store.rename('a', 'b', { v: 2 }, 10)).toBe(true)
    expect(await store.get('a')).toBeNull()
    t = 18_000
    expect(await store.get('b')).toEqual({ v: 2 })
    t = 19_000
    expect(await store.get('b')).toBeNull()
  })

  it('data that cannot be stored leaves the session where it was', async () => {
    const store = new RedisSessionStore({ client: new FakeRedisClient() })
    await store.set('a', { v: 1 }, 10)
    await expect(store.rename('a', 'b', { v: 1n }, 10)).rejects.toThrow(TypeError)
    expect(await store.get('a')).toEqual({ v: 1 })
  })

  it('exactly one of a rename and a logout gets the session', async () => {
    const client = new FakeRedisClient()
    const store = new RedisSessionStore({ client })
    const app = ingenium()
    app.use(sessionMiddleware({ secret: 'x'.repeat(32), store }))
    const session = (ctx: unknown): Session => (ctx as { session: Session }).session
    app.post('/login', (ctx) => { session(ctx).set('user', 'ada'); return session(ctx).id })
    app.post('/rotate', async (ctx) => {
      // The logout lands immediately before the store is asked to move the id.
      client.call('DEL', KEY + session(ctx).id)
      await session(ctx).regenerate()
      return { id: session(ctx).id, user: session(ctx).get('user') ?? null }
    })
    const login = await app.inject({ method: 'POST', url: '/login' })
    const cookie = String(login.headers['set-cookie']).split(';')[0]!
    const late = await app.inject({ method: 'POST', url: '/rotate', headers: { cookie } })
    const { id, user } = late.json<{ id: string; user: string | null }>()
    expect(user).toBeNull()
    expect(late.headers['set-cookie']).toBeUndefined()
    expect(await store.get(id)).toBeNull()
  })
})
