/** Param names and constraint syntax that used to resolve wrongly. */
import { describe, it, expect } from 'vitest'
import { IngeniumApp } from '../src/app.ts'

describe('wildcards with a different name per method', () => {
  it('each handler sees its own name', async () => {
    const app = new IngeniumApp()
    app.get('/:t/f/*path', (ctx) => ctx.params)
    app.put('/:t/f/*key', (ctx) => ctx.params)
    app.delete('/:t/f/*', (ctx) => ctx.params)
    const params = async (method: 'GET' | 'PUT' | 'DELETE'): Promise<unknown> =>
      (await app.inject({ method, url: '/a/f/b/c' })).json()
    expect(await params('GET')).toEqual({ t: 'a', path: 'b/c' })
    expect(await params('PUT')).toEqual({ t: 'a', key: 'b/c' })
    expect(await params('DELETE')).toEqual({ t: 'a', wildcard: 'b/c' })
  })
})

describe('constraints that contain a slash', () => {
  it(':file([^/]+) is one segment and blocks an encoded slash', async () => {
    const app = new IngeniumApp()
    app.get('/f/:file([^/]+)/raw', (ctx) => ctx.params)
    expect((await app.inject({ url: '/f/a.txt/raw' })).json()).toEqual({ file: 'a.txt' })
    expect((await app.inject({ url: '/f/..%2Fa.txt/raw' })).status).toBe(404)
  })

  it('escapes, classes and nested groups do not end the group early', async () => {
    const app = new IngeniumApp()
    app.get('/g/:v((?:a|b)[)/]\\))', (ctx) => ctx.params)
    expect((await app.inject({ url: '/g/a))' })).json()).toEqual({ v: 'a))' })
  })

  it('a parenthesis in a literal segment stays literal', async () => {
    const app = new IngeniumApp()
    app.get('/a(b/c)d', () => 'ok')
    expect((await app.inject({ url: '/a(b/c)d' })).body).toBe('ok')
  })
})
