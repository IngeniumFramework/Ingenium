import { afterAll, beforeAll, describe, it, expect, expectTypeOf } from 'vitest'
import { z } from 'zod/v4'
import { ingenium, defineRoute, type IngeniumMiddleware } from '../src/index.ts'
import { createClient, IngeniumClientError, type ClientInput } from '../src/client/index.ts'
import { buildPath, buildQuery } from '../src/client/path.ts'
import { flattenRouter } from '../src/router/router.ts'

/**
 * Route contracts (`defineRoute`), their server side (`app.implement`) and
 * the typed client built from them (`ingenium/client`).
 */

const User = z.object({ id: z.number(), name: z.string() })
const NewUser = z.object({ name: z.string().min(1), tags: z.array(z.string()).default([]) })

const routes = {
  getUser: defineRoute('GET', '/users/:id', { response: User }),
  listUsers: defineRoute('GET', '/users', {
    query: z.object({ tag: z.union([z.string(), z.array(z.string())]).optional(), limit: z.coerce.number().default(10) }),
    response: z.array(User),
  }),
  createUser: defineRoute('POST', '/users', { body: NewUser, response: { 201: User } }),
  removeUser: defineRoute('DELETE', '/users/:id'),
  file: defineRoute('GET', '/files/*path'),
  echo: defineRoute('GET', '/echo'),
}

describe('defineRoute', () => {
  it('returns frozen plain data', () => {
    expect(routes.getUser).toEqual({ method: 'GET', path: '/users/:id', schema: { response: User } })
    expect(Object.isFrozen(routes.getUser)).toBe(true)
    expect(routes.removeUser.schema).toEqual({})
  })

  it('rejects a bad method, path or schema where the contract is written', () => {
    expect(() => defineRoute('FETCH' as never, '/x')).toThrow(/unknown method/)
    expect(() => defineRoute('GET', '')).toThrow(/non-empty string/)
    expect(() => defineRoute('GET', '/x', [] as never)).toThrow(/schema must be an object/)
  })
})

describe('app.implement', () => {
  it('registers the contract with its schemas and typed handler', async () => {
    const app = ingenium()
    app.implement(routes.createUser, (ctx) => {
      expectTypeOf(ctx.valid.body).toEqualTypeOf<{ name: string; tags: string[] }>()
      return ctx.json({ id: 1, name: ctx.valid.body.name, secret: 'x' } as { id: number; name: string }, 201)
    })
    app.implement(routes.getUser, (ctx) => {
      expectTypeOf(ctx.params.id).toEqualTypeOf<string>()
      return { id: Number(ctx.params.id), name: 'ada' }
    })
    const created = await app.inject({ method: 'POST', url: '/users', body: { name: 'ada' } })
    expect(created.status).toBe(201)
    expect(created.json()).toEqual({ id: 1, name: 'ada' })
    expect((await app.inject({ method: 'POST', url: '/users', body: {} })).status).toBe(422)
    expect((await app.inject({ url: '/users/7' })).json()).toEqual({ id: 7, name: 'ada' })
  })

  it('takes middleware and extra options, and refuses a second schema', async () => {
    const order: string[] = []
    const mw: IngeniumMiddleware = (_ctx, next) => {
      order.push('mw')
      return next()
    }
    const app = ingenium()
    app.declare('auth', () => (_ctx, next) => {
      order.push('auth')
      return next()
    })
    app.implement(routes.getUser, { auth: true, tags: ['users'] }, mw, () => ({ id: 1, name: 'a' }))
    await app.inject({ url: '/users/1' })
    expect(order).toEqual(['auth', 'mw'])
    expect(app.routeDescriptors.get('GET /users/:id')?.tags).toEqual(['users'])

    for (const key of ['params', 'query', 'body', 'response', 'filterResponse']) {
      expect(() => app.implement(routes.removeUser, { [key]: User }, () => undefined)).toThrow(
        new RegExp(`'${key}' belongs in the contract`),
      )
    }
    expect(() => app.implement({ method: 'GET' } as never, () => undefined)).toThrow(/contract from defineRoute/)
    expect(flattenRouter(app.routerJournal).routes).toHaveLength(1)
  })

  it('checks the handler against the contract at compile time', () => {
    const app = ingenium()
    // @ts-expect-error `name` is missing from the response
    app.implement(routes.getUser, () => ({ id: 1 }))
    // @ts-expect-error the contract has no body schema, so there is nothing to read
    app.implement(routes.getUser, (ctx) => ({ id: 1, name: ctx.valid.body.name }))
    expect(flattenRouter(app.routerJournal).routes).toHaveLength(2)
  })
})

