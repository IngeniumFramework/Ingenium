import { describe, it, expect, vi, afterEach } from 'vitest'
import { ingenium, sessionMiddleware, SessionMemoryStore } from '../src/index.ts'
import type { Session } from '../src/session/types.ts'
import type { IngeniumContext } from '../src/context/context.ts'

// Two requests of one session run side by side: one calls `regenerate()` (a
// step-up check, a "remember me" refresh), the other is the logout. The session
// now lives under an id the logout was never told about, and `destroy()` used
// to remove only the id it had loaded: the user stayed signed in.

const session = (ctx: IngeniumContext): Session => (ctx as unknown as { session: Session }).session
type Headers = Record<string, string | string[] | undefined>
const cookieOf = (h: Headers): string | undefined => [h['set-cookie']].flat()[0]?.split(';')[0]

function setup(store = new SessionMemoryStore(0)) {
  const gates = new Map<string, () => void>()
  const entered = new Map<string, () => void>()
  const waitFor = (name: string): Promise<void> => new Promise((r) => entered.set(name, r))
  const hold = (name: string): Promise<void> => {
    entered.get(name)?.()
    return new Promise((r) => gates.set(name, r))
  }
  const app = ingenium()
  app.use(sessionMiddleware({ secret: 'x'.repeat(32), store, cookie: { secure: false } }))
  app.post('/login', async (ctx) => { await session(ctx).regenerate(); session(ctx).set('user', 'alice'); return 'ok' })
  // Answers late, e.g. it waits for a second factor.
  app.post('/rotate', async (ctx) => { await session(ctx).regenerate(); await hold('rotate'); return 'ok' })
  app.post('/rotate-twice', async (ctx) => {
    await session(ctx).regenerate()
    session(ctx).set('step', 1)
    await session(ctx).regenerate()
    await hold('rotate')
    return 'ok'
  })
  app.post('/logout', async (ctx) => { await session(ctx).destroy(); return 'ok' })
  app.post('/slow-logout', async (ctx) => { await hold('logout'); await session(ctx).destroy(); return 'ok' })
  app.get('/me', (ctx) => ({ user: session(ctx).get('user') ?? null }))
  const send = (method: 'GET' | 'POST', url: string, cookie?: string) =>
    app.inject({ method, url, headers: cookie ? { cookie } : {} })
  const me = async (cookie: string | undefined) => (await send('GET', '/me', cookie)).json<{ user: string | null }>().user
  return { send, me, waitFor, release: (name: string) => gates.get(name)!(), store }
}

describe('security: logout while a parallel request regenerates the session', () => {
  it.each(['/rotate', '/rotate-twice'])('%s regenerated before the logout arrived', async (url) => {
    const t = setup()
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
    expect(t.store.size()).toBe(0)
  })

  it('regenerated between the moment the logout loaded the session and its destroy()', async () => {
    const t = setup()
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
    expect(t.store.size()).toBe(0)
  })

  it('a request that finished regenerating is logged out by the old cookie as well', async () => {
    const t = setup()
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

  it('the old id still opens nothing: only destroy() follows it', async () => {
    const t = setup()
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

describe('SessionMemoryStore: rename() leaves a trail for destroy()', () => {
  afterEach(() => { vi.useRealTimers() })

  it('destroy(old) removes the session wherever it was renamed to', async () => {
    const store = new SessionMemoryStore(0)
    await store.set('a', { user: 1 }, 60)
    expect(await store.rename('a', 'b', { user: 1 }, 60)).toBe(true)
    expect(await store.rename('b', 'c', { user: 1 }, 60)).toBe(true)
    expect(await store.get('a')).toBeNull()
    expect(await store.get('b')).toBeNull()
    await store.destroy('a')
    expect(await store.get('c')).toBeNull()
    expect(store.size()).toBe(0)
  })

  it('does not touch sessions that were never renamed from that id', async () => {
    const store = new SessionMemoryStore(0)
    await store.set('a', { user: 1 }, 60)
    await store.set('other', { user: 2 }, 60)
    await store.rename('a', 'b', { user: 1 }, 60)
    await store.destroy('unrelated')
    await store.destroy('other')
    expect(await store.get('b')).toEqual({ user: 1 })
  })

  it('a failed rename leaves no trail', async () => {
    const store = new SessionMemoryStore(0)
    expect(await store.rename('gone', 'b', {}, 60)).toBe(false)
    await store.set('b', { user: 2 }, 60)
    await store.destroy('gone')
    expect(await store.get('b')).toEqual({ user: 2 })
  })

  it('forgets the trail after a minute', async () => {
    vi.useFakeTimers()
    const store = new SessionMemoryStore(0)
    await store.set('a', { user: 1 }, 3600)
    await store.rename('a', 'b', { user: 1 }, 3600)
    vi.advanceTimersByTime(61_000)
    await store.destroy('a')
    expect(await store.get('b')).toEqual({ user: 1 })
  })

  it('keeps a bounded number of trails', async () => {
    const store = new SessionMemoryStore(0)
    await store.set('first', {}, 60)
    await store.rename('first', 'first-renamed', {}, 60)
    for (let i = 0; i < 20_000; i++) {
      await store.set(`s${i}`, {}, 60)
      await store.rename(`s${i}`, `r${i}`, {}, 60)
      await store.destroy(`r${i}`)
    }
    expect(store.pendingRenames()).toBeLessThanOrEqual(10_000)
    // The oldest was dropped to make room, so its logout no longer reaches.
    await store.destroy('first')
    expect(await store.get('first-renamed')).toEqual({})
  })
})
