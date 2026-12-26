import { describe, it, expect, expectTypeOf } from 'vitest'
import { Readable } from 'node:stream'
import { z } from 'zod/v4'
import { ingenium, IngeniumNotFoundError, type IngeniumMiddleware } from '../src/index.ts'
import { IngeniumContext } from '../src/context/context.ts'
import { flattenRouter } from '../src/router/router.ts'
import { generateOpenApi } from '../src/openapi/generate.ts'
import { reflectReturn, reflectsAsJson } from '../src/response/reflect.ts'
import type { StandardSchemaV1 } from '../src/schema/standard.ts'

/**
 * A route's `params` / `query` / `body` / `response` options: validated
 * before the handler, typed on `ctx.valid`, written into the OpenAPI document,
 * and enforced on the JSON the handler sends.
 */

const User = z.object({ id: z.number(), name: z.string() })
const NewUser = z.object({ name: z.string().min(1), age: z.number().int().optional() })
const row = { id: 1, name: 'ada', passwordHash: 'x'.repeat(8) }

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

describe('input validation', () => {
  it('validates params, query and body and exposes the outputs on ctx.valid', async () => {
    const app = ingenium()
    app.post(
      '/orgs/:org/users',
      {
        params: z.object({ org: z.coerce.number() }),
        query: z.object({ notify: z.enum(['yes', 'no']).default('no') }),
        body: NewUser,
      },
      (ctx) => {
        expectTypeOf(ctx.valid.params).toEqualTypeOf<{ org: number }>()
        expectTypeOf(ctx.valid.query).toEqualTypeOf<{ notify: 'yes' | 'no' }>()
        expectTypeOf(ctx.valid.body).toEqualTypeOf<{ name: string; age?: number | undefined }>()
        // The raw strings stay where they were.
        expectTypeOf(ctx.params.org).toEqualTypeOf<string>()
        return { valid: ctx.valid, raw: ctx.params.org }
      },
    )
    const res = await app.inject({ method: 'POST', url: '/orgs/7/users', body: { name: 'ada' } })
    expect(res.status).toBe(200)
    expect(res.json()).toEqual({
      valid: { params: { org: 7 }, query: { notify: 'no' }, body: { name: 'ada' } },
      raw: '7',
    })
  })

  it.each([
    ['body', { method: 'POST' as const, url: '/orgs/7/users', body: { name: '' } }, 'name'],
    ['query', { method: 'POST' as const, url: '/orgs/7/users?notify=maybe', body: { name: 'a' } }, 'notify'],
    ['params', { method: 'POST' as const, url: '/orgs/x/users', body: { name: 'a' } }, 'org'],
  ])('answers 422 with the field when the %s is invalid, without running the handler', async (_slot, req, field) => {
    let ran = false
    const app = ingenium()
    app.post(
      '/orgs/:org/users',
      {
        params: z.object({ org: z.coerce.number() }),
        query: z.object({ notify: z.enum(['yes', 'no']).default('no') }),
        body: NewUser,
      },
      () => {
        ran = true
        return {}
      },
    )
    const res = await app.inject(req)
    expect(res.status).toBe(422)
    expect(Object.keys(res.json<{ fields: Record<string, string> }>().fields)).toEqual([field])
    expect(ran).toBe(false)
  })

  it('runs after the route middleware, so a guard answers before the body is looked at', async () => {
    const guard: IngeniumMiddleware = (ctx) => ctx.json({ error: 'no' }, 401)
    const app = ingenium()
    app.declare('auth', () => guard)
    app.post('/a', { auth: true, body: NewUser }, () => ({}))
    app.post('/b', { body: NewUser }, guard, () => ({}))
    for (const url of ['/a', '/b']) {
      const res = await app.inject({ method: 'POST', url, body: { name: 42 } })
      expect(res.status, url).toBe(401)
    }
  })

  it('ctx.written tells middleware whether something answered', async () => {
    const seen: boolean[] = []
    const app = ingenium()
    app.use(async (ctx, next) => {
      seen.push(ctx.written)
      await next()
      seen.push(ctx.written)
    })
    app.get('/x', (ctx) => ctx.json({}))
    await app.inject({ url: '/x' })
    await app.inject({ url: '/x' })
    expect(seen).toEqual([false, true, false, true])
  })

  it('leaves ctx.valid empty and frozen on routes without schemas', async () => {
    const app = ingenium()
    app.get('/plain', (ctx) => {
      expect(Object.isFrozen(ctx.valid)).toBe(true)
      return { valid: ctx.valid }
    })
    const res = await app.inject({ url: '/plain' })
    expect(res.json()).toEqual({ valid: {} })
  })

  it('does not carry ctx.valid from one request to the next on a pooled context', async () => {
    const app = ingenium()
    app.post('/with', { body: NewUser }, (ctx) => ctx.valid.body)
    app.get('/without', (ctx) => ({ body: ctx.valid.body ?? null }))
    await app.inject({ method: 'POST', url: '/with', body: { name: 'ada' } })
    const res = await app.inject({ url: '/without' })
    expect(res.json()).toEqual({ body: null })
  })

  it('rejects a plain JSON Schema in an input slot at registration', () => {
    const app = ingenium()
    for (const key of ['params', 'query', 'body'] as const) {
      expect(() => app.post('/x', { [key]: { type: 'object' } }, () => ({}))).toThrow(
        new RegExp(`\\{ ${key}: \\.\\.\\. \\}.*expected a validator`),
      )
    }
    expect(() => app.get('/x', { filterResponse: 'no' as never }, () => ({}))).toThrow(/expected a boolean/)
    // Nothing was registered or described for the rejected routes.
    expect(flattenRouter(app.routerJournal).routes).toHaveLength(0)
    expect(app.routeDescriptors.size).toBe(0)
  })

  it('lets a declarator named like a schema key keep the name', async () => {
    const seen: unknown[] = []
    const app = ingenium()
    app.declare('body', (opts: unknown) => {
      seen.push(opts)
      return (_ctx, next) => next()
    })
    app.post('/x', { body: 'raw' }, (ctx) => ({ valid: ctx.valid }))
    const res = await app.inject({ method: 'POST', url: '/x', body: { anything: 1 } })
    expect(seen).toEqual(['raw'])
    expect(res.json()).toEqual({ valid: {} })
  })

  it('keeps the original handler on a route whose options carry no schema', () => {
    const handler = (): unknown => ({})
    const app = ingenium()
    app.get('/a', { tags: ['x'], response: { type: 'object' } }, handler)
    app.get('/b', { response: User, filterResponse: false }, handler)
    const routes = flattenRouter(app.routerJournal).routes
    expect(routes.map((r) => r.handler === handler)).toEqual([true, true])
  })
})

