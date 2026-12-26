/**
 * What happens to the parts of the request an Express middleware rewrites.
 * New properties (`req.user`, `req.body`) reach `ctx.state`. The request line,
 * the query, the route params and the headers do not reach the context, which
 * is a documented limit, and in development the first such change says so.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { IngeniumContext } from 'ingenium'
import type { ExpressMiddleware } from '../src/index.ts'
import { boot, send } from './harness.ts'

const TYPE = 'IngeniumCompatWarning'
let emitted: [message: string, type: string][]

/** The warnings fire once per process and the dev switch is read at import. */
async function load(): Promise<typeof import('../src/index.ts')> {
  vi.resetModules()
  return import('../src/index.ts')
}

function makeCtx(): IngeniumContext {
  const ctx = new IngeniumContext()
  ctx.method = 'GET'
  ctx.url = '/search?q=1&$where=x'
  ctx.path = '/search'
  ctx.rawQuery = 'q=1&$where=x'
  ctx.headers = { 'x-user': 'attacker', accept: '*/*' }
  ctx.params = { id: '42' }
  return ctx
}

/** Run `mw` on a fresh context, with a downstream that only records it ran. */
async function run(mw: ExpressMiddleware, compat?: typeof import('../src/index.ts')): Promise<IngeniumContext> {
  const { expressCompat } = compat ?? (await load())
  const ctx = makeCtx()
  await expressCompat(mw)(ctx, () => Promise.resolve())
  return ctx
}

beforeEach(() => {
  emitted = []
  vi.spyOn(process, 'emitWarning').mockImplementation(((message: string, options: { type: string }) => {
    emitted.push([message, options?.type])
  }) as typeof process.emitWarning)
})
afterEach(() => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

const ofOurType = (): string[] => emitted.filter(([, type]) => type === TYPE).map(([m]) => m)

const REWRITES: [what: string, field: string, mw: ExpressMiddleware][] = [
  ['deletes a key of req.query', 'req.query', (req, _res, next) => { delete req.query.$where; next() }],
  ['reassigns req.query', 'req.query', (req, _res, next) => { req.query = { q: '1' }; next() }],
  ['sets a request header', 'req.headers', (req, _res, next) => { req.headers['x-user'] = 'stripped'; next() }],
  ['deletes a request header', 'req.headers', (req, _res, next) => { delete req.headers['x-user']; next() }],
  ['reassigns req.headers', 'req.headers', (req, _res, next) => { req.headers = {}; next() }],
  ['rewrites req.url', 'req.url', (req, _res, next) => { req.url = '/search?q=1'; next() }],
  ['overrides req.method', 'req.method', (req, _res, next) => { req.method = 'DELETE'; next() }],
  ['converts a route param', 'req.params', (req, _res, next) => { req.params.id = Number(req.params.id); next() }],
]

describe('a middleware that rewrites the request', () => {
  it.each(REWRITES)('%s: the context keeps what the client sent', async (_what, _field, mw) => {
    const ctx = await run(mw)
    expect(ctx.method).toBe('GET')
    expect(ctx.url).toBe('/search?q=1&$where=x')
    expect([...ctx.query.keys()]).toEqual(['q', '$where'])
    expect(ctx.headers['x-user']).toBe('attacker')
    expect(ctx.params).toEqual({ id: '42' })
  })

  it.each(REWRITES)('%s: says in development that the change is lost', async (_what, field, mw) => {
    await run(mw)
    expect(ofOurType()).toHaveLength(1)
    expect(ofOurType()[0]).toContain(`\`${field}\``)
    expect(ofOurType()[0]).toContain('COMPATIBILITY.md')
  })

  it('warns once per field, not once per request', async () => {
    const compat = await load()
    const [, , dropKey] = REWRITES[0]!
    const [, , setHeader] = REWRITES[2]!
    for (let i = 0; i < 3; i++) await run(dropKey, compat)
    expect(ofOurType()).toHaveLength(1)
    for (let i = 0; i < 3; i++) await run(setHeader, compat)
    expect(ofOurType()).toHaveLength(2)
  })

  it('says nothing in production', async () => {
    vi.stubEnv('NODE_ENV', 'production')
    for (const [, , mw] of REWRITES) await run(mw)
    expect(ofOurType()).toEqual([])
  })

  it('does not fail the request where warnings cannot be emitted', async () => {
    vi.mocked(process.emitWarning).mockImplementation(() => {
      throw new Error('no warnings in this runtime')
    })
    const ctx = await run(REWRITES[0]![2])
    expect(ctx.state).toEqual({})
  })
})

describe('a middleware that leaves the request alone', () => {
  it.each<[string, ExpressMiddleware]>([
    ['only reads', (req, _res, next) => { void req.query.q; void req.headers.accept; void req.url; void req.params.id; next() }],
    ['adds its own properties', (req, _res, next) => { req.user = { id: 1 }; req.body = { a: 1 }; next() }],
    ['sets response headers', (_req, res, next) => { res.setHeader('x-frame-options', 'DENY'); next() }],
    ['assigns the values back unchanged', (req, _res, next) => {
      req.query = { ...req.query }
      req.headers = { ...req.headers }
      req.params = { ...req.params }
      req.url = String(req.url)
      next()
    }],
  ])('%s: no warning', async (_what, mw) => {
    await run(mw)
    expect(ofOurType()).toEqual([])
  })

  it('answers itself without next(): nothing downstream could miss the change', async () => {
    await run((req, res) => { req.method = 'DELETE'; res.end('done') })
    expect(ofOurType()).toEqual([])
  })
})

describe('over HTTP', () => {
  it('a native handler behind a sanitizer still reads what the client sent', async () => {
    const { expressCompat } = await load()
    const port = await boot((app) => {
      app.use(expressCompat((req, _res, next) => {
        for (const k of Object.keys(req.query)) if (k.startsWith('$')) delete req.query[k]
        req.headers['x-user'] = 'stripped'
        next()
      }))
      app.get('/san', (ctx) => ({ query: Object.fromEntries(ctx.query), user: ctx.headers['x-user'] }))
    })
    const reply = await send(port, '/san?$where=1&ok=2', { headers: { 'x-user': 'attacker' } })
    expect(JSON.parse(reply.body.toString())).toEqual({ query: { $where: '1', ok: '2' }, user: 'attacker' })
    expect(ofOurType().map((m) => /`(req\.\w+)`/.exec(m)?.[1])).toEqual(['req.query', 'req.headers'])
  })
})
