import { describe, it, expect, vi } from 'vitest'
import { ingenium, sessionMiddleware } from '../src/index.ts'
import { IngeniumNotFoundError } from '../src/errors.ts'
import type { Session } from '../src/session/types.ts'
import type { IngeniumContext } from '../src/context/context.ts'

// A handler sets `cache-control: public, max-age=3600` and then fails. The
// error boundary drops that policy, unless something made it look restrictive
// first: a session or CSRF cookie refreshed on the way out turns it into
// `private, max-age=3600`, and the browser then shows the 500 for an hour.

const session = (ctx: IngeniumContext): Session => (ctx as unknown as { session: Session }).session
type Headers = Record<string, string | string[] | undefined>
const cookieOf = (h: Headers): string => [h['set-cookie']].flat()[0]!.split(';')[0]!

describe('error responses do not keep the failed handler\'s cache lifetime', () => {
  it('rolling session: a 500 is not cacheable for the handler\'s max-age', async () => {
    const app = ingenium()
    app.use(sessionMiddleware({ secret: 's'.repeat(32), rolling: true, cookie: { secure: false } }))
    app.get('/login', (ctx) => { session(ctx).set('u', 1); return 'ok' })
    app.get('/report', (ctx) => { ctx.set('cache-control', 'public, max-age=3600'); throw new Error('database is down') })
    app.get('/gone', (ctx) => { ctx.set('cache-control', 'public, max-age=3600, immutable'); throw new IngeniumNotFoundError() })
    const cookie = cookieOf((await app.inject({ url: '/login' })).headers)
    for (const [url, status] of [['/report', 500], ['/gone', 404]] as const) {
      const res = await app.inject({ url, headers: { cookie } })
      expect(res.status).toBe(status)
      expect(res.headers['set-cookie']).toBeDefined()
      // The cookie still keeps it out of shared caches; nothing allows reuse.
      expect(res.headers['cache-control']).toBe('private')
    }
  })

  it('csrf cookie: the same', async () => {
    vi.spyOn(process, 'emitWarning').mockImplementation(() => {})
    const app = ingenium()
    app.use(ingenium.csrf({ secret: 'c'.repeat(32), cookie: { secure: false } }))
    app.get('/report', (ctx) => { ctx.set('cache-control', 'public, max-age=600'); throw new Error('boom') })
    app.get('/halt', (ctx) => { ctx.set('cache-control', 'max-age=600'); ctx.halt(404, 'nope') })
    for (const [url, status] of [['/report', 500], ['/halt', 404]] as const) {
      const res = await app.inject({ url })
      expect(res.status).toBe(status)
      expect(res.headers['set-cookie']).toBeDefined()
      expect(res.headers['cache-control']).toBe('private')
    }
  })

  it.each([
    ['private, max-age=3600', 'private'],
    ['max-age=3600, private', 'private'],
    ['Private, s-maxage=10, stale-while-revalidate=60', 'private'],
    ['private="set-cookie", max-age=60', 'private'],
    ['public, max-age=3600', undefined],
    ['max-age=31536000, immutable', undefined],
    ['must-revalidate, max-age=60', undefined],
    // A policy that already forbids reuse says nothing false about the error.
    ['no-store', 'no-store'],
    ['private, no-store', 'private, no-store'],
    ['max-age=0, No-Cache', 'max-age=0, No-Cache'],
    ['private, no-cache, max-age=60', 'private, no-cache, max-age=60'],
    // `no-cache="field"` only withholds that field; the rest may be reused.
    ['max-age=60, no-cache="set-cookie"', undefined],
  ])('a handler that set %j and threw leaves %j', async (set, left) => {
    const app = ingenium()
    app.get('/', (ctx) => { ctx.set('cache-control', set); throw new Error('boom') })
    const res = await app.inject({ url: '/' })
    expect(res.status).toBe(500)
    expect(res.headers['cache-control']).toBe(left)
  })

  it('applies to cdn-cache-control and surrogate-control as well', async () => {
    const app = ingenium()
    app.get('/', (ctx) => {
      ctx.set('cdn-cache-control', 'private, max-age=600').set('surrogate-control', 'max-age=600')
      throw new Error('boom')
    })
    const res = await app.inject({ url: '/' })
    expect(res.headers['cdn-cache-control']).toBe('private')
    expect(res.headers['surrogate-control']).toBeUndefined()
  })

  it('a successful response keeps its lifetime next to the cookie', async () => {
    const app = ingenium()
    app.use(sessionMiddleware({ secret: 's'.repeat(32), cookie: { secure: false } }))
    app.get('/page', (ctx) => { session(ctx).set('u', 1); ctx.set('cache-control', 'public, max-age=3600'); return 'ok' })
    const res = await app.inject({ url: '/page' })
    expect(res.headers['cache-control']).toBe('private, max-age=3600')
  })
})