describe('response filtering', () => {
  it('sends the validator output, so a field the schema does not list never leaves', async () => {
    const app = ingenium()
    app.get('/returned', { response: User }, () => row as { id: number; name: string })
    app.get('/json', { response: User }, (ctx) => ctx.json(row))
    app.get('/json-status', { response: User }, (ctx) => ctx.json(row, 200))
    app.get('/etag', { response: User }, (ctx) => ctx.jsonWithEtag(row))
    app.get('/async', { response: User }, async (ctx) => {
      await sleep(1)
      ctx.json(row)
    })
    for (const url of ['/returned', '/json', '/json-status', '/etag', '/async']) {
      const res = await app.inject({ url })
      expect(res.status, url).toBe(200)
      expect(res.body, url).toBe('{"id":1,"name":"ada"}')
    }
  })

  it('withholds a body that does not match, and tells the client nothing about it', async () => {
    const errors: unknown[] = []
    const app = ingenium()
    app.hooks.onError((err) => void errors.push(err))
    app.get('/returned', { response: User }, () => ({ id: 'one', name: 'ada' }) as never)
    app.get('/json', { response: User }, (ctx) => ctx.json({ id: 'one', name: 'ada', passwordHash: 'x' }))
    for (const url of ['/returned', '/json']) {
      const res = await app.inject({ url })
      expect(res.status, url).toBe(500)
      expect(res.json(), url).toEqual({
        error: 'Response did not match the route schema',
        code: 'RESPONSE_VALIDATION_FAILED',
      })
      expect(res.body).not.toContain('passwordHash')
    }
    // The detail is there for the server's own logging.
    expect(errors).toHaveLength(2)
    expect(Object.keys((errors[0] as { issues: Record<string, string> }).issues)).toEqual(['id'])
  })

  it('checks each status against its own entry', async () => {
    const Problem = z.object({ title: z.string() })
    const app = ingenium()
    const opts = { response: { 201: User, 404: Problem } }
    app.post('/created', opts, (ctx) => ctx.json(row, 201))
    app.post('/created-returned', opts, (ctx) => {
      ctx.status(201)
      return row
    })
    app.post('/unlisted-success', opts, (ctx) => ctx.json(row, 200))
    app.post('/listed-error', opts, (ctx) => ctx.json({ title: 'gone', internal: 1 }, 404))
    app.post('/unlisted-error', opts, (ctx) => ctx.json({ anything: true }, 409))
    app.post('/thrown', opts, () => {
      throw new IngeniumNotFoundError()
    })

    expect((await app.inject({ method: 'POST', url: '/created' })).body).toBe('{"id":1,"name":"ada"}')
    expect((await app.inject({ method: 'POST', url: '/created-returned' })).body).toBe('{"id":1,"name":"ada"}')

    // 200 is a success the map does not list: sending it unchecked is the leak.
    const unlisted = await app.inject({ method: 'POST', url: '/unlisted-success' })
    expect(unlisted.status).toBe(500)
    expect(unlisted.body).not.toContain('passwordHash')

    expect((await app.inject({ method: 'POST', url: '/listed-error' })).json()).toEqual({ title: 'gone' })
    expect((await app.inject({ method: 'POST', url: '/unlisted-error' })).json()).toEqual({ anything: true })

    // The framework's own 404 body is not the route's `Problem`, and must
    // still arrive: the filter is gone before the error boundary writes.
    const thrown = await app.inject({ method: 'POST', url: '/thrown' })
    expect(thrown.status).toBe(404)
    expect(thrown.json<{ code: string }>().code).toBe('NOT_FOUND')
  })

  it('matches a status class entry such as 2XX', async () => {
    const app = ingenium()
    app.post('/x', { response: { '2XX': User } }, (ctx) => ctx.json(row, 202))
    expect((await app.inject({ method: 'POST', url: '/x' })).body).toBe('{"id":1,"name":"ada"}')
  })

  it('does not hold error handlers to the route schema', async () => {
    const app = ingenium()
    app.onError((_err, ctx) => ctx.json({ handled: true, detail: 'not a user' }, 200))
    app.get('/x', { response: User }, () => {
      throw new Error('boom')
    })
    expect((await app.inject({ url: '/x' })).json()).toEqual({ handled: true, detail: 'not a user' })
  })

  it('filterResponse: false and plain JSON Schemas enforce nothing', async () => {
    const app = ingenium()
    app.get('/off', { response: User, filterResponse: false }, () => row)
    app.get('/literal', { response: { type: 'object', properties: { id: { type: 'number' } } } }, () => row)
    app.get('/literal-map', { response: { 200: { type: 'object' } } }, (ctx) => ctx.json(row, 201))
    for (const url of ['/off', '/literal', '/literal-map']) {
      expect((await app.inject({ url })).json(), url).toEqual(row)
    }
  })

  it('leaves non-JSON answers alone', async () => {
    const app = ingenium()
    app.get('/text', { response: User }, () => 'plain' as never)
    app.get('/empty', { response: User }, () => undefined)
    app.get('/stream', { response: User }, () => Readable.from(['chunk']) as never)
    app.get('/send', { response: User }, (ctx) => ctx.send('{"raw":true}'))
    expect((await app.inject({ url: '/text' })).body).toBe('plain')
    expect((await app.inject({ url: '/empty' })).status).toBe(204)
    expect((await app.inject({ url: '/stream' })).body).toBe('chunk')
    expect((await app.inject({ url: '/send' })).body).toBe('{"raw":true}')
  })

  it('awaits an asynchronous validator for a returned value and refuses it in ctx.json()', async () => {
    const asyncUser: StandardSchemaV1<unknown, { id: number }> = {
      '~standard': {
        version: 1,
        vendor: 'test',
        validate: async (v) => {
          await sleep(1)
          return { value: { id: (v as { id: number }).id } }
        },
      },
    }
    const app = ingenium()
    app.get('/returned', { response: asyncUser }, () => row)
    app.get('/json', { response: asyncUser }, (ctx) => ctx.json(row))
    expect((await app.inject({ url: '/returned' })).json()).toEqual({ id: 1 })
    const res = await app.inject({ url: '/json' })
    expect(res.status).toBe(500)
    expect(res.body).not.toContain('passwordHash')
  })

  it('answers HEAD from the GET route without a body', async () => {
    const app = ingenium()
    app.get('/x', { response: User }, () => row)
    const res = await app.inject({ method: 'HEAD', url: '/x' })
    expect(res.status).toBe(200)
  })

  it('agrees with reflection about which return values are JSON', () => {
    const values: unknown[] = [
      undefined, null, '', 'text', '<p>', 0, 1, true, false, {}, [], [1], { a: 1 },
      Buffer.from('x'), new Uint8Array(1), Readable.from(['x']), new Response('x'), new Date(0),
    ]
    for (const value of values) {
      const ctx = new IngeniumContext()
      reflectReturn(ctx, value)
      const sentJson = String(ctx._headers['content-type'] ?? '').startsWith('application/json')
      expect(reflectsAsJson(ctx, value), String(value)).toBe(sentJson)
    }
    const ctx = new IngeniumContext()
    expect(reflectsAsJson(ctx, ctx)).toBe(false)
  })
})

