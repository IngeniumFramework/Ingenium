import { describe, it, expect } from 'vitest'
import { z as z3 } from 'zod/v3'
import { z as z4 } from 'zod/v4'
import { ingenium, Router } from '../src/index.ts'
import { IngeniumApp } from '../src/app.ts'
import { generateOpenApi } from '../src/openapi/generate.ts'
import { openapiHandler } from '../src/openapi/handler.ts'
import { openApiProblems } from './helpers/openapi-3.1.ts'

/** The generated document must be valid OpenAPI 3.1 whatever the routes look like. */

const info = { title: 'Test', version: '1.0.0' }
const noop = () => undefined

describe('route syntax', () => {
  it('produces a valid document for every kind of segment', () => {
    const app = new IngeniumApp()
    app.get('/', noop)
    app.get('/users/:id(\\d+)', noop)
    app.get('/posts/:slug?', noop)
    app.get('/orders/:id(a|b)?/items', noop)
    app.get('/files/*path', noop)
    app.get('/any/*', noop)
    const spec = generateOpenApi(app, { info })
    expect(openApiProblems(spec)).toEqual([])
    expect(Object.keys(spec.paths)).toEqual([
      '/', '/users/{id}', '/posts/{slug}', '/orders/{id}/items', '/files/{path}', '/any/{wildcard}',
    ])
  })

  it('documents a constraint as an anchored pattern', () => {
    const app = new IngeniumApp()
    app.get('/users/:id(\\d+)', noop)
    const [param] = generateOpenApi(app, { info }).paths['/users/{id}']!.get!.parameters!
    expect(param).toEqual({
      name: 'id', in: 'path', required: true, schema: { type: 'string', pattern: '^(?:\\d+)$' },
    })
    const re = new RegExp(param!.schema!.pattern as string)
    expect(re.test('42')).toBe(true)
    expect(re.test('42a')).toBe(false)
  })

  it('keeps a slash inside a constraint in one segment', () => {
    const app = new IngeniumApp()
    app.get('/files/:name([^/]+)/raw', noop)
    expect(Object.keys(generateOpenApi(app, { info }).paths)).toEqual(['/files/{name}/raw'])
  })

  it('keeps the trailing slash of a mounted root route', () => {
    const app = ingenium()
    const router = new Router()
    router.get('/', noop)
    app.use('/api', router)
    expect(Object.keys(generateOpenApi(app, { info }).paths)).toEqual(['/api/'])
  })

  it('merges routes that OpenAPI considers the same path', () => {
    const app = new IngeniumApp()
    app.get('/files/*path', noop)
    app.get('/files/:name', noop)
    app.put('/files/*path', noop)
    app.describe('GET', '/files/:name', { summary: 'one file' })
    const spec = generateOpenApi(app, { info })
    expect(openApiProblems(spec)).toEqual([])
    const item = spec.paths['/files/{path}']!
    // The router prefers the param route, so that is the GET to document.
    expect(item.get!.summary).toBe('one file')
    expect(item.put!.parameters![0]!['x-ingenium-wildcard']).toBe(true)
  })

  it('finds metadata for a route registered without a leading slash', () => {
    const app = new IngeniumApp()
    app.get('users', { summary: 'List' }, noop)
    expect(generateOpenApi(app, { info }).paths['/users']!.get!.summary).toBe('List')
  })
})

describe('descriptors', () => {
  it('refines an extracted path param instead of duplicating it', () => {
    const app = new IngeniumApp()
    app.get('/users/:id', noop)
    app.describe('GET', '/users/:id', {
      parameters: [
        { name: 'id', in: 'path', schema: { type: 'integer' } },
        { name: 'expand', in: 'query', schema: { type: 'string' } },
      ],
    })
    const spec = generateOpenApi(app, { info })
    expect(openApiProblems(spec)).toEqual([])
    expect(spec.paths['/users/{id}']!.get!.parameters).toEqual([
      { name: 'id', in: 'path', required: true, schema: { type: 'integer' } },
      { name: 'expand', in: 'query', schema: { type: 'string' } },
    ])
  })

  it('fills in what the spec requires of responses', () => {
    const app = new IngeniumApp()
    app.get('/a', noop)
    app.get('/b', noop)
    app.describe('GET', '/a', { responses: {} })
    app.describe('GET', '/b', { responses: { 200: {} as never } })
    expect(openApiProblems(generateOpenApi(app, { info }))).toEqual([])
  })

  it('leaves $ref bodies and responses alone', () => {
    const app = new IngeniumApp()
    app.post('/a', noop)
    app.describe('POST', '/a', {
      requestBody: { $ref: '#/components/requestBodies/A' } as never,
      responses: { 200: { $ref: '#/components/responses/A' } as never },
    })
    const op = generateOpenApi(app, { info }).paths['/a']!.post!
    expect(op.requestBody).toEqual({ $ref: '#/components/requestBodies/A' })
    expect(op.responses!['200']).toEqual({ $ref: '#/components/responses/A' })
  })
})

