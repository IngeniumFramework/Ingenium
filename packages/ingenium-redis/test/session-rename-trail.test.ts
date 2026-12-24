import { describe, expect, it } from 'vitest'
import { ingenium, sessionMiddleware, type Session } from 'ingenium'
import type { RedisClientLike } from '../src/client.ts'
import { RedisSessionStore } from '../src/session.ts'
import { FakeRedisClient } from './fake-client.ts'

/**
 * A logout sent while a parallel request of the same session regenerates it
 * carries the OLD id. `rename()` leaves a trail from the old id to the new one
 * and `destroy()` follows it, on a single Redis and on a Cluster.
 */

const KEY = 'ingenium:sess:'
const TRAIL = `${KEY}renamed:`

// ───── A client that refuses what Redis Cluster refuses ─────────────────────

/** CRC16/XMODEM, the checksum Redis Cluster maps keys to slots with. */
function crc16(text: string): number {
  let crc = 0
  for (const byte of Buffer.from(text)) {
    crc ^= byte << 8
    for (let bit = 0; bit < 8; bit++) crc = crc & 0x8000 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff
  }
  return crc
}

function slotOf(key: string): number {
  const open = key.indexOf('{')
  const close = open === -1 ? -1 : key.indexOf('}', open + 1)
  return crc16(close > open + 1 ? key.slice(open + 1, close) : key) % 16384
}

class ClusterLikeClient extends FakeRedisClient {
  refused = 0
  private check(keys: readonly string[]): void {
    if (new Set(keys.map(slotOf)).size > 1) {
      this.refused++
      throw new Error("CROSSSLOT Keys in request don't hash to the same slot")
    }
  }
  override async eval(script: string, options: { keys: readonly string[]; arguments: readonly string[] }): Promise<unknown> {
    this.check(options.keys)
    return super.eval(script, options)
  }
  override async del(key: string | readonly string[]): Promise<number> {
    this.check(typeof key === 'string' ? [key] : key)
    return super.del(key)
  }
}

it('the checksum behind the Cluster stand-in is the real one', () => {
  // Reference values from the Redis Cluster specification and `CLUSTER KEYSLOT`.
  expect(crc16('123456789')).toBe(0x31c3)
  expect(slotOf('foo')).toBe(12182)
  expect(slotOf('{user1000}.following')).toBe(slotOf('{user1000}.followers'))
})

const KINDS = [
  ['a single Redis', () => new FakeRedisClient()],
  ['a Redis Cluster', () => new ClusterLikeClient()],
] as const

const keysOf = (client: FakeRedisClient): string[] =>
  [...(client as unknown as { data: Map<string, unknown> }).data.keys()].sort()

// ───── The store on its own ─────────────────────────────────────────────────