describe('timeouts', () => {
  it('does not start the handler of a request that timed out while its input was validated', async () => {
    const slowParams: StandardSchemaV1<unknown, { who: string }> = {
      '~standard': {
        version: 1,
        vendor: 'test',
        validate: async () => {
          await sleep(80)
          return { value: { who: 'late' } }
        },
      },
    }
    let ran = false
    const app = ingenium({ requestTimeoutMs: 30 })
    app.get('/slow/:id', { params: slowParams }, () => {
      ran = true
      return {}
    })
    expect((await app.inject({ url: '/slow/1' })).status).toBe(503)
    await sleep(100)
    expect(ran).toBe(false)
  })

  it('lets the timeout answer through a route whose schema lists that status', async () => {
    // The handler is still running when the boundary writes the 503, so the
    // filter is still installed. It must not judge the framework's body.
    const app = ingenium({ requestTimeoutMs: 30 })
    app.get('/slow', { response: { 200: User, '5XX': z.object({ title: z.string() }) } }, async () => {
      await sleep(80)
      return row
    })
    const res = await app.inject({ url: '/slow' })
    expect(res.status).toBe(503)
    expect(res.json<{ code: string }>().code).toBe('REQUEST_TIMEOUT')
    await sleep(70)
  })
})

describe('OpenAPI from the same schemas', () => {
  it('documents body, query, params and response without a second declaration', () => {
    const app = ingenium()
    app.post(
      '/orgs/:org/users',
      {
        params: z.object({ org: z.coerce.number().int() }),
        query: z.object({ notify: z.enum(['yes', 'no']).optional(), page: z.string() }),
        body: NewUser,
        response: { 201: User },
        tags: ['users'],
      },
      (ctx) => ctx.json({ id: 1, name: 'a' }, 201),
    )
    const spec = generateOpenApi(app, { info: { title: 't', version: '1' } })
    const op = spec.paths['/orgs/{org}/users']!.post!
    expect(op.tags).toEqual(['users'])

    const params = Object.fromEntries((op.parameters ?? []).map((p) => [`${p.in}:${p.name}`, p]))
    expect(Object.keys(params)).toEqual(['path:org', 'query:notify', 'query:page'])
    expect(params['path:org']!.required).toBe(true)
    expect(params['path:org']!.schema).toMatchObject({ type: 'integer' })
    expect(params['query:notify']!.required).toBe(false)
    expect(params['query:notify']!.schema).toMatchObject({ enum: ['yes', 'no'] })
    expect(params['query:page']!.required).toBe(true)

    expect(op.requestBody?.required).toBe(true)
    expect(op.requestBody?.content['application/json']?.schema).toMatchObject({
      type: 'object',
      required: ['name'],
    })
    expect(op.responses?.['201']?.content?.['application/json']?.schema).toMatchObject({
      type: 'object',
      required: ['id', 'name'],
    })
  })

  it('marks a validator it cannot convert, whatever kind it is, and never serializes it', () => {
    class Custom {
      secretRule = 'internal'
      parse(input: unknown): { ok: true } {
        void input
        return { ok: true }
      }
    }
    const app = ingenium()
    app.post('/x', { body: new Custom(), response: new Custom() }, () => ({ ok: true as const }))
    const op = generateOpenApi(app, { info: { title: 't', version: '1' } }).paths['/x']!.post!
    const marker = { 'x-schema-source': 'unknown-untranslated' }
    expect(op.requestBody?.content['application/json']?.schema).toEqual(marker)
    expect(op.responses?.['200']?.content?.['application/json']?.schema).toEqual(marker)
    expect(JSON.stringify(op)).not.toContain('internal')
  })

  it('lets an explicit requestBody and parameter refine what the schema produced', () => {
    const app = ingenium()
    app.post(
      '/x',
      {
        query: z.object({ page: z.string() }),
        body: NewUser,
        requestBody: { description: 'custom', content: { 'text/plain': { schema: { type: 'string' } } } },
        parameters: [{ name: 'page', in: 'query', description: 'which page' }],
      },
      () => ({}),
    )
    const op = generateOpenApi(app, { info: { title: 't', version: '1' } }).paths['/x']!.post!
    expect(Object.keys(op.requestBody!.content)).toEqual(['text/plain'])
    expect(op.parameters).toHaveLength(1)
    expect(op.parameters![0]).toMatchObject({ name: 'page', in: 'query', required: true, description: 'which page' })
  })
})

