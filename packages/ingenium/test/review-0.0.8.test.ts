import { describe, it, expect } from 'vitest'
import vm from 'node:vm'
import { z } from 'zod/v4'
import { ingenium, defineRoute } from '../src/index.ts'
import { createClient } from '../src/client/index.ts'
import { buildPath, splitPattern as clientSplit } from '../src/client/path.ts'
import { splitPattern as routerSplit } from '../src/router/trie.ts'
import { respondJsonWithEtag } from '../src/negotiation/json-etag.ts'
import { flattenRouter } from '../src/router/router.ts'
import type { StandardSchemaV1 } from '../src/schema/standard.ts'

/**
 * What an independent review of 0.0.8 reproduced before the release. Each
 * test failed on the code as it stood then.
 */

const User = z.object({ id: z.number(), name: z.string() })
const Problem = z.object({ title: z.string() })
const row = { id: 1, name: 'ada', passwordHash: 'SECRET' }

describe('response map keys', () => {
  it('enforces a map that also has the OpenAPI key `default`', async () => {
    // A key that is not a status used to turn the whole map into "a plain JSON
    // Schema": nothing was checked and the handler was still typed against it.
    const app = ingenium()
    app.get('/ok', { response: { 200: User, default: Problem } }, (ctx) => ctx.json(row))
    app.get('/created', { response: { 200: User, default: Problem } }, (ctx) => ctx.json({ title: 't', x: 1 }, 201))
    app.get('/error', { response: { 200: User, default: Problem } }, (ctx) => ctx.json({ title: 'gone', internal: 1 }, 404))
    app.get('/bad', { response: { 200: User, default: Problem } }, (ctx) => ctx.json(row, 404))
    expect((await app.inject({ url: '/ok' })).body).toBe('{"id":1,"name":"ada"}')
    expect((await app.inject({ url: '/created' })).json()).toEqual({ title: 't' })
    expect((await app.inject({ url: '/error' })).json()).toEqual({ title: 'gone' })
    const bad = await app.inject({ url: '/bad' })
    expect(bad.status).toBe(500)
    expect(bad.body).not.toContain('SECRET')
  })

  it('refuses a key that is neither a status nor `default`', () => {
    const app = ingenium()
    for (const response of [{ 200: User, succes: Problem }, { '20': User }, { ok: User }]) {
      expect(() => app.get('/x', { response }, () => undefined)).toThrow(/is not a status code/)
    }
    expect(flattenRouter(app.routerJournal).routes).toHaveLength(0)
    // Documentation-only maps and schemas are still free-form.
    expect(() => app.get('/doc', { response: { type: 'object', default: {} } }, () => ({}))).not.toThrow()
  })

  it('documents `default` as a response of its own', () => {
    const app = ingenium()
    app.get('/x', { response: { 200: User, default: Problem } }, () => ({ id: 1, name: 'a' }))
    expect(Object.keys(app.routeDescriptors.get('GET /x')!.responses!)).toEqual(['200', 'default'])
  })
})

describe('other ways a handler can answer', () => {
  it('checks ctx.halt() with a JSON body', async () => {
    const app = ingenium()
    app.get('/halt', { response: User }, (ctx) => ctx.halt(200, row))
    app.get('/halt-unlisted', { response: { 200: User } }, (ctx) => ctx.halt(201, row))
    app.get('/halt-bad', { response: User }, (ctx) => ctx.halt(200, { id: 'x' }))
    app.get('/halt-error', { response: User }, (ctx) => ctx.halt(403, { error: 'no' }))
    expect((await app.inject({ url: '/halt' })).json()).toEqual({ id: 1, name: 'ada' })
    for (const url of ['/halt-unlisted', '/halt-bad']) {
      const res = await app.inject({ url })
      expect(res.status, url).toBe(500)
      expect(res.body, url).not.toContain('SECRET')
    }
    const denied = await app.inject({ url: '/halt-error' })
    expect(denied.status).toBe(403)
    expect(denied.json()).toEqual({ error: 'no' })
  })

  it('notices a success status set after the body was written as an error', async () => {
    const app = ingenium()
    app.get('/late-success', { response: User }, (ctx) => {
      ctx.json(row, 400)
      ctx.status(200)
    })
    app.get('/late-other-success', { response: { 200: User, 201: Problem } }, (ctx) => {
      ctx.json(row)
      ctx.status(201)
    })
    // Not a leak: the body was checked, or the final status needs no check.
    app.get('/late-error', { response: User }, (ctx) => {
      ctx.json(row)
      ctx.status(404)
    })
    app.get('/same-schema', { response: { '2XX': User } }, (ctx) => {
      ctx.json(row)
      ctx.status(202)
    })
    for (const url of ['/late-success', '/late-other-success']) {
      const res = await app.inject({ url })
      expect(res.status, url).toBe(500)
      expect(res.body, url).not.toContain('SECRET')
    }
    const late = await app.inject({ url: '/late-error' })
    expect([late.status, late.body]).toEqual([404, '{"id":1,"name":"ada"}'])
    const same = await app.inject({ url: '/same-schema' })
    expect([same.status, same.body]).toEqual([202, '{"id":1,"name":"ada"}'])
    // The judged status does not carry over to the next request on the context.
    const again = await app.inject({ url: '/same-schema' })
    expect(again.status).toBe(202)
  })

  it('checks the exported respondJsonWithEtag() called directly', async () => {
    const app = ingenium()
    app.get('/x', { response: User }, (ctx) => respondJsonWithEtag(ctx, row))
    expect((await app.inject({ url: '/x' })).body).toBe('{"id":1,"name":"ada"}')
  })
})