describe.each(KINDS)('RedisSessionStore on %s: rename() leaves a trail for destroy()', (_kind, makeClient) => {
  it('destroy(old) removes the session wherever it was renamed to', async () => {
    const client = makeClient()
    const store = new RedisSessionStore({ client })
    await store.set('a', { user: 1 }, 60)
    expect(await store.rename('a', 'b', { user: 1 }, 60)).toBe(true)
    expect(await store.rename('b', 'c', { user: 1 }, 60)).toBe(true)
    expect(await store.get('a')).toBeNull()
    expect(await store.get('b')).toBeNull()
    expect(await store.get('c')).toEqual({ user: 1 })
    await store.destroy('a')
    expect(await store.get('c')).toBeNull()
    expect(keysOf(client)).toEqual([])
  })

  it('writes the trail next to the sessions, for one minute', async () => {
    const client = makeClient()
    let t = 0
    client.now = () => t
    const store = new RedisSessionStore({ client })
    await store.set('a', { user: 1 }, 3600)
    await store.rename('a', 'b', { user: 1 }, 3600)
    expect(keysOf(client)).toEqual([`${KEY}b`, `${TRAIL}a`])
    expect(client.call('GET', `${TRAIL}a`)).toBe('b')
    expect(client.call('PTTL', `${TRAIL}a`)).toBe(60_000)
    t = 60_000
    await store.destroy('a')
    expect(await store.get('b')).toEqual({ user: 1 })
  })

  it('the old id opens nothing and keeps nothing alive: only destroy() follows the trail', async () => {
    const store = new RedisSessionStore({ client: makeClient() })
    await store.set('a', { user: 1 }, 60)
    await store.rename('a', 'b', { user: 1 }, 60)
    expect(await store.get('a')).toBeNull()
    expect(await store.replace('a', { user: 'mallory' }, 60)).toBe(false)
    expect(await store.touch('a', 60)).toBe(false)
    expect(await store.get('a')).toBeNull()
    expect(await store.get('b')).toEqual({ user: 1 })
  })

  it('does not touch sessions that were never renamed from that id', async () => {
    const client = makeClient()
    const store = new RedisSessionStore({ client })
    await store.set('a', { user: 1 }, 60)
    await store.set('other', { user: 2 }, 60)
    await store.rename('a', 'b', { user: 1 }, 60)
    await store.destroy('unrelated')
    await store.destroy('other')
    await store.destroy('b')
    expect(await store.get('other')).toBeNull()
    expect(keysOf(client)).toEqual([`${TRAIL}a`])
  })

  it('a failed rename moves nothing and logs nobody out later', async () => {
    const client = makeClient()
    const store = new RedisSessionStore({ client })
    expect(await store.rename('gone', 'b', {}, 60)).toBe(false)
    expect(await store.get('b')).toBeNull()
    await store.set('c', { user: 2 }, 60)
    await store.destroy('gone')
    expect(await store.get('c')).toEqual({ user: 2 })
  })

  it('destroying an unknown id changes nothing and stays cheap', async () => {
    const client = makeClient()
    const store = new RedisSessionStore({ client })
    await store.set('keep', { user: 1 }, 60)
    await store.destroy('warm-up') // a Cluster store learns its mode on the first call
    let commands = 0
    for (const name of ['eval', 'del', 'get', 'set', 'expire'] as const) {
      const real = client[name].bind(client) as (...args: unknown[]) => Promise<unknown>
      ;(client as unknown as Record<string, unknown>)[name] = (...args: unknown[]) => {
        commands++
        return real(...args)
      }
    }
    await store.destroy('never-existed')
    expect(commands).toBeLessThanOrEqual(client instanceof ClusterLikeClient ? 2 : 1)
    expect(keysOf(client)).toEqual([`${KEY}keep`])
  })

  it('follows a trail for a bounded number of hops, also one bent into a loop', async () => {
    const client = makeClient()
    const store = new RedisSessionStore({ client })
    await store.set('s0', {}, 60)
    for (let i = 0; i < 20; i++) await store.rename(`s${i}`, `s${i + 1}`, {}, 60)
    await store.destroy('s0')
    // Sixteen renames were followed; the session four renames further is out of reach.
    expect(await store.get('s20')).toEqual({})
    expect(client.call('GET', `${TRAIL}s16`)).toBeNull()
    expect(client.call('GET', `${TRAIL}s17`)).toBe('s18')

    client.call('SET', `${TRAIL}x`, 'y')
    client.call('SET', `${TRAIL}y`, 'x')
    await store.destroy('x')
  })

  it('a session without a lifetime left is ended, not moved', async () => {
    const client = makeClient()
    const store = new RedisSessionStore({ client })
    await store.set('a', { user: 1 }, 60)
    expect(await store.rename('a', 'b', { user: 1 }, 0)).toBe(false)
    expect(keysOf(client)).toEqual([])
  })

  it('data that cannot be stored leaves the session where it was', async () => {
    const client = makeClient()
    const store = new RedisSessionStore({ client })
    await store.set('a', { v: 1 }, 10)
    await expect(store.rename('a', 'b', { v: 1n }, 10)).rejects.toThrow(TypeError)
    expect(keysOf(client)).toEqual([`${KEY}a`])
  })
})