describe('handler types', () => {
  it('checks the returned value against the response schema', () => {
    const app = ingenium()
    app.get('/ok', { response: User }, () => ({ id: 1, name: 'a' }))
    app.get('/void', { response: User }, (ctx) => ctx.json({ id: 1, name: 'a' }))
    app.get('/status', { response: User }, (ctx) => ctx.status(204))
    app.get('/async', { response: User }, async () => ({ id: 1, name: 'a' }))
    app.get('/map', { response: { 200: User, 404: z.object({ title: z.string() }) } }, () => ({ title: 'x' }))
    // An extra field compiles: TypeScript accepts a wider object in a return
    // position. The validator removes it at run time (see 'response filtering').
    app.get('/extra', { response: User }, () => ({ id: 1, name: 'a', passwordHash: 'x' }))
    // @ts-expect-error a missing field
    app.get('/missing', { response: User }, () => ({ id: 1 }))
    // @ts-expect-error wrong type for `id`
    app.get('/wrong', { response: User }, () => ({ id: '1', name: 'a' }))
    // Unchecked when filtering is off or the schema is documentation only.
    app.get('/off', { response: User, filterResponse: false }, () => ({ anything: true }))
    app.get('/literal', { response: { type: 'object' } }, () => 'text')
    expect(flattenRouter(app.routerJournal).routes).toHaveLength(10)
  })

  it('types and runs the options inside a scope', async () => {
    const app = ingenium()
    app.scope('/orgs/:org', (s) => {
      s.post('/users', { body: NewUser, response: { 201: User }, tags: ['users'] }, (ctx) => {
        expectTypeOf(ctx.valid.body).toEqualTypeOf<{ name: string; age?: number | undefined }>()
        return ctx.json({ id: 1, name: ctx.valid.body.name, extra: true } as { id: number; name: string }, 201)
      })
      // @ts-expect-error a missing field, as on the app
      s.get('/first', { response: User }, () => ({ id: 1 }))
    })
    const ok = await app.inject({ method: 'POST', url: '/orgs/7/users', body: { name: 'ada' } })
    expect(ok.status).toBe(201)
    expect(ok.json()).toEqual({ id: 1, name: 'ada' })
    expect((await app.inject({ method: 'POST', url: '/orgs/7/users', body: {} })).status).toBe(422)
    expect(app.routeDescriptors.get('POST /orgs/:org/users')?.tags).toEqual(['users'])
  })

  it('keeps the plain forms typed as before', () => {
    const app = ingenium()
    const mw: IngeniumMiddleware = (_ctx, next) => next()
    app.get('/users/:id', (ctx) => {
      expectTypeOf(ctx.params.id).toEqualTypeOf<string>()
      return {}
    })
    app.get('/users/:id', mw, mw, (ctx) => {
      expectTypeOf(ctx.params.id).toEqualTypeOf<string>()
      return {}
    })
    app.get('/users/:id', { tags: ['a'] }, mw, (ctx) => {
      expectTypeOf(ctx.params.id).toEqualTypeOf<string>()
      expectTypeOf(ctx.valid.body).toEqualTypeOf<undefined>()
      return 'anything'
    })
    expect(flattenRouter(app.routerJournal).routes).toHaveLength(3)
  })
})
