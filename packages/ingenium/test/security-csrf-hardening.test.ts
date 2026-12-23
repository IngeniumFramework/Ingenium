import { describe, it, expect, vi, afterEach } from 'vitest'
import { createHmac } from 'node:crypto'
import { ingenium, sessionMiddleware } from '../src/index.ts'
import { csrfMiddleware } from '../src/csrf/middleware.ts'
import type { IngeniumApp } from '../src/app.ts'
import type { CsrfOptions } from '../src/csrf/types.ts'
import type { Session } from '../src/session/types.ts'

const SECRET = 'csrf-secret'
const NAME = 'ingenium.csrf'

function makeApp(opts: Partial<CsrfOptions> = {}): IngeniumApp {
  const app = ingenium()
  app.use(csrfMiddleware({ secret: SECRET, ...opts }))
  app.get('/', (ctx) => ({ token: ctx.state.csrfToken }))
  app.get('/boom', () => { throw new Error('boom') })
  app.get('/cached', (ctx) => { ctx.set('cache-control', 'public, s-maxage=600, max-age=60'); return { ok: true } })
  app.post('/', () => ({ ok: true }))
  return app
}
const cookies = (h: Record<string, string | string[] | undefined>): string[] => [h['set-cookie'] ?? []].flat()
const tokenIn = (h: Record<string, string | string[] | undefined>): string | undefined =>
  cookies(h).map((c) => c.match(/^ingenium\.csrf=([^;]+)/)?.[1]).filter(Boolean).at(-1)
const post = (app: IngeniumApp, token: string, headers: Record<string, string> = {}) =>
  app.inject({
    method: 'POST',
    url: '/',
    headers: { cookie: `${NAME}=${encodeURIComponent(token)}`, 'x-csrf-token': token, ...headers },
  })

afterEach(() => { vi.restoreAllMocks() })

describe('security: csrf signature handling', () => {
  it('a multibyte signature is a 403, not a 500', async () => {
    // 43 characters like a real signature, but more bytes.
    const token = `abc.${'é'.repeat(43)}`
    expect((await post(makeApp(), token)).status).toBe(403)
  })

  it('rejects an empty secret, which anyone could sign with', () => {
    for (const secret of ['', ['good', ''], [undefined as unknown as string]]) {
      expect(() => csrfMiddleware({ secret })).toThrow(/secret/)
    }
  })

  it('part of the binding cannot be moved into the token', async () => {
    const app = makeApp({ sessionBinding: (ctx) => ctx.headers['x-user'] as string })
    // The attacker picks the user name `x.victim` and gets a token for it.
    const mint = await app.inject({ url: '/', headers: { 'x-user': 'x.victim' } })
    const [raw, sig] = tokenIn(mint.headers)!.split('.')
    expect((await post(app, `${raw}.x.${sig}`, { 'x-user': 'victim' })).status).toBe(403)
  })

  it('an async sessionBinding really binds', async () => {
    const app = makeApp({ sessionBinding: async (ctx) => ctx.headers['x-user'] as string })
    const token = tokenIn((await app.inject({ url: '/', headers: { 'x-user': 'mallory' } })).headers)!
    expect((await post(app, token, { 'x-user': 'mallory' })).status).toBe(200)
    expect((await post(app, token, { 'x-user': 'victim' })).status).toBe(403)
  })

  it('a non-string from a custom reader is a 403', async () => {
    const app = makeApp({ value: () => ['x'] as unknown as string })
    expect((await app.inject({ method: 'POST', url: '/' })).status).toBe(403)
  })
})

describe('csrf token issuance', () => {
  it('the cookie is sent even when the handler throws', async () => {
    const res = await makeApp().inject({ url: '/boom' })
    expect(res.status).toBe(500)
    expect(tokenIn(res.headers)).toBeTruthy()
  })

  it('a rejected request without a valid token receives one it can retry with', async () => {
    const app = makeApp()
    const denied = await post(app, 'stale.token')
    expect(denied.status).toBe(403)
    expect((await post(app, tokenIn(denied.headers)!)).status).toBe(200)
  })

  it('a login that changes the binding reissues the token', async () => {
    const app = ingenium()
    app.use(sessionMiddleware({ secret: 's' }))
    const session = (ctx: unknown): Session => (ctx as { session: Session }).session
    app.use(csrfMiddleware({ secret: SECRET, sessionBinding: (ctx) => session(ctx).get<string>('user') }))
    app.get('/', () => 'ok')
    app.post('/login', (ctx) => { session(ctx).set('user', 'ann'); return 'in' })
    app.post('/act', () => 'done')

    const jar = new Map<string, string>()
    const send = async (method: 'GET' | 'POST', url: string) => {
      const res = await app.inject({
        method,
        url,
        headers: {
          cookie: [...jar].map(([k, v]) => `${k}=${v}`).join('; '),
          ...(jar.has(NAME) ? { 'x-csrf-token': jar.get(NAME)! } : {}),
        },
      })
      for (const c of cookies(res.headers)) {
        const [, k, v] = c.match(/^([^=]+)=([^;]*)/)!
        jar.set(k!, v!)
      }
      // One cookie per name: two would leave the result to the browser.
      expect(cookies(res.headers).filter((c) => c.startsWith(NAME)).length).toBeLessThan(2)
      return res.status
    }
    expect(await send('GET', '/')).toBe(200)
    expect(await send('POST', '/login')).toBe(200)
    expect(await send('POST', '/act')).toBe(200)
  })

  it('a response carrying the cookie is not left publicly cacheable', async () => {
    const res = await makeApp().inject({ url: '/cached' })
    expect(res.headers['cache-control']).toBe('private, max-age=60')
  })
})

describe('csrf allowedOrigins', () => {
  // Issued by the server to an attacker, then planted as the victim's cookie
  // from a sibling subdomain: valid as far as double-submit can tell.
  const planted = `abc.${createHmac('sha256', SECRET).update('abc').digest('base64url')}`
  const host = { host: 'app.example.com' }

  it('is off by default', async () => {
    expect((await post(makeApp(), planted, { ...host, origin: 'https://evil.example.com' })).status).toBe(200)
  })

  it('blocks other origins and allows same-host and listed ones', async () => {
    const app = makeApp({ allowedOrigins: ['https://spa.example.com'] })
    const status = async (origin?: string) => (await post(app, planted, origin ? { ...host, origin } : host)).status
    expect(await status('https://evil.example.com')).toBe(403)
    expect(await status('null')).toBe(403)
    expect(await status('https://app.example.com')).toBe(200)
    expect(await status('https://spa.example.com')).toBe(200)
    expect(await status()).toBe(200)
  })
})

describe('csrf unbound-token warning', () => {
  it('is emitted once per middleware, not once per request', async () => {
    const warn = vi.spyOn(process, 'emitWarning').mockImplementation(() => {})
    const app = makeApp()
    for (let i = 0; i < 3; i++) await app.inject({ url: '/' })
    const unbound = warn.mock.calls.filter((c) => JSON.stringify(c).includes('IngeniumCsrfUnboundTokenWarning'))
    expect(unbound).toHaveLength(1)
  })
})