describe('RedisSessionStore on a single Redis', () => {
  it('moves the session and writes the trail in one script', async () => {
    const client = new FakeRedisClient()
    const calls: string[] = []
    const evaluate = client.eval.bind(client)
    client.eval = async (script, options) => {
      calls.push(`eval ${options.keys.join(' ')}`)
      return evaluate(script, options)
    }
    client.del = async () => { throw new Error('rename must not delete in a separate command') }
    const store = new RedisSessionStore({ client })
    await store.set('a', {}, 60)
    await store.rename('a', 'b', {}, 60)
    expect(calls).toEqual([`eval ${KEY}a ${KEY}b ${TRAIL}a`])
  })

  it('an error that is not a Cluster refusal is reported, not worked around', async () => {
    const client = new FakeRedisClient()
    const store = new RedisSessionStore({ client })
    await store.set('a', { user: 1 }, 60)
    client.eval = async () => { throw new Error('connection refused') }
    await expect(store.rename('a', 'b', { user: 1 }, 60)).rejects.toThrow('connection refused')
    await expect(store.destroy('a')).rejects.toThrow('connection refused')
    expect(keysOf(client)).toEqual([`${KEY}a`])
  })
})

describe('RedisSessionStore on a Redis Cluster', () => {
  it('is refused a multi-slot script once, then uses single-key commands', async () => {
    const client = new ClusterLikeClient()
    const store = new RedisSessionStore({ client })
    await store.set('a', {}, 60)
    await store.rename('a', 'b', {}, 60)
    await store.rename('b', 'c', {}, 60)
    await store.destroy('a')
    expect(client.refused).toBe(1)
    expect(keysOf(client)).toEqual([])
  })
})

// ───── Every interleaving of a rename and a logout ──────────────────────────

/** A connection whose commands run only when the schedule says it is its turn. */
function scheduled(redis: FakeRedisClient, turn: () => Promise<void>): RedisClientLike {
  const wrap = <A extends unknown[], R>(fn: (...args: A) => Promise<R>) =>
    async (...args: A): Promise<R> => {
      await turn()
      return fn(...args)
    }
  return {
    get: wrap(redis.get.bind(redis)),
    set: wrap(redis.set.bind(redis)),
    del: wrap(redis.del.bind(redis)),
    expire: wrap(redis.expire.bind(redis)),
    eval: wrap(redis.eval.bind(redis)),
  }
}

/**
 * Run `a` and `b` side by side, their Redis commands in the order `schedule`
 * gives ('a' or 'b' per command). Whoever has commands left at the end of the
 * schedule runs freely. Returns how many commands each side sent.
 */
async function interleave(
  redis: FakeRedisClient,
  schedule: string,
  a: (client: RedisClientLike) => Promise<unknown>,
  b: (client: RedisClientLike) => Promise<unknown>,
): Promise<{ a: number; b: number }> {
  const waiting: Record<string, (() => void) | undefined> = {}
  const sent = { a: 0, b: 0 }
  const done = { a: false, b: false }
  let position = 0
  const step = (): void => {
    for (;;) {
      const who = schedule[position] as 'a' | 'b' | undefined
      if (who === undefined) {
        // Out of schedule: let everybody through.
        for (const name of ['a', 'b']) { const go = waiting[name]; waiting[name] = undefined; go?.() }
        return
      }
      if (done[who]) { position++; continue }
      const go = waiting[who]
      if (go === undefined) return // its next command has not been issued yet
      waiting[who] = undefined
      position++
      go()
      return
    }
  }
  const side = (who: 'a' | 'b', work: (client: RedisClientLike) => Promise<unknown>): Promise<void> =>
    work(scheduled(redis, () => new Promise<void>((resolve) => {
      sent[who]++
      waiting[who] = resolve
      step()
    }))).then(() => { done[who] = true; step() })
  await Promise.all([side('a', a), side('b', b)])
  return sent
}