describe('path and query building', () => {
  it('fills params the way the router reads the pattern', () => {
    expect(buildPath('/users/:id', { id: 7 })).toBe('/users/7')
    expect(buildPath('users/:id', { id: 'a' })).toBe('/users/a')
    expect(buildPath('/users/:id?', {})).toBe('/users')
    expect(buildPath('/users/:id?', { id: 'x' })).toBe('/users/x')
    expect(buildPath('/f/:file([^/]+)/v/:n(\\d+)', { file: 'a.txt', n: 2 })).toBe('/f/a.txt/v/2')
    expect(buildPath('/f/:name((a|b)\\))', { name: 'a' })).toBe('/f/a')
    expect(buildPath('/files/*path', { path: 'a/b c/d' })).toBe('/files/a/b%20c/d')
    expect(buildPath('/files/*', { wildcard: 'x' })).toBe('/files/x')
    // A marker counts only at the start of a segment.
    expect(buildPath('/v:version/things:batchGet', {})).toBe('/v:version/things:batchGet')
  })

  it('encodes what would otherwise change the address', () => {
    expect(buildPath('/users/:id', { id: 'a/b' })).toBe('/users/a%2Fb')
    expect(buildPath('/users/:id', { id: 'a?b#c' })).toBe('/users/a%3Fb%23c')
    expect(buildPath('/users/:id', { id: '%2e%2e' })).toBe('/users/%252e%252e')
    expect(buildPath('/users/:id', { id: 'é' })).toBe('/users/%C3%A9')
  })

  it('refuses a value that a URL parser would treat as a path step', () => {
    for (const id of ['.', '..']) {
      expect(() => buildPath('/users/:id', { id })).toThrow(/cannot be '\.' or '\.\.'/)
    }
    expect(() => buildPath('/files/*path', { path: 'a/../../admin' })).toThrow(/cannot be/)
    expect(() => buildPath('/files/*path', { path: 'a//b' })).toThrow(/is empty/)
    expect(() => buildPath('/users/:id', { id: '' })).toThrow(/is empty/)
    expect(() => buildPath('/users/:id', {})).toThrow(/missing param 'id'/)
    expect(() => buildPath('/users/:id', { id: { toString: () => '..' } })).toThrow(/string or a number/)
    // What survives the checks is a single segment for every URL parser.
    for (const id of ['...', '.a', '..%2f', '. ', '%2e']) {
      const path = buildPath('/users/:id/posts', { id })
      expect(new URL(path, 'http://h').pathname.split('/')).toHaveLength(4)
    }
  })

  it('builds query strings', () => {
    expect(buildQuery(undefined)).toBe('')
    expect(buildQuery({})).toBe('')
    expect(buildQuery({ a: 1, b: undefined, c: null, d: ['x', 'y z'], e: true })).toBe('?a=1&d=x&d=y+z&e=true')
    expect(buildQuery({ 'k&k': 'v=v' })).toBe('?k%26k=v%3Dv')
  })
})

