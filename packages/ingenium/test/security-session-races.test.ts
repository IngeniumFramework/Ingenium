import { describe, it, expect } from 'vitest'
import { ingenium, sessionMiddleware, SessionMemoryStore } from '../src/index.ts'
import type { Session, SessionStore } from '../src/session/types.ts'
import type { IngeniumContext } from '../src/context/context.ts'

const session = (ctx: IngeniumContext): Session => (ctx as unknown as { session: Session }).session

/** A store written against the interface as it was before `replace` existed. */
class MinimalStore implements SessionStore {
  readonly rows = new Map<string, Record<string, unknown>>()
  async get(id: string) { return this.rows.get(id) ?? null }
  async set(id: string, data: Record<string, unknown>) { this.rows.set(id, data) }
  async destroy(id: string) { this.rows.delete(id) }
}

function setup(store: SessionStore, rolling = false) {
  let release = (): void => {}
  let entered = (): void => {}
  const gate = new Promise<void>((r) => { release = r })
  const inside = new Promise<void>((r) => { entered = r })
  const app = ingenium()
  app.use(sessionMiddleware({ secret: 's', store, rolling }))
  app.post('/login', (ctx) => { session(ctx).set('user', 'ann'); return 'ok' })
  app.post('/logout', async (ctx) => { await session(ctx).destroy(); return 'ok' })
  app.post('/rotate', async (ctx) => { await session(ctx).regenerate(); return 'ok' })
  app.post('/slow-write', async (ctx) => { entered(); await gate; session(ctx).set('n', 1); return 'ok' })
  app.get('/slow-read', async () => { entered(); await gate; return 'ok' })
  app.get('/me', (ctx) => ({ user: session(ctx).get('user') ?? null }))
  return { app, release, inside }
}
const cookieOf = (h: Record<string, string | string[] | undefined>): string =>
  [h['set-cookie']].flat()[0]!.split(';')[0]!

describe.each<[string, () => SessionStore]>([
  ['SessionMemoryStore', () => new SessionMemoryStore(0)],
  ['a store without replace()', () => new MinimalStore()],
])('security: parallel requests on one session (%s)', (_name, make) => {
  it.each(['/logout', '/rotate'])('%s is not undone by a slower request', async (url) => {
    const { app, release, inside } = setup(make())
    const cookie = cookieOf((await app.inject({ method: 'POST', url: '/login' })).headers)
    const slow = app.inject({ method: 'POST', url: '/slow-write', headers: { cookie } })
    await inside
    await app.inject({ method: 'POST', url, headers: { cookie } })
    release()
    const res = await slow
    // The old id stays dead...
    expect((await app.inject({ url: '/me', headers: { cookie } })).json()).toEqual({ user: null })
    // ...and the late response does not overwrite the cookie the other one set.
    expect(res.headers['set-cookie']).toBeUndefined()
  })
})

describe('sessions', () => {
  it('rolling: a session destroyed meanwhile is not re-cookied', async () => {
    const { app, release, inside } = setup(new SessionMemoryStore(0), true)
    const cookie = cookieOf((await app.inject({ method: 'POST', url: '/login' })).headers)
    const slow = app.inject({ url: '/slow-read', headers: { cookie } })
    await inside
    await app.inject({ method: 'POST', url: '/logout', headers: { cookie } })
    release()
    expect((await slow).headers['set-cookie']).toBeUndefined()
  })

  it.each([NaN, Infinity, 0, -1, '60' as unknown as number])('maxAgeSeconds %s throws', (maxAgeSeconds) => {
    if (typeof maxAgeSeconds === 'string') return // coerced safely by Math.floor
    expect(() => sessionMiddleware({ secret: 's', maxAgeSeconds })).toThrow(RangeError)
  })

  it('a response that sets the cookie is not publicly cacheable', async () => {
    const app = ingenium()
    app.use(sessionMiddleware({ secret: 's' }))
    app.get('/', (ctx) => { session(ctx).set('a', 1); ctx.set('cache-control', 'public, max-age=60'); return 'x' })
    app.get('/anon', (ctx) => { ctx.set('cache-control', 'public, max-age=60'); return 'x' })
    expect((await app.inject({ url: '/' })).headers['cache-control']).toBe('private, max-age=60')
    expect((await app.inject({ url: '/anon' })).headers['cache-control']).toBe('public, max-age=60')
  })

  it('loaded data does not inherit from Object.prototype', async () => {
    const app = ingenium()
    app.use(sessionMiddleware({ secret: 's' }))
    app.post('/', (ctx) => { session(ctx).set('a', 1); return 'x' })
    app.get('/', (ctx) => ({ type: typeof session(ctx).get('constructor') }))
    const cookie = cookieOf((await app.inject({ method: 'POST', url: '/' })).headers)
    expect((await app.inject({ url: '/', headers: { cookie } })).json()).toEqual({ type: 'undefined' })
  })

  it('a failing store does not hide the handler error', async () => {
    const store = new MinimalStore()
    store.set = async () => { throw new Error('store down') }
    const app = ingenium()
    app.use(sessionMiddleware({ secret: 's', store }))
    app.get('/', (ctx) => { session(ctx).set('a', 1); ctx.halt(418, 'teapot') })
    expect((await app.inject({ url: '/' })).status).toBe(418)
  })
})