function schedules(length: number): string[] {
  const out: string[] = []
  for (let bits = 0; bits < 2 ** length; bits++) {
    out.push(bits.toString(2).padStart(length, '0').replace(/0/g, 'a').replace(/1/g, 'b'))
  }
  return out
}

/**
 * Twelve commands cover the longest pair below: a rename on a Cluster is one
 * refused script and four commands, a logout that follows two renames is one
 * refused script and three hops of two.
 */
const SCHEDULES = schedules(12)

describe.each(KINDS)('on %s, a logout racing a rename', (_kind, makeClient) => {
  it('ends the session in every order of their commands', async () => {
    for (const schedule of SCHEDULES) {
      const redis = makeClient()
      const setup = new RedisSessionStore({ client: redis })
      await setup.set('old', { user: 'alice' }, 60)
      let renamed: boolean | undefined
      const sent = await interleave(
        redis,
        schedule,
        async (client) => { renamed = await new RedisSessionStore({ client }).rename('old', 'new', { user: 'alice' }, 60) },
        (client) => new RedisSessionStore({ client }).destroy('old'),
      )
      // The schedule must be long enough to order every command that was sent.
      expect(sent.a + sent.b).toBeLessThanOrEqual(schedule.length)
      const left = [await setup.get('old'), await setup.get('new')]
      expect(left, `schedule ${schedule}, rename answered ${String(renamed)}`).toEqual([null, null])
    }
  })

  it('ends the session when the logout races the second of two renames', async () => {
    for (const schedule of SCHEDULES) {
      const redis = makeClient()
      const setup = new RedisSessionStore({ client: redis })
      await setup.set('old', { user: 'alice' }, 60)
      await setup.rename('old', 'mid', { user: 'alice' }, 60)
      await interleave(
        redis,
        schedule,
        (client) => new RedisSessionStore({ client }).rename('mid', 'new', { user: 'alice' }, 60),
        (client) => new RedisSessionStore({ client }).destroy('old'),
      )
      const left = [await setup.get('old'), await setup.get('mid'), await setup.get('new')]
      expect(left, `schedule ${schedule}`).toEqual([null, null, null])
    }
  })

  it('of two renames of one id exactly one wins, and a logout still finds the winner', async () => {
    for (const schedule of SCHEDULES) {
      const redis = makeClient()
      const setup = new RedisSessionStore({ client: redis })
      await setup.set('old', { user: 'alice' }, 60)
      const won: boolean[] = []
      await interleave(
        redis,
        schedule,
        async (client) => { won[0] = await new RedisSessionStore({ client }).rename('old', 'n1', { user: 'alice' }, 60) },
        async (client) => { won[1] = await new RedisSessionStore({ client }).rename('old', 'n2', { user: 'alice' }, 60) },
      )
      expect(won.filter(Boolean), `schedule ${schedule}`).toHaveLength(1)
      expect([await setup.get('n1'), await setup.get('n2')].filter((s) => s !== null)).toHaveLength(1)
      await setup.destroy('old')
      expect([await setup.get('n1'), await setup.get('n2')], `schedule ${schedule}`).toEqual([null, null])
    }
  })
})

// ───── Behind the session middleware ────────────────────────────────────────

const session = (ctx: unknown): Session => (ctx as { session: Session }).session
type Headers = Record<string, string | string[] | undefined>
const cookieOf = (h: Headers): string | undefined => [h['set-cookie']].flat()[0]?.split(';')[0]

