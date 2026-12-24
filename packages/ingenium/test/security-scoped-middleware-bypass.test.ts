/**
 * Regression: `app.use('/admin', auth)` must run for every request that
 * reaches something under /admin, whatever route pattern serves it and however
 * the path is spelled. The scope used to be compared with the route PATTERN
 * only, so `/:section/x` and `/*` served /admin/x without the middleware.
 */
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it, expect } from 'vitest'
import { IngeniumApp } from '../src/app.ts'
import { Router } from '../src/router/router.ts'
import { staticMiddleware } from '../src/static/middleware.ts'
import type { IngeniumMiddleware } from '../src/middleware/types.ts'

const deny: IngeniumMiddleware = (ctx) => ctx.text('denied', 401)

async function status(prefix: string, route: string, url: string): Promise<number> {
  const app = new IngeniumApp()
  app.use(prefix, deny)
  app.get(route, () => 'secret')
  return (await app.inject({ url })).status
}

describe('security: scoped middleware on dynamic routes', () => {
  const guarded: [prefix: string, route: string, url: string][] = [
    ['/admin', '/:section/x', '/admin/x'],
    ['/admin', '/:section', '/admin'],
    ['/admin', '/*', '/admin/x'],
    ['/admin', '/*', '/admin'],
    ['/admin/users', '/:a/:b', '/admin/users'],
    ['/admin/users', '/admin/:b', '/admin/users'],
    ['/admin/users', '/admin/*rest', '/admin/users/7'],
    // other spellings of the same path
    ['/admin', '/:section/x', '/%61dmin/x'],
    ['/admin', '/:section/x', '/%61dmin/x'],
    ['/admin', '/*', '/%61dmin/%zz'],
    ['/admin', '/*', '//admin//x'],
    ['/admin', '/*', '/./admin/x'],
    ['/admin', '/*', '/public/../admin/x'],
    ['/admin', '/*', '/public/%2e%2e/admin/x'],
    ['/admin', '/*', '/public/..%2fadmin/x'],
    ['/admin', '/*', '/public\\..\\admin\\x'],
    ['/admin', '/*', '/ADMIN/x'],
    ['/admin', '/*', '/admin./x'],
    ['/admin', '/*', 'http://host/admin/x'],
    ['/caf\u00e9', '/*', '/caf%C3%A9/x'],
    ['/caf\u00e9', '/*', '/cafe%CC%81/x'],
    ['/admin/x', '/:section', '/admin%2Fx'],
    // the literal part of the pattern rules /admin out, the dots bring it back
    ['/admin', '/public/*rest', '/public/../admin/x'],
    ['/admin', '/public/:a/:b/:c', '/public/%2e%2e/admin/x'],
    // `new URL('//public/admin/x', base).pathname` is /admin/x
    ['/admin', '/public/*rest', '//public/admin/x'],
    // what a URL parser makes of it, for handlers that `fetch(base + ctx.url)`
    ['/admin', '/*', '/x%2Fy/%2e%2e/admin/users'],
    ['/admin', '/*', '/x%2Fy/.%2E/admin/users'],
    ['/admin', '/*', '/x/%2e/%2e%2e/admin'],
    ['/x/admin', '/*', '/x//../admin'],
    ['/admin', '/*', '/x/..//host/admin'],
    ['/admin', '/*', '/admin#x'],
    // on POSIX a backslash is part of the name, so '..' removes all of 'x\\y'
    ['/admin', '/*', '/x%5Cy/.%2e/admin%2Fx/.%2e'],
    ['/admin', '/*', '/%61dmin\\%zz'],
    ['/admin', '/pub/*rest', '/pub/%252e%252e/%252e%252e/admin'],
    ['/admin', '/:a', '/admin%23x'],
    // full case folding, as on APFS
    ['/assessments', '/*', '/a%E1%BA%9Eessments/a.txt'],
    ['/assessments', '/*', '/a%C3%9Fessments/a.txt'],
    // optional params in the prefix
    ['/users/:id?', '/users/:id?', '/users'],
    ['/users/:id?', '/users/:id?', '/users/7'],
    ['/users/:id?', '/users/me', '/users/me'],
    ['/users/:id(\\d+)?', '/users/:id?', '/users/abc'],
    ['/users/:id?', '/:a', '/users'],
    ['/users/:id?', '/*', '/x%2Fy/%2e%2e/users'],
    ['/:lang?/admin', '/admin', '/admin'],
    ['/:lang?/admin', '/:lang?/admin', '/en/admin'],
    ['/a/:y?/:m?/z', '/a/:rest/z', '/a/1/z'],
    ['/:lang?/:section', '/:page', '/about'],
    // params in the prefix
    ['/users/:id', '/users/:userId/posts', '/users/7/posts'],
    ['/users/:id', '/:kind/:key', '/users/7'],
    ['/users/:id/admin', '/users/:id/:page', '/users/7/admin'],
    ['/users/:id(\\d+)', '/users/:key', '/users/7'],
    // a param in the prefix covers literal route segments, as in Express
    ['/users/:id', '/users/me', '/users/me'],
    ['/users/:id', '/users/me/*rest', '/users/me/a%20b'],
    ['/users/:id(\\d+)', '/users/42/:tab', '/users/42/posts'],
    ['/:tenant/admin', '/acme/admin', '/acme/admin'],
    ['/:tenant/admin', '/acme/*rest', '/acme/admin/x'],
    ['/:tenant/admin', '/acme/*rest', '/acme/%61dmin'],
    ['/:tenant/admin', '/acme/:page', '/acme/admin'],
    // the router's reading: split first, then decode each segment
    ['/:lang/admin', '/:lang/:page', '/e%2Fn/%61dmin'],
    ['/:lang/admin', '/*', '/e%2Fn/admin'],
    ['/a%2Fb', '/:x/y', '/a%2Fb/y'],
    // a literal route written in another letter case
    ['/admin', '/Admin/panel', '/Admin/panel'],
    ['/admin', '/ADMIN/*rest', '/ADMIN/x'],
    ['/Admin', '/admin/panel', '/admin/panel'],
    // no leading slash: the router does not need one
    ['/admin', '/:section/report', 'admin/report'],
    ['/admin', '/*', 'admin'],
    // wildcards and stray slashes in the prefix
    ['/admin/*', '/admin/x', '/admin/x'],
    ['/admin/*', '/admin', '/admin'],
    ['*', '/anything', '/anything'],
    ['/admin//', '/admin/x', '/admin/x'],
  ]
  for (const [prefix, route, url] of guarded) {
    it(`use('${prefix}') guards ${url} served by ${route}`, async () => {
      expect(await status(prefix, route, url)).toBe(401)
    })
  }

  const open: [prefix: string, route: string, url: string][] = [
    ['/admin', '/:section/x', '/public/x'],
    ['/admin', '/:section', '/administrator'],
    ['/admin', '/*', '/public/admin'],
    ['/admin', '/*', '/public/x%20y'],
    ['/admin', '/public/*rest', '/public/a%20b/admin'],
    ['/admin/users', '/admin/:b', '/admin/other'],
    ['/users/:id(\\d+)', '/users/:key', '/users/abc'],
    ['/:lang?/admin', '/:a/:b', '/en/other'],
    ['/users/:id?', '/*', '/usersx'],
    ['/admin', '/*', '/x#/admin'],
    ['/admin', '/Admin2/panel', '/Admin2/panel'],
    ['/:lang/admin', '/:lang/:page', '/e%2Fn/other'],
    // a constraint also rules out literal route segments
    ['/users/:id(\\d+)', '/users/me', '/users/me'],
    ['/users/:id(\\d+)', '/users/me/*rest', '/users/me/a%20b'],
    ['/:tenant/admin', '/acme/*rest', '/acme/other'],
    ['/users/:id', '/users', '/users'],
  ]
  for (const [prefix, route, url] of open) {
    it(`use('${prefix}') does not touch ${url} served by ${route}`, async () => {
      expect(await status(prefix, route, url)).toBe(200)
    })
  }

  it('covers mounted routers, scopes and before/after filters', async () => {
    const calls: string[] = []
    const log = (name: string): IngeniumMiddleware => async (_ctx, next) => {
      calls.push(name)
      await next()
    }
    const app = new IngeniumApp()
    const router = new Router()
    router.use(log('router'))
    app.use('/admin', router)
    app.scope('/admin', (s) => { s.use(log('scope')) })
    app.before('/admin/*', () => { calls.push('before') })
    app.after('/admin', () => { calls.push('after') })
    app.get('/:section/x', () => { calls.push('handler') })

    await app.inject({ url: '/admin/x' })
    expect(calls).toEqual(['router', 'scope', 'before', 'handler', 'after'])
    calls.length = 0
    await app.inject({ url: '/public/x' })
    expect(calls).toEqual(['handler'])
  })

  it('an optional prefix reaches every kind of registration, once per request', async () => {
    const calls: string[] = []
    const log = (name: string): IngeniumMiddleware => async (_ctx, next) => { calls.push(name); await next() }
    const app = new IngeniumApp()
    const router = new Router()
    router.use(log('router'))
    router.get('/', () => 'ok')
    app.use('/r/:year?', log('use'))
    app.use('/r/:year?', router)
    app.before('/r/:year?', () => { calls.push('before') })
    app.after('/r/:year?', () => { calls.push('after') })
    app.scope('/r/:year?', (s) => { s.use(log('scope')) })
    app.get('/:any/:x/:y', () => 'dynamic')
    for (const url of ['/r', '/r/2024', '/r/2024/x', '/r/a/b/c/no-route', '/%72']) {
      calls.length = 0
      await app.inject({ url })
      expect(calls, url).toEqual(['use', 'router', 'before', 'scope', 'after'])
    }
    calls.length = 0
    await app.inject({ url: '/q' })
    expect(calls).toEqual([])
  })

  it('throws for a prefix that could never match instead of ignoring it', () => {
    for (const prefix of ['/admin*', '/ad*min/x', '/ab?', '/users/:id*', '/users/:id(\\d+)*']) {
      expect(() => new IngeniumApp().use(prefix, deny), prefix).toThrow(/would never match/)
      expect(() => new Router().use(prefix, new Router()), prefix).toThrow(/would never match/)
      expect(() => new IngeniumApp().scope(prefix, (s) => { s.use(deny) }), prefix).toThrow(/would never match/)
    }
    for (const prefix of ['*', '/*', '/admin/*', '/admin/*rest', '/u/:id?', '/u/:id(a*b?)', '/u/:id(\\d+)?']) {
      expect(() => new IngeniumApp().use(prefix, deny), prefix).not.toThrow()
    }
  })

  it("before('/admin*') keeps working", async () => {
    const app = new IngeniumApp()
    app.before('/admin*', (ctx) => ctx.text('denied', 401))
    app.get('/admin/x', () => 'secret')
    expect((await app.inject({ url: '/admin/x' })).status).toBe(401)
  })

  it('runs global and scoped middleware in registration order', async () => {
    const app = new IngeniumApp()
    const calls: string[] = []
    const log = (name: string): IngeniumMiddleware => async (_ctx, next) => { calls.push(name); await next() }
    app.use(log('global-1'))
    app.use('/admin', log('admin'))
    app.use(log('global-2'))
    app.get('/admin/x', () => 'ok')
    app.get('/:a/y', () => 'ok')
    for (const url of ['/admin/x', '/admin/y', '/admin/none']) {
      calls.length = 0
      await app.inject({ url })
      expect(calls, url).toEqual(['global-1', 'admin', 'global-2'])
    }
  })

  it('keeps that order across nested routers, scopes, filters and runtime path checks', async () => {
    const calls: string[] = []
    const log = (name: string): IngeniumMiddleware => async (_ctx, next) => { calls.push(name); await next() }
    const app = new IngeniumApp()
    app.get('/early/:x', () => 'ok') // middleware registered later still applies
    const outer = new Router()
    const inner = new Router()
    app.use('/a', log('1 scoped'))
    app.use(log('2 global'))
    outer.use(log('3 outer'))
    inner.use(log('4 inner'))
    outer.use('/b', inner)
    outer.use(log('5 outer'))
    app.use('/a', outer)
    app.before('/a', () => { calls.push('6 before') })
    app.use(log('7 global'))
    app.scope('/a', (s) => {
      s.use(log('8 scope'))
      s.scope('/b', (s2) => { s2.use(log('9 scope')) })
    })
    inner.get('/literal', () => 'ok')
    app.get('/:p/:q/dynamic', () => 'ok')

    const all = ['1 scoped', '2 global', '3 outer', '4 inner', '5 outer', '6 before', '7 global', '8 scope', '9 scope']
    for (const url of ['/a/b/literal', '/a/b/dynamic', '/%61/b/dynamic', '/a/b/no-route']) {
      calls.length = 0
      await app.inject({ url })
      expect(calls, url).toEqual(all)
    }
    calls.length = 0
    await app.inject({ url: '/early/1' })
    expect(calls).toEqual(['2 global', '7 global'])
  })

  it('a miss leaves no status behind for middleware that writes after next()', async () => {
    const app = new IngeniumApp()
    const seen: number[] = []
    app.use(async (ctx, next) => {
      await next()
      seen.push(ctx._statusCode)
      if (ctx.path === '/spa') ctx.html('<p>')
    })
    expect((await app.inject({ url: '/spa' })).status).toBe(200)
    expect((await app.inject({ url: '/other' })).status).toBe(404)
    expect(seen).toEqual([200, 200])
  })

  it('keeps registration order and picks the right chain per request', async () => {
    const app = new IngeniumApp()
    const calls: string[] = []
    for (const prefix of ['/a', '/a/b', '/c']) {
      app.use(prefix, async (_ctx, next) => { calls.push(prefix); await next() })
    }
    app.get('/*', () => 'ok')
    const run = async (url: string): Promise<string[]> => {
      calls.length = 0
      await app.inject({ url })
      return [...calls]
    }
    for (let i = 0; i < 2; i++) {
      expect(await run('/a/b/x')).toEqual(['/a', '/a/b'])
      expect(await run('/a/x')).toEqual(['/a'])
      expect(await run('/c/x')).toEqual(['/c'])
      expect(await run('/x')).toEqual([])
    }
  })
})

describe('security: scoped middleware in front of static files', () => {
  it('guards files on the no-route fallback for every spelling', async () => {
    const root = mkdtempSync(join(tmpdir(), 'ingenium-scope-'))
    try {
      mkdirSync(join(root, 'admin'))
      mkdirSync(join(root, 'public'))
      writeFileSync(join(root, 'admin', 'x.txt'), 'secret')
      writeFileSync(join(root, 'public', 'y.txt'), 'open')
      const app = new IngeniumApp()
      app.use('/admin', deny)
      app.use(staticMiddleware(root))
      for (const url of [
        '/admin/x.txt',
        '/%61dmin/x.txt',
        '/public/../admin/x.txt',
        '/public/%2e%2e/admin/x.txt',
        '//admin/x.txt',
        '/ADMIN/x.txt', // same file on macOS and Windows
      ]) {
        const res = await app.inject({ url })
        expect(res.body, url).not.toContain('secret')
      }
      expect((await app.inject({ url: '/public/y.txt' })).body).toBe('open')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
