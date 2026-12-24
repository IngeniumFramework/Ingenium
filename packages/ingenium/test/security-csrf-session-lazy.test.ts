import { describe, it, expect } from 'vitest'
import { ingenium, sessionMiddleware, SessionMemoryStore } from '../src/index.ts'
import type { Session } from '../src/session/types.ts'
import type { IngeniumContext } from '../src/context/context.ts'

// csrf({ storage: 'session' }) used to mint a token and write it to the session
// on EVERY request that had none, before validating anything. That saved a
// session for each cookieless request (404s included), which is what
// `saveUninitialized: false` exists to prevent: a flood of anonymous requests
// fills the store and pushes real users out of it.

const session = (ctx: IngeniumContext): Session => (ctx as unknown as { session: Session }).session
const token = (ctx: IngeniumContext): string => (ctx as unknown as { csrfToken(): string }).csrfToken()
type Headers = Record<string, string | string[] | undefined>
const cookieOf = (h: Headers): string | undefined => [h['set-cookie']].flat()[0]?.split(';')[0]

function setup(maxEntries = 100_000) {
  const store = new SessionMemoryStore(0, maxEntries)
  const app = ingenium()
  app.use(sessionMiddleware({ secret: 'x'.repeat(32), store, cookie: { secure: false } }))
  app.use(ingenium.csrf({ storage: 'session' }))
  app.get('/', () => 'home')
  app.get('/login-for-test', (ctx) => { session(ctx).set('user', 'alice'); return 'ok' })
  app.get('/me', (ctx) => ({ user: session(ctx).get('user') ?? null }))
  app.get('/form', (ctx) => ({ token: ctx.state.csrfToken }))
  app.get('/form-fn', (ctx) => ({ token: token(ctx) }))
  app.get('/locals', (ctx) => ({ ...ctx.state, _ingeniumApp: undefined }))
  app.post('/save', () => 'saved')
  app.post('/login', async (ctx) => { await session(ctx).regenerate(); session(ctx).set('user', 'bob'); return { token: token(ctx) } })
  return { app, store }
}

describe('security: csrf session mode does not save a session per anonymous request', () => {
  it.each([
    ['GET', '/'],
    ['GET', '/does-not-exist'],
    ['HEAD', '/'],
    ['POST', '/save'],
    ['POST', '/does-not-exist'],
    ['DELETE', '/save'],
  ] as const)('%s %s without cookies stores nothing and sets no cookie', async (method, url) => {
    const { app, store } = setup()
    const res = await app.inject({ method, url, headers: method === 'POST' ? { 'x-csrf-token': 'guess' } : {} })
    expect(res.headers['set-cookie']).toBeUndefined()
    expect(store.size()).toBe(0)
    if (method === 'POST' || method === 'DELETE') expect(res.status).toBe(403)
  })

  it('a flood of cookieless requests does not push a signed-in user out of the store', async () => {
    const { app, store } = setup(50)
    const alice = cookieOf((await app.inject({ url: '/login-for-test' })).headers)!
    for (let i = 0; i < 200; i++) {
      await app.inject({ url: i % 2 ? '/does-not-exist' : '/' })
      await app.inject({ method: 'POST', url: '/save' })
    }
    expect(store.size()).toBe(1)
    expect((await app.inject({ url: '/me', headers: { cookie: alice } })).json()).toEqual({ user: 'alice' })
  })

  it('an unsafe request from a session without a token is refused without writing to it', async () => {
    const { app, store } = setup()
    const alice = cookieOf((await app.inject({ url: '/login-for-test' })).headers)!
    const id = decodeURIComponent(alice.split('=')[1]!).split('.')[0]!
    const res = await app.inject({ method: 'POST', url: '/save', headers: { cookie: alice, 'x-csrf-token': '' } })
    expect(res.status).toBe(403)
    expect(res.headers['set-cookie']).toBeUndefined()
    expect(await store.get(id)).toEqual({ user: 'alice' })
  })
})

describe('csrf session mode: a token is issued when it is read', () => {
  it.each(['/form', '/form-fn', '/locals'])('a brand-new visitor who loads %s can submit it', async (url) => {
    const { app, store } = setup()
    const page = await app.inject({ url })
    const cookie = cookieOf(page.headers)!
    const { token: issued } = page.json<{ token?: string; csrfToken?: string }>() as { token?: string }
    const value = issued ?? page.json<{ csrfToken: string }>().csrfToken
    expect(cookie).toBeDefined()
    expect(value).toMatch(/^[A-Za-z0-9_-]{20,}$/)
    expect(store.size()).toBe(1)

    const ok = await app.inject({ method: 'POST', url: '/save', headers: { cookie, 'x-csrf-token': value } })
    expect([ok.status, ok.body]).toEqual([200, 'saved'])
    const wrong = await app.inject({ method: 'POST', url: '/save', headers: { cookie, 'x-csrf-token': `${value}x` } })
    expect(wrong.status).toBe(403)
    // Reading it again gives the same token, not a new one each time.
    expect((await app.inject({ url: '/form', headers: { cookie } })).json()).toEqual({ token: value })
  })

  it('reading it twice in one request gives one token', async () => {
    const { app } = setup()
    app.get('/twice', (ctx) => [ctx.state.csrfToken, token(ctx), ctx.state.csrfToken])
    const [a, b, c] = (await app.inject({ url: '/twice' })).json<string[]>()
    expect(a).toBe(b)
    expect(b).toBe(c)
  })

  it('an error page for a failed check can hand out a working token', async () => {
    // Rendered by a boundary INSIDE the session middleware, so that the session
    // it writes to is still going to be saved. `app.onError` runs after that.
    const store = new SessionMemoryStore(0)
    const app = ingenium()
    app.use(sessionMiddleware({ secret: 'x'.repeat(32), store, cookie: { secure: false } }))
    app.use(async (ctx, next) => {
      try {
        await next()
      } catch (err) {
        if ((err as { code?: string }).code !== 'CSRF_FAILED') throw err
        ctx.json({ retryWith: token(ctx) }, 403)
      }
    })
    app.use(ingenium.csrf({ storage: 'session' }))
    app.post('/save', () => 'saved')

    const refused = await app.inject({ method: 'POST', url: '/save' })
    expect(refused.status).toBe(403)
    const cookie = cookieOf(refused.headers)!
    const { retryWith } = refused.json<{ retryWith: string }>()
    const ok = await app.inject({ method: 'POST', url: '/save', headers: { cookie, 'x-csrf-token': retryWith } })
    expect(ok.status).toBe(200)
  })

  it('a token read after regenerate() belongs to the new session', async () => {
    const { app } = setup()
    const page = await app.inject({ url: '/form' })
    const anon = cookieOf(page.headers)!
    const before = page.json<{ token: string }>().token
    const login = await app.inject({ method: 'POST', url: '/login', headers: { cookie: anon, 'x-csrf-token': before } })
    expect(login.status).toBe(200)
    const cookie = cookieOf(login.headers)!
    const after = login.json<{ token: string }>().token
    expect(after).not.toBe(before)
    const send = (value: string) => app.inject({ method: 'POST', url: '/save', headers: { cookie, 'x-csrf-token': value } })
    expect((await send(before)).status).toBe(403)
    expect((await send(after)).status).toBe(200)
  })
})