function app(client: FakeRedisClient) {
  const gates = new Map<string, () => void>()
  const entered = new Map<string, () => void>()
  const waitFor = (name: string): Promise<void> => new Promise((r) => entered.set(name, r))
  const hold = (name: string): Promise<void> => {
    entered.get(name)?.()
    return new Promise((r) => gates.set(name, r))
  }
  const a = ingenium()
  a.use(sessionMiddleware({ secret: 'x'.repeat(32), store: new RedisSessionStore({ client }), cookie: { secure: false } }))
  a.post('/login', async (ctx) => { await session(ctx).regenerate(); session(ctx).set('user', 'alice'); return 'ok' })
  a.post('/rotate', async (ctx) => { await session(ctx).regenerate(); await hold('rotate'); return 'ok' })
  a.post('/rotate-twice', async (ctx) => {
    await session(ctx).regenerate()
    session(ctx).set('step', 1)
    await session(ctx).regenerate()
    await hold('rotate')
    return 'ok'
  })
  a.post('/logout', async (ctx) => { await session(ctx).destroy(); return 'ok' })
  a.post('/slow-logout', async (ctx) => { await hold('logout'); await session(ctx).destroy(); return 'ok' })
  a.get('/me', (ctx) => ({ user: session(ctx).get('user') ?? null }))
  const send = (method: 'GET' | 'POST', url: string, cookie?: string) =>
    a.inject({ method, url, headers: cookie ? { cookie } : {} })
  const me = async (cookie: string | undefined) => (await send('GET', '/me', cookie)).json<{ user: string | null }>().user
  const sessions = (): string[] => keysOf(client).filter((k) => !k.startsWith(TRAIL))
  return { send, me, waitFor, release: (name: string) => gates.get(name)!(), sessions }
}

describe.each(KINDS)('security on %s: logout while a parallel request regenerates the session', (_kind, makeClient) => {
  it.each(['/rotate', '/rotate-twice'])('%s regenerated before the logout arrived', async (url) => {
    const t = app(makeClient())
    const login = cookieOf((await t.send('POST', '/login')).headers)!
    const inside = t.waitFor('rotate')
    const rotating = t.send('POST', url, login)
    await inside
    // The browser has not seen the new cookie yet, so the logout carries the old one.
    expect((await t.send('POST', '/logout', login)).status).toBe(200)
    t.release('rotate')
    const rotated = cookieOf((await rotating).headers)
    expect(await t.me(rotated)).toBeNull()
    expect(await t.me(login)).toBeNull()
    expect(t.sessions()).toEqual([])
  })

  it('regenerated between the moment the logout loaded the session and its destroy()', async () => {
    const t = app(makeClient())
    const login = cookieOf((await t.send('POST', '/login')).headers)!
    const loaded = t.waitFor('logout')
    const logout = t.send('POST', '/slow-logout', login)
    await loaded
    const inside = t.waitFor('rotate')
    const rotating = t.send('POST', '/rotate', login)
    await inside
    t.release('logout')
    expect((await logout).status).toBe(200)
    t.release('rotate')
    const rotated = cookieOf((await rotating).headers)
    expect(await t.me(rotated)).toBeNull()
    expect(t.sessions()).toEqual([])
  })

  it('a request that finished regenerating is logged out by the old cookie as well', async () => {
    const t = app(makeClient())
    const login = cookieOf((await t.send('POST', '/login')).headers)!
    const inside = t.waitFor('rotate')
    const rotating = t.send('POST', '/rotate', login)
    await inside
    t.release('rotate')
    const rotated = cookieOf((await rotating).headers)!
    expect(await t.me(rotated)).toBe('alice')
    // Sent before the browser stored the rotated cookie.
    await t.send('POST', '/logout', login)
    expect(await t.me(rotated)).toBeNull()
  })

  it('the old cookie reads nothing while the new one works', async () => {
    const t = app(makeClient())
    const login = cookieOf((await t.send('POST', '/login')).headers)!
    const inside = t.waitFor('rotate')
    const rotating = t.send('POST', '/rotate', login)
    await inside
    expect(await t.me(login)).toBeNull()
    t.release('rotate')
    const rotated = cookieOf((await rotating).headers)!
    expect(await t.me(rotated)).toBe('alice')
  })
})