describe('validators that answer later', () => {
  const app = ingenium()
  let ran = 0
  const handler = (): unknown => {
    ran++
    return {}
  }

  it('reads a promise from another realm as a promise', async () => {
    // `instanceof Promise` is false for it, and the issues were ignored.
    const foreign = vm.runInNewContext('(() => Promise.resolve({ issues: [{ message: "no", path: ["id"] }] }))') as () => never
    const schema: StandardSchemaV1 = { '~standard': { version: 1, vendor: 'x', validate: foreign } }
    app.get('/realm/:id', { params: schema }, handler)
    app.post('/realm-body', { body: schema }, handler)
    ran = 0
    expect((await app.inject({ url: '/realm/1' })).status).toBe(422)
    expect((await app.inject({ method: 'POST', url: '/realm-body', body: {} })).status).toBe(422)
    expect(ran).toBe(0)
  })

  it('waits for an async parse() and turns its rejection into a 422', async () => {
    const strict = {
      parse: async (input: unknown): Promise<{ id: string }> => {
        const id = (input as { id?: string }).id
        if (id !== 'ok') throw new Error('id must be ok')
        return { id }
      },
    }
    app.get('/async/:id', { params: strict }, (ctx) => ({ valid: ctx.valid.params }))
    app.post('/async-body', { body: strict }, (ctx) => ({ valid: ctx.valid.body }))
    expect((await app.inject({ url: '/async/ok' })).json()).toEqual({ valid: { id: 'ok' } })
    const bad = await app.inject({ url: '/async/nope' })
    expect(bad.status).toBe(422)
    expect(bad.json<{ fields: Record<string, string> }>().fields).toEqual({ _: 'id must be ok' })
    expect((await app.inject({ method: 'POST', url: '/async-body', body: { id: 'ok' } })).json()).toEqual({ valid: { id: 'ok' } })
    expect((await app.inject({ method: 'POST', url: '/async-body', body: { id: 'x' } })).status).toBe(422)
  })
})

describe('contracts', () => {
  it('runs the contract schema even when the app has a declarator of that name', async () => {
    const contract = defineRoute('POST', '/users', { body: z.object({ name: z.string() }) })
    const app = ingenium()
    app.declare('body', () => (_ctx, next) => next())
    app.implement(contract, (ctx) => ({ name: ctx.valid.body.name }))
    expect((await app.inject({ method: 'POST', url: '/users', body: { name: 1 } })).status).toBe(422)
    expect((await app.inject({ method: 'POST', url: '/users', body: { name: 'a' } })).json()).toEqual({ name: 'a' })
    // The contract object itself is left as it was.
    expect(Object.getOwnPropertySymbols(contract.schema)).toEqual([])
  })
})

describe('typed client', () => {
  it('splits patterns exactly as the router does', () => {
    const patterns = [
      '/tags/:tag([(a-z]+)/purge', '/f/:file([^/]+)/raw', '/a/:x(\\(y)/b', '/a/:x((a|b)/c)/d', '/a/:x([)]+)/b',
      '/a/:x(\\[/)/b', '/plain/(text)/x', '/a/:x(unbalanced/b', '/', '', 'no/slash', '/trailing/', '/a//b',
      '/a/:x([\\]/]+)/b', '/a/:x(a)/:y(b/c)/z', '/*rest', '/a/:x?/b',
    ]
    for (const pattern of patterns) {
      expect(clientSplit(pattern).filter((s) => s.length > 0), pattern).toEqual(
        routerSplit(pattern).filter((s) => s.length > 0),
      )
    }
  })

  it('builds the path of the route the contract names', () => {
    // Was sent as `/tags/x`, which another route serves.
    expect(buildPath('/tags/:tag([(a-z]+)/purge', { tag: 'x' })).toBe('/tags/x/purge')
    expect(buildPath('/a/:x([)]+)/b', { x: ')' })).toBe('/a/)/b')
    expect(buildPath('/a/:x((a|b)/c)/d', { x: 'a' })).toBe('/a/a/d')
    expect(() => buildPath('/f/:name([a-z]+).json', { name: 'a' })).toThrow(/last thing in its segment/)
  })

  it('refuses a base URL that would swallow the path', () => {
    const c = { x: defineRoute('GET', '/x') }
    for (const baseUrl of ['http://h/api?key=1', 'http://h/#frag', '/api?x']) {
      expect(() => createClient(c, { baseUrl })).toThrow(/query string or a fragment/)
    }
  })
})

describe('context', () => {
  it('refuses a header value that Node cannot send, while the handler still runs', async () => {
    const app = ingenium()
    const seen: unknown[] = []
    app.hooks.onError((err) => void seen.push((err as { code?: string }).code))
    app.get('/x', (ctx) => {
      ctx.set('x-name', 'Zoë ✓')
      return {}
    })
    app.get('/latin1', (ctx) => {
      ctx.set('x-name', 'Zoë')
      return {}
    })
    const res = await app.inject({ url: '/x' })
    expect(res.status).toBe(500)
    expect(seen).toEqual(['HEADER_INJECTION'])
    expect((await app.inject({ url: '/latin1' })).headers['x-name']).toBe('Zoë')
  })

  it('lets an app keep using `written` as a name of its own', async () => {
    const app = ingenium()
    app.get('/x', (ctx) => {
      ;(ctx as { written: unknown }).written = 'mine'
      return { written: (ctx as { written: unknown }).written }
    })
    expect((await app.inject({ url: '/x' })).json()).toEqual({ written: 'mine' })
    // The next request gets a clean context.
    app.get('/y', (ctx) => ({ written: ctx.written }))
    expect((await app.inject({ url: '/y' })).json()).toEqual({ written: false })
  })
})
