import { describe, expect, it } from 'vitest'
import { ingenium, Router } from '../src/index.ts'
import { RouterTrie, expandOptionalParams } from '../src/router/trie.ts'
import type { ComposedHandler } from '../src/middleware/types.ts'

type App = ReturnType<typeof ingenium>
const get = async (app: App, url: string, method: 'GET' | 'POST' | 'HEAD' | 'DELETE' = 'GET') => {
  const res = await app.inject({ method, url })
  return { status: res.status, body: String(res.body), allow: res.headers['allow'] }
}

describe('a static dead end falls back to the param sibling', () => {
  it('serves /users/me/y from /users/:id/y next to /users/me/x', async () => {
    const app = ingenium()
    app.get('/users/me/x', () => 'me-x')
    app.get('/users/:id/y', (ctx) => `y:${ctx.params.id}`)
    expect((await get(app, '/users/me/x')).body).toBe('me-x')
    expect((await get(app, '/users/me/y')).body).toBe('y:me')
    expect((await get(app, '/users/me/z')).status).toBe(404)
  })

  it('tries branches in order static, param, wildcard at every level and drops stale params', async () => {
    const app = ingenium()
    app.get('/a/b/c/d', () => 'static')
    app.get('/a/:p/c/e', (ctx) => JSON.stringify(ctx.params))
    app.get('/a/:p/:q/f', (ctx) => JSON.stringify(ctx.params))
    app.get('/a/*rest', (ctx) => JSON.stringify(ctx.params))
    expect((await get(app, '/a/b/c/d')).body).toBe('static')
    expect((await get(app, '/a/b/c/e')).body).toBe('{"p":"b"}')
    expect((await get(app, '/a/b/c/f')).body).toBe('{"p":"b","q":"c"}')
    expect((await get(app, '/a/b/c/g')).body).toBe('{"rest":"b/c/g"}')
  })

  it('a failed constraint still reaches the wildcard', async () => {
    const app = ingenium()
    app.get('/f/:id(\\d+)', (ctx) => `id:${ctx.params.id}`)
    app.get('/f/*rest', (ctx) => `rest:${ctx.params.rest}`)
    expect((await get(app, '/f/12')).body).toBe('id:12')
    expect((await get(app, '/f/x')).body).toBe('rest:x')
    expect((await get(app, '/f/12/x')).body).toBe('rest:12/x')
  })

  it('falls back when the specific route lacks the method, and Allow lists every route', async () => {
    const app = ingenium()
    app.get('/users/me', () => 'me')
    app.post('/users/:id', (ctx) => `post:${ctx.params.id}`)
    expect((await get(app, '/users/me', 'POST')).body).toBe('post:me')
    const miss = await get(app, '/users/me', 'DELETE')
    expect(miss.status).toBe(405)
    expect(String(miss.allow).split(', ').sort()).toEqual(['GET', 'HEAD', 'POST'])
  })

  it('a guard on the static prefix also covers requests that fall back past it', async () => {
    const app = ingenium()
    app.use('/users/me', async (ctx) => { ctx.status(401).text('no') })
    app.get('/users/me/x', () => 'me-x')
    app.get('/users/:id/y', () => 'y')
    expect((await get(app, '/users/me/y')).status).toBe(401)
    expect((await get(app, '/users/%6de/y')).status).toBe(401)
    expect((await get(app, '/users/7/y')).body).toBe('y')
  })

  it('stays bounded when every level is ambiguous', () => {
    const trie = new RouterTrie()
    const h = (() => {}) as unknown as ComposedHandler
    // Two children per level, 10 levels: at most 2^11 nodes, whatever the path.
    for (let mask = 0; mask < 1024; mask++) {
      const path = Array.from({ length: 10 }, (_, d) => (mask & (1 << d) ? '/a' : `/:p${d}`)).join('')
      trie.insert(path + '/end').handlers.GET = h
    }
    const t = performance.now()
    expect(trie.find('GET', '/a'.repeat(10) + '/nope')).toEqual({ kind: 'not-found' })
    expect(trie.find('GET', '/a'.repeat(5000))).toEqual({ kind: 'not-found' })
    expect(performance.now() - t).toBeLessThan(500)
  })
})

describe('optional params', () => {
  it('/users/:id? serves both /users and /users/42', async () => {
    const app = ingenium()
    app.get('/users/:id?', (ctx) => JSON.stringify([ctx.params.id ?? 'list', 'id' in ctx.params]))
    expect((await get(app, '/users')).body).toBe('["list",false]')
    expect((await get(app, '/users/')).body).toBe('["list",false]')
    expect((await get(app, '/users/42')).body).toBe('["42",true]')
    expect((await get(app, '/users', 'HEAD')).status).toBe(200)
    expect((await get(app, '/users/1/2')).status).toBe(404)
  })

  it.each([[true], [false]])('never replaces an explicit route (explicit first: %s)', async (first) => {
    const app = ingenium()
    if (first) app.get('/users', () => 'explicit')
    app.get('/users/:id?', () => 'optional')
    if (!first) app.get('/users', () => 'explicit')
    expect((await get(app, '/users')).body).toBe('explicit')
    expect((await get(app, '/users/1')).body).toBe('optional')
  })

  it('works at the root, with constraints, in the middle, and in mounted routers', async () => {
    const app = ingenium()
    app.get('/:lang(en|de)?', (ctx) => `home:${ctx.params.lang ?? '-'}`)
    app.get('/d/:v(\\d+)?/end', (ctx) => `end:${ctx.params.v ?? '-'}`)
    const r = Router()
    r.get('/:id?', (ctx) => `r:${ctx.params.id ?? '-'}`)
    app.use('/m', r)
    expect((await get(app, '/')).body).toBe('home:-')
    expect((await get(app, '/de')).body).toBe('home:de')
    expect((await get(app, '/fr')).status).toBe(404)
    expect((await get(app, '/d/end')).body).toBe('end:-')
    expect((await get(app, '/d/3/end')).body).toBe('end:3')
    expect((await get(app, '/m')).body).toBe('r:-')
    expect((await get(app, '/m/9')).body).toBe('r:9')
  })

  it('runs inline and scoped middleware on the short form too', async () => {
    const app = ingenium()
    app.use('/admin', async (ctx) => { ctx.status(401).text('no') })
    app.get('/admin/:id?', () => 'secret')
    app.get('/x/:id?', async (ctx, next) => { ctx.set('x-inline', '1'); await next() }, () => 'ok')
    expect((await get(app, '/admin')).status).toBe(401)
    expect((await app.inject({ method: 'GET', url: '/x' })).headers['x-inline']).toBe('1')
  })

  it('expands runs from the right and rejects an ambiguous pattern', () => {
    expect(expandOptionalParams('/a/:id')).toEqual(['/a/:id'])
    expect(expandOptionalParams('/a/:y?/:m?')).toEqual(['/a/:y?/:m?', '/a/:y?', '/a'])
    expect(expandOptionalParams('/:a?/s/:b?')).toEqual(['/:a?/s/:b?', '/s/:b?', '/:a?/s', '/s'])
    const app = ingenium()
    app.get('/:a?/:b', () => 'x')
    expect(() => app.compose()).toThrow(/cannot be followed by the required param ':b'/)
  })
})
