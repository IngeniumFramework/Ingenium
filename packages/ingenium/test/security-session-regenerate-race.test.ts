import { describe, it, expect, vi } from 'vitest'
import { ingenium, sessionMiddleware, SessionMemoryStore } from '../src/index.ts'
import type { Session, SessionStore } from '../src/session/types.ts'
import type { IngeniumContext } from '../src/context/context.ts'

const session = (ctx: IngeniumContext): Session => (ctx as unknown as { session: Session }).session

/** A third-party store with only the required methods. */
class MinimalStore implements SessionStore {
  readonly rows = new Map<string, Record<string, unknown>>()
  async get(id: string) { return this.rows.get(id) ?? null }
  async set(id: string, data: Record<string, unknown>) { this.rows.set(id, data) }
  async destroy(id: string) { this.rows.delete(id) }
}
/** As above plus `replace`, which is what stores written for it have. */
class ReplaceStore extends MinimalStore {
  async replace(id: string, data: Record<string, unknown>) {
    if (!this.rows.has(id)) return false
    this.rows.set(id, data)
    return true
  }
}

type Headers = Record<string, string | string[] | undefined>
const cookieOf = (h: Headers): string | undefined => [h['set-cookie']].flat()[0]?.split(';')[0]

function setup(store: SessionStore, held: (s: Session) => Promise<void>) {
  let release = (): void => {}
  let entered = (): void => {}
  const gate = new Promise<void>((r) => { release = r })
  const inside = new Promise<void>((r) => { entered = r })
  const app = ingenium()
  app.use(sessionMiddleware({ secret: 's', store }))
  app.get('/visit', (ctx) => { session(ctx).set('theme', 'dark'); return 'ok' })
  app.post('/login', async (ctx) => { session(ctx).set('user', 'victim'); await session(ctx).regenerate(); return 'ok' })
  app.post('/logout', async (ctx) => { await session(ctx).destroy(); return 'ok' })
  app.post('/held', async (ctx) => { entered(); await gate; await held(session(ctx)); return { user: session(ctx).get('user') ?? null } })
  app.get('/me', (ctx) => ({ ...session(ctx).data }))
  const send = (method: 'GET' | 'POST', url: string, cookie?: string) =>
    app.inject({ method, url, headers: cookie ? { cookie } : {} })
  return { send, release, inside }
}

describe.each<[string, () => SessionStore]>([
  ['SessionMemoryStore', () => new SessionMemoryStore(0)],
  ['a store with replace() only', () => new ReplaceStore()],
  ['a store with neither', () => new MinimalStore()],
])('security: regenerate() after a logout (%s)', (_name, make) => {
  const logoutWhileHeld = async (held: (s: Session) => Promise<void>) => {
    const t = setup(make(), held)
    const stolen = cookieOf((await t.send('POST', '/login')).headers)!
    const slow = t.send('POST', '/held', stolen)
    await t.inside
    await t.send('POST', '/logout', stolen)
    t.release()
    const res = await slow
    const fresh = cookieOf(res.headers)
    return { res, fresh, me: async () => (await t.send('GET', '/me', fresh)).json() }
  }

  it('does not carry the session to a new id', async () => {
    const { res, fresh } = await logoutWhileHeld((s) => s.regenerate())
    expect(fresh).toBeUndefined()
    expect(res.json()).toEqual({ user: null })
  })

  it('does not save loaded values the handler writes back, before or after', async () => {
    const before = await logoutWhileHeld(async (s) => { s.set('user', s.get('user')); await s.regenerate() })
    expect(before.fresh).toBeUndefined()
    const after = await logoutWhileHeld(async (s) => {
      const user = s.get('user')
      await s.regenerate()
      s.set('user', user)
    })
    expect(after.fresh).toBeUndefined()
  })

  it('a second regenerate() does not bring it back either', async () => {
    const { fresh } = await logoutWhileHeld(async (s) => { await s.regenerate(); await s.regenerate() })
    expect(fresh).toBeUndefined()
  })

  it('keeps what the request itself added', async () => {
    const { me } = await logoutWhileHeld(async (s) => { s.set('notice', 'hi'); await s.regenerate() })
    expect(await me()).toEqual({ notice: 'hi' })
  })

  it('a login form submitted twice still logs in', async () => {
    const t = setup(make(), async (s) => { s.set('user', 'ann'); await s.regenerate() })
    const visitor = cookieOf((await t.send('GET', '/visit')).headers)!
    const second = t.send('POST', '/held', visitor)
    await t.inside
    await t.send('POST', '/login', visitor)
    t.release()
    const cookie = cookieOf((await second).headers)
    expect((await t.send('GET', '/me', cookie)).json()).toEqual({ user: 'ann' })
  })

  it('without a race, moves all data and kills the old id', async () => {
    const t = setup(make(), async (s) => { await s.regenerate(); s.set('later', 1) })
    t.release()
    const old = cookieOf((await t.send('POST', '/login')).headers)!
    const fresh = cookieOf((await t.send('POST', '/held', old)).headers)!
    expect(fresh).not.toBe(old)
    expect((await t.send('GET', '/me', fresh)).json()).toEqual({ user: 'victim', later: 1 })
    expect((await t.send('GET', '/me', old)).json()).toEqual({})
  })
})

describe('SessionMemoryStore.rename()', () => {
  it('moves an existing session and refuses a missing or expired one', async () => {
    vi.useFakeTimers()
    try {
      const store = new SessionMemoryStore(0)
      expect(await store.rename('a', 'b', { v: 1 }, 10)).toBe(false)
      expect(await store.get('b')).toBeNull()
      await store.set('a', { v: 1 }, 10)
      expect(await store.rename('a', 'b', { v: 2 }, 10)).toBe(true)
      expect([await store.get('a'), await store.get('b')]).toEqual([null, { v: 2 }])
      vi.advanceTimersByTime(11_000)
      expect(await store.rename('b', 'c', {}, 10)).toBe(false)
    } finally {
      vi.useRealTimers()
    }
  })
})