describe('tags and exclusions', () => {
  it('matches tag prefixes on whole segments', () => {
    const app = new IngeniumApp()
    app.get('/users', noop)
    app.get('/users/:id', noop)
    app.get('/users-export', noop)
    const { paths } = generateOpenApi(app, { info, tagsByPrefix: { '/users/': 'users' } })
    expect(paths['/users']!.get!.tags).toEqual(['users'])
    expect(paths['/users/{id}']!.get!.tags).toEqual(['users'])
    expect(paths['/users-export']!.get!.tags).toBeUndefined()
  })

  it.each([/^\/internal/g, /\/internal/y])('excludes every match of a stateful regex %s', (re) => {
    const app = new IngeniumApp()
    for (const p of ['/internal/a', '/internal/b', '/internal/c', '/public']) app.get(p, noop)
    for (let i = 0; i < 2; i++) {
      expect(Object.keys(generateOpenApi(app, { info, excludePaths: [re] }).paths)).toEqual(['/public'])
    }
  })
})

describe('validator conversion', () => {
  function schemaFor(schema: unknown, extra: object = {}): unknown {
    const app = new IngeniumApp()
    app.post('/x', noop)
    app.describe('POST', '/x', {
      requestBody: { content: { 'application/json': { schema: schema as never } } },
    })
    const spec = generateOpenApi(app, { info, ...extra })
    expect(openApiProblems(spec)).toEqual([])
    return spec.paths['/x']!.post!.requestBody!.content['application/json']!.schema
  }

  it('marks validators it cannot read', () => {
    // Zod 3 has no JSON Schema output of its own.
    expect(schemaFor(z3.object({ a: z3.string() }))).toEqual({ 'x-schema-source': 'zod-untranslated' })
    expect(schemaFor({ safeParse: () => ({}) })).toEqual({ 'x-schema-source': 'unknown-untranslated' })
  })

  it('converts real Zod 4 schemas', () => {
    expect(schemaFor(z4.object({ a: z4.string() }))).toMatchObject({
      type: 'object', properties: { a: { type: 'string' } }, required: ['a'],
    })
  })

  it('uses the toJsonSchema option, with the direction', () => {
    const schema = z4.object({ n: z4.number().default(1) })
    const toJsonSchema = (s: unknown, io: 'input' | 'output') =>
      s instanceof z4.ZodType ? (z4.toJSONSchema(s, { io }) as Record<string, unknown>) : undefined
    // A default is optional for the sender, so `n` is not required here.
    expect(schemaFor(schema, { toJsonSchema })).toMatchObject({
      type: 'object', properties: { n: { type: 'number', default: 1 } },
    })
    expect(schemaFor(schema, { toJsonSchema })).not.toHaveProperty('required')
    expect(schemaFor({ type: 'string' }, { toJsonSchema })).toEqual({ type: 'string' })
  })

  it('calls Zod 4 style toJSONSchema() with the direction', () => {
    const zod4Like = {
      '~standard': { version: 1, vendor: 'zod', validate: () => ({ value: 1 }) },
      toJSONSchema: (o: { io: string }) => ({ type: 'object', title: o.io }),
    }
    expect(schemaFor(zod4Like)).toEqual({ type: 'object', title: 'input' })
  })

  it('uses Standard JSON Schema and handles callable (ArkType) schemas', () => {
    const callable = Object.assign(() => undefined, {
      '~standard': {
        version: 1, vendor: 'arktype', validate: () => ({ value: 1 }),
        jsonSchema: { input: (o: { target: string }) => ({ title: o.target }), output: () => ({}) },
      },
    })
    expect(schemaFor(callable)).toEqual({ title: 'draft-2020-12' })
    const legacy = Object.assign(() => undefined, { toJsonSchema: () => ({ type: 'number' }) })
    expect(schemaFor(legacy)).toEqual({ type: 'number' })
  })

  it('converts parameter and component schemas as well', () => {
    const app = new IngeniumApp()
    app.get('/x', noop)
    const schema = { toJsonSchema: () => ({ type: 'integer' }) }
    app.describe('GET', '/x', { parameters: [{ name: 'n', in: 'query', schema }] })
    const spec = generateOpenApi(app, { info, componentSchemas: { N: schema } })
    expect(spec.paths['/x']!.get!.parameters![0]!.schema).toEqual({ type: 'integer' })
    expect(spec.components!.schemas!.N).toEqual({ type: 'integer' })
  })
})

describe('openapiHandler() end to end', () => {
  it('serves a valid document and notices routes added to a mounted router', async () => {
    const app = ingenium()
    const inner = new Router()
    const outer = new Router()
    inner.get('/a/:id(\\d+)', noop)
    outer.use('/inner', inner)
    app.use('/outer', outer)
    app.get('/openapi.json', ingenium.openapiHandler({ info }))

    const get = async () => (await app.inject({ url: '/openapi.json' })).json<{ paths: object }>()
    const first = await get()
    expect(openApiProblems(first)).toEqual([])
    expect(Object.keys(first.paths)).toEqual(['/outer/inner/a/{id}', '/openapi.json'])

    inner.get('/b', noop)
    expect(Object.keys((await get()).paths)).toContain('/outer/inner/b')
  })

  it('does not serve one app the routes of another', async () => {
    const handler = openapiHandler({ info })
    const publicApp = ingenium()
    const adminApp = ingenium()
    adminApp.get('/secret', noop)
    adminApp.get('/openapi.json', handler)
    publicApp.get('/hello', noop)
    publicApp.get('/openapi.json', handler)

    await adminApp.inject({ url: '/openapi.json' })
    const res = await publicApp.inject({ url: '/openapi.json' })
    expect(Object.keys(res.json<{ paths: object }>().paths)).toEqual(['/hello', '/openapi.json'])
  })
})
