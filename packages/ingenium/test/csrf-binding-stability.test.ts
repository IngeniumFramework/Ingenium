import { describe, it, expect, vi, afterEach } from 'vitest'
import { ingenium, sessionMiddleware, csrfMiddleware } from '../src/index.ts'
import type { Session } from '../src/session/types.ts'
import type { IngeniumContext } from '../src/context/context.ts'

// `sessionBinding: (ctx) => ctx.session.id` was the documented example. For a
// visitor whose session has not been saved (everyone before login, with the
// default `saveUninitialized: false`) the id is new on every request, so the
// token from the form never verified on the POST and no one could log in.

const session = (ctx: IngeniumContext): Session => (ctx as unknown as { session: Session }).session
type Binding = (ctx: IngeniumContext) => string | undefined

function setup(sessionBinding: Binding) {
  const app = ingenium()
  app.use(sessionMiddleware({ secret: 's'.repeat(32), cookie: { secure: false } }))
  app.use(csrfMiddleware({ secret: 'c'.repeat(32), cookie: { secure: false }, sessionBinding }))
  app.get('/login', (ctx) => ({ token: ctx.state.csrfToken }))
  app.post('/login', async (ctx) => { await session(ctx).regenerate(); session(ctx).set('userId', 'alice'); return { ok: true } })
  app.post('/save', (ctx) => ({ saved: true, as: session(ctx).get('userId') ?? null }))
  const jar: Record<string, string> = {}
  const send = async (method: 'GET' | 'POST', url: string) => {
    const token = jar['ingenium.csrf'] === undefined ? undefined : decodeURIComponent(jar['ingenium.csrf'])
    const res = await app.inject({
      method,
      url,
      headers: {
        cookie: Object.entries(jar).map(([k, v]) => `${k}=${v}`).join('; '),
        ...(method === 'POST' && token !== undefined ? { 'x-csrf-token': token } : {}),
      },
    })
    for (const c of [res.headers['set-cookie'] ?? []].flat()) {
      const pair = c.split(';')[0]!
      jar[pair.slice(0, pair.indexOf('='))] = pair.slice(pair.indexOf('=') + 1)
    }
    return res
  }
  return { send, jar }
}

const warningsOfType = (spy: { mock: { calls: unknown[][] } }, type: string): unknown[][] =>
  spy.mock.calls.filter((call) => (call[1] as { type?: string } | undefined)?.type === type)

describe('csrf: sessionBinding', () => {
  afterEach(() => { vi.restoreAllMocks() })

  it('the documented binding lets an anonymous visitor log in and carry on', async () => {
    const spy = vi.spyOn(process, 'emitWarning').mockImplementation(() => {})
    const { send } = setup((ctx) => session(ctx).get<string>('userId'))
    await send('GET', '/login')
    expect((await send('POST', '/login')).status).toBe(200)
    // The login changed the binding; the token was reissued with the response.
    expect((await send('POST', '/save')).json()).toEqual({ saved: true, as: 'alice' })
    expect((await send('POST', '/save')).status).toBe(200)
    expect(warningsOfType(spy, 'IngeniumCsrfBindingChangedWarning')).toHaveLength(0)
  })

  it('a token bound to one user is refused for another', async () => {
    vi.spyOn(process, 'emitWarning').mockImplementation(() => {})
    const alice = setup((ctx) => session(ctx).get<string>('userId'))
    await alice.send('GET', '/login')
    await alice.send('POST', '/login')
    const anonymous = setup((ctx) => session(ctx).get<string>('userId'))
    anonymous.jar['ingenium.csrf'] = alice.jar['ingenium.csrf']!
    expect((await anonymous.send('POST', '/save')).status).toBe(403)
  })

  it('a binding that differs on every request is refused, and says why once in development', async () => {
    const spy = vi.spyOn(process, 'emitWarning').mockImplementation(() => {})
    const { send } = setup((ctx) => session(ctx).id)
    for (let i = 0; i < 3; i++) {
      await send('GET', '/login')
      expect((await send('POST', '/login')).status).toBe(403)
    }
    const warnings = warningsOfType(spy, 'IngeniumCsrfBindingChangedWarning')
    expect(warnings).toHaveLength(1)
    expect(String(warnings[0]![0])).toMatch(/sessionBinding/)
    expect(String(warnings[0]![0])).toMatch(/session\.id/)
  })

  it('a wrong token from elsewhere is not blamed on the binding', async () => {
    const spy = vi.spyOn(process, 'emitWarning').mockImplementation(() => {})
    const { send, jar } = setup((ctx) => session(ctx).get<string>('userId'))
    await send('GET', '/login')
    jar['ingenium.csrf'] = 'forged.token'
    expect((await send('POST', '/login')).status).toBe(403)
    expect(warningsOfType(spy, 'IngeniumCsrfBindingChangedWarning')).toHaveLength(0)
  })
})
