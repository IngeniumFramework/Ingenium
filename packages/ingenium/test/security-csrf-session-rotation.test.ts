import { describe, it, expect } from 'vitest'
import { ingenium, sessionMiddleware } from '../src/index.ts'
import type { Session } from '../src/session/types.ts'
import type { IngeniumContext } from '../src/context/context.ts'

const session = (ctx: IngeniumContext): Session => (ctx as unknown as { session: Session }).session
const csrfToken = (ctx: IngeniumContext): string => (ctx as unknown as { csrfToken(): string }).csrfToken()

function setup() {
  const app = ingenium()
  app.use(sessionMiddleware({ secret: 's' }))
  app.use(ingenium.csrf({ storage: 'session' }))
  app.get('/form', (ctx) => ctx.state.csrfToken)
  app.get('/data', (ctx) => session(ctx).data)
  app.post('/login', async (ctx) => {
    session(ctx).set('user', 'victim')
    await session(ctx).regenerate()
    return 'in'
  })
  app.post('/login-page', async (ctx) => {
    await session(ctx).regenerate()
    return { state: ctx.state.csrfToken, method: csrfToken(ctx) }
  })
  app.post('/transfer', () => 'done')
  const send = async (method: 'GET' | 'POST', url: string, cookie = '', token = '') => {
    const res = await app.inject({ method, url, headers: { cookie, 'x-csrf-token': token } })
    const set = [res.headers['set-cookie'] ?? []].flat()[0]?.split(';')[0]
    return { status: res.status, body: res.body, cookie: set ?? cookie }
  }
  return send
}

describe('security: session-mode csrf token across regenerate()', () => {
  it('a token planted before login is void after it', async () => {
    const send = setup()
    const planted = await send('GET', '/form')
    const victim = await send('POST', '/login', planted.cookie, planted.body)
    expect(victim.cookie).not.toBe(planted.cookie)
    expect((await send('POST', '/transfer', victim.cookie, planted.body)).status).toBe(403)
    // The victim's own next page works.
    const form = await send('GET', '/form', victim.cookie)
    expect(form.body).not.toBe(planted.body)
    expect((await send('POST', '/transfer', victim.cookie, form.body)).status).toBe(200)
  })

  it('a page rendered right after regenerate() carries the new token', async () => {
    const send = setup()
    const before = await send('GET', '/form')
    const page = await send('POST', '/login-page', before.cookie, before.body)
    const { state, method } = JSON.parse(page.body) as { state: string; method: string }
    expect(state).toBe(method)
    expect(state).not.toBe(before.body)
    expect((await send('POST', '/transfer', page.cookie, state)).status).toBe(200)
  })

  it('stays the same while the session id does', async () => {
    const send = setup()
    const a = await send('GET', '/form')
    expect((await send('GET', '/form', a.cookie)).body).toBe(a.body)
    for (let i = 0; i < 2; i++) expect((await send('POST', '/transfer', a.cookie, a.body)).status).toBe(200)
  })

  it('session data does not reveal the session id', async () => {
    const send = setup()
    const a = await send('GET', '/form')
    const id = decodeURIComponent(a.cookie.split('=')[1]!).split('.')[0]!
    expect((await send('GET', '/data', a.cookie)).body).not.toContain(id)
  })
})