describe('createClient against a running server', () => {
  const seen: Array<{ url: string; headers: Record<string, unknown> }> = []
  let close: () => Promise<void>
  let baseUrl: string

  beforeAll(async () => {
    const app = ingenium()
    app.use((ctx, next) => {
      seen.push({ url: ctx.url, headers: { ...ctx.headers } })
      return next()
    })
    app.implement(routes.getUser, (ctx) => {
      if (ctx.params.id === '404') return ctx.json({ error: 'no such user' }, 404) as never
      return { id: Number(ctx.params.id), name: 'ada', passwordHash: 'x' } as { id: number; name: string }
    })
    app.implement(routes.listUsers, (ctx) => {
      const tags = ([] as string[]).concat(ctx.valid.query.tag ?? [])
      return tags.slice(0, ctx.valid.query.limit).map((name, id) => ({ id, name }))
    })
    app.implement(routes.createUser, (ctx) => ctx.json({ id: 9, name: ctx.valid.body.name }, 201))
    app.implement(routes.removeUser, (ctx) => ctx.status(204))
    app.implement(routes.file, (ctx) => ctx.text(ctx.params.path))
    app.implement(routes.echo, (ctx) => ({ query: Object.fromEntries(ctx.query) }))
    app.get('/bad-json', (ctx) => ctx.send('{nope', 200), )
    const server = await app.listen(0, '127.0.0.1')
    baseUrl = `http://127.0.0.1:${server.port}`
    close = () => server.close()
  })
  afterAll(() => close())

  it('sends params, query and body, and types the answer by `ok`', async () => {
    const api = createClient(routes, { baseUrl: `${baseUrl}/` })

    const user = await api.getUser({ params: { id: '42' } })
    expect(user.ok).toBe(true)
    expect(user.status).toBe(200)
    // The server filtered the response; the client never saw the extra field.
    expect(user.data).toEqual({ id: 42, name: 'ada' })
    if (user.ok) expectTypeOf(user.data).toEqualTypeOf<{ id: number; name: string }>()
    else expectTypeOf(user.data).toEqualTypeOf<unknown>()

    const list = await api.listUsers({ query: { tag: ['a', 'b', 'c'], limit: 2 } })
    expect(list.data).toEqual([{ id: 0, name: 'a' }, { id: 1, name: 'b' }])
    expect(seen.at(-1)!.url).toBe('/users?tag=a&tag=b&tag=c&limit=2')
    // Every input is optional on this contract, so the argument is too.
    expect((await api.listUsers()).data).toEqual([])

    const created = await api.createUser({ body: { name: 'grace' } })
    expect(created.status).toBe(201)
    if (created.ok) {
      expectTypeOf(created.status).toEqualTypeOf<201>()
      expectTypeOf(created.data).toEqualTypeOf<{ id: number; name: string }>()
    }
    expect(created.data).toEqual({ id: 9, name: 'grace' })
    expect(seen.at(-1)!.headers['content-type']).toBe('application/json')

    const removed = await api.removeUser({ params: { id: '1' } })
    expect(removed).toMatchObject({ ok: true, status: 204, data: undefined })

    const file = await api.file({ params: { path: 'a/b c.txt' } })
    expect(file.data).toBe('a/b c.txt')
  })

  it('returns an error status as a result, not an exception', async () => {
    const api = createClient(routes, { baseUrl })
    const missing = await api.getUser({ params: { id: '404' } })
    expect(missing).toMatchObject({ ok: false, status: 404, data: { error: 'no such user' } })

    const invalid = await api.createUser({ body: { name: '' } })
    expect(invalid.ok).toBe(false)
    expect(invalid.status).toBe(422)
    expect((invalid.data as { fields: Record<string, string> }).fields).toHaveProperty('name')
  })

  it('merges default and per-call headers, case-insensitively', async () => {
    let token = 'one'
    const api = createClient(routes, { baseUrl, headers: () => ({ Authorization: `Bearer ${token}`, 'X-App': 'a' }) })
    await api.echo()
    expect(seen.at(-1)!.headers).toMatchObject({ authorization: 'Bearer one', 'x-app': 'a', accept: 'application/json' })
    token = 'two'
    await api.echo({ headers: { 'x-app': 'b' }, query: { a: '1' } })
    expect(seen.at(-1)!.headers).toMatchObject({ authorization: 'Bearer two', 'x-app': 'b' })
    expect(seen.at(-1)!.url).toBe('/echo?a=1')
  })

  it('validates responses on request and reports a mismatch', async () => {
    const lying = {
      getUser: defineRoute('GET', '/users/:id', { response: z.object({ id: z.string() }) }),
      created: defineRoute('GET', '/users/:id', { response: { 200: z.object({ id: z.number() }).strict() } }),
    }
    const trusting = createClient(lying, { baseUrl })
    expect((await trusting.getUser({ params: { id: '1' } })).data).toEqual({ id: 1, name: 'ada' })

    const checking = createClient(lying, { baseUrl, validateResponse: true })
    const err = await checking.getUser({ params: { id: '1' } }).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(IngeniumClientError)
    expect(err).toMatchObject({ status: 200 })
    expect(Object.keys((err as IngeniumClientError).issues ?? {})).toEqual(['id'])
    await expect(checking.created({ params: { id: '1' } })).rejects.toBeInstanceOf(IngeniumClientError)
    // An error answer has no contract to hold it to.
    expect((await checking.getUser({ params: { id: '404' } })).ok).toBe(false)
  })

  it('applies the validator output when validating', async () => {
    const withTransform = {
      getUser: defineRoute('GET', '/users/:id', {
        response: z.object({ id: z.number().transform((n) => `#${n}`), name: z.string() }),
      }),
    }
    const api = createClient(withTransform, { baseUrl, validateResponse: true })
    expect((await api.getUser({ params: { id: '5' } })).data).toEqual({ id: '#5', name: 'ada' })
  })

  it('rejects for a broken body, a body on GET, an abort and a bad contract map', async () => {
    const api = createClient(
      { bad: defineRoute('GET', '/bad-json'), echo: routes.echo },
      { baseUrl, fetch: (url, init) => fetch(url, { ...init, headers: { ...init.headers } }) },
    )
    // `ctx.send` of a string is not JSON by content type, so it comes back as text.
    expect((await api.bad()).data).toBe('{nope')
    await expect(api.echo({ body: { a: 1 } })).rejects.toThrow(/cannot carry a body/)
    const aborted = new AbortController()
    aborted.abort()
    await expect(api.echo({ signal: aborted.signal })).rejects.toThrow()
    expect(() => createClient({ x: {} as never }, { baseUrl })).toThrow(/not a route contract/)
    expect(() => createClient(routes, {} as never)).toThrow(/baseUrl is required/)
  })

  it('reports JSON that does not parse', async () => {
    const api = createClient(
      { echo: routes.echo },
      { baseUrl, fetch: async () => new Response('{nope', { headers: { 'content-type': 'application/problem+json' } }) },
    )
    await expect(api.echo()).rejects.toThrow(/not valid JSON/)
  })

  it('has no inherited members', () => {
    const api = createClient({ constructor: routes.echo, toString: routes.echo }, { baseUrl })
    expect(Object.getPrototypeOf(api)).toBe(null)
    expect(typeof api.constructor).toBe('function')
    expect((api as unknown as Record<string, unknown>).hasOwnProperty).toBeUndefined()
  })
})

describe('client input types', () => {
  it('requires what the contract requires and nothing else', () => {
    type Get = ClientInput<typeof routes.getUser>
    type Create = ClientInput<typeof routes.createUser>
    type List = ClientInput<typeof routes.listUsers>
    expectTypeOf<Get['params']>().toEqualTypeOf<{ id: string }>()
    expectTypeOf<Create['body']>().toEqualTypeOf<{ name: string; tags?: string[] | undefined }>()
    expectTypeOf<{}>().toMatchTypeOf<List>()
    expectTypeOf<{}>().not.toMatchTypeOf<Get>()
    expectTypeOf<{}>().not.toMatchTypeOf<Create>()

    const api = createClient(routes, { baseUrl: 'http://127.0.0.1:1' })
    // @ts-expect-error params are required
    void (() => api.getUser())
    // @ts-expect-error wrong param name
    void (() => api.getUser({ params: { userId: '1' } }))
    // @ts-expect-error the body must match the schema input
    void (() => api.createUser({ body: { name: 1 } }))
    // @ts-expect-error unknown contract
    void (() => api.nope())
  })
})
