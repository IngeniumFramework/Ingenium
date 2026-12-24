import { inspect } from 'node:util'
import { afterEach, describe, expect, expectTypeOf, it, vi } from 'vitest'
import { ingenium } from '../src/index.ts'
import type { ExtractParams } from '../src/router/types.ts'

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

afterEach(() => {
  vi.restoreAllMocks()
})

describe('ctx.halt() keeps the headers that describe its own response', () => {
  it('a redirect keeps its Location', async () => {
    const app = ingenium()
    app.get('/', (ctx) => {
      ctx.set('location', '/login')
      ctx.halt(302)
    })
    const res = await app.inject({ url: '/' })
    expect(res.status).toBe(302)
    expect(res.headers['location']).toBe('/login')
  })

  it('a text body keeps the content type set for it', async () => {
    const app = ingenium()
    app.get('/', (ctx) => {
      ctx.set('content-type', 'text/html; charset=utf-8')
      ctx.halt(404, '<h1>gone</h1>')
    })
    const res = await app.inject({ url: '/' })
    expect(res.headers['content-type']).toBe('text/html; charset=utf-8')
    expect(res.body).toBe('<h1>gone</h1>')
  })

  it('other errors still drop what the failed handler said about its body', async () => {
    const app = ingenium()
    app.get('/', (ctx) => {
      ctx.set('location', '/elsewhere').set('content-type', 'text/csv')
      throw new Error('boom')
    })
    const res = await app.inject({ url: '/' })
    expect(res.status).toBe(500)
    expect(res.headers['location']).toBeUndefined()
    expect(res.headers['content-type']).toContain('application/json')
  })

  it('a custom error handler that answers the halt itself starts clean', async () => {
    const app = ingenium()
    app.onError(() => ({ handled: true }))
    app.get('/', (ctx) => {
      ctx.set('content-type', 'text/html')
      ctx.halt(404, '<h1>gone</h1>')
    })
    const res = await app.inject({ url: '/' })
    expect(res.headers['content-type']).toContain('application/json')
    expect(res.json()).toEqual({ handled: true })
  })
})

describe('a status set by a handler that returns nothing', () => {
  it.each([403, 201, 404])('%i is sent, not 204', async (status) => {
    const app = ingenium()
    app.get('/', (ctx) => {
      ctx.status(status)
    })
    expect((await app.inject({ url: '/' })).status).toBe(status)
  })

  it('an untouched response is still a 204', async () => {
    const app = ingenium()
    app.get('/', () => {})
    expect((await app.inject({ url: '/' })).status).toBe(204)
  })
})

describe('requestTimeoutMs covers hooks and error handling', () => {
  const hang = (): Promise<void> => new Promise(() => {})
  const quiet = (): void => {
    vi.spyOn(process, 'emitWarning').mockImplementation(() => {})
  }

  it('a hanging onRequest hook is a 503', async () => {
    quiet()
    const app = ingenium({ requestTimeoutMs: 30 })
    app.hooks.onRequest(hang)
    app.get('/', () => 'ok')
    expect((await app.inject({ url: '/' })).status).toBe(503)
  })

  it('a hanging onResponse hook is a 503, and is not run again for the orphan', async () => {
    quiet()
    let runs = 0
    const app = ingenium({ requestTimeoutMs: 30 })
    app.hooks.onResponse(() => {
      runs++
      return hang()
    })
    app.get('/', () => 'ok')
    expect((await app.inject({ url: '/' })).status).toBe(503)
    await sleep(20)
    expect(runs).toBe(1)
  })

  it('a hanging app.onError is answered with the default error', async () => {
    quiet()
    const app = ingenium({ requestTimeoutMs: 30 })
    app.onError(hang)
    app.get('/', () => {
      throw new Error('boom')
    })
    const res = await app.inject({ url: '/' })
    expect(res.status).toBe(500)
    expect(res.json()).toMatchObject({ code: 'INTERNAL_ERROR' })
  })

  it('keeps what a slow app.onError had already written', async () => {
    quiet()
    const app = ingenium({ requestTimeoutMs: 30 })
    app.onError(async (_err, ctx) => {
      ctx.json({ mine: true }, 502)
      await hang()
    })
    app.get('/', () => {
      throw new Error('boom')
    })
    const res = await app.inject({ url: '/' })
    expect(res.status).toBe(502)
    expect(res.json()).toEqual({ mine: true })
  })

  it('does not reuse a context whose error handler is still running', async () => {
    quiet()
    const seen = new Set<unknown>()
    const app = ingenium({ requestTimeoutMs: 30, poolSize: 1 })
    app.onError(hang)
    app.get('/bad', (ctx) => {
      seen.add(ctx)
      throw new Error('boom')
    })
    app.get('/ok', (ctx) => {
      seen.add(ctx)
      return 'ok'
    })
    await app.inject({ url: '/bad' })
    expect((await app.inject({ url: '/ok' })).body).toBe('ok')
    expect(seen.size).toBe(2)
  })
})

describe('cookie secrets stay off copies and printouts of the context', () => {
  const SECRET = 'a-signing-secret-of-32-characters!!'

  it.each([
    ['spread', (ctx: object) => JSON.stringify({ ...ctx })],
    ['Object.assign', (ctx: object) => JSON.stringify(Object.assign({}, ctx))],
    ['util.inspect', (ctx: object) => inspect(ctx, { depth: 4, showHidden: true })],
    ['own keys', (ctx: object) => Object.getOwnPropertyNames(ctx).join(',')],
  ])('%s', async (_name, dump) => {
    const app = ingenium({ cookieSecrets: [SECRET] })
    let text = ''
    app.get('/', (ctx) => {
      text = dump(ctx)
      // Signing still works.
      ctx.cookies.set('sid', '1', { signed: true })
      return 'ok'
    })
    const res = await app.inject({ url: '/' })
    expect(res.status).toBe(200)
    expect(String(res.headers['set-cookie'])).toContain('sid=1.')
    expect(text).not.toContain(SECRET)
  })
})

describe('route grammar', () => {
  it.each(['/files/:name([a-z]+).json', '/u/:id(\\d+)x', '/u/:id)'])(
    '%s throws instead of dropping its constraint',
    async (path) => {
      const app = ingenium()
      app.get(path, () => 'ok')
      await expect(app.inject({ url: '/files/x' })).rejects.toThrow(/Invalid route segment/)
    },
  )

  it('a constraint that covers the suffix works', async () => {
    const app = ingenium()
    app.get('/files/:name([a-z]+\\.json)', (ctx) => ctx.params.name)
    expect((await app.inject({ url: '/files/a.json' })).body).toBe('a.json')
    expect((await app.inject({ url: '/files/..%2F..%2Fetc%2Fpasswd' })).status).toBe(404)
  })

  it('types a param only where the router reads one', async () => {
    expectTypeOf<ExtractParams<'/v:version/ping'>>().toEqualTypeOf<Record<string, never>>()
    expectTypeOf<ExtractParams<'/things:batchGet'>>().toEqualTypeOf<Record<string, never>>()
    expectTypeOf<ExtractParams<'/files/a*b'>>().toEqualTypeOf<Record<string, never>>()
    expectTypeOf<ExtractParams<'/v:version/:id'>>().toEqualTypeOf<{ id: string }>()
    expectTypeOf<ExtractParams<':id/x'>['id']>().toEqualTypeOf<string>()
    expectTypeOf<ExtractParams<'/files/*rest'>>().toEqualTypeOf<{ rest: string }>()

    const app = ingenium()
    app.get('/v:version/ping', (ctx) => Object.keys(ctx.params).length)
    expect((await app.inject({ url: '/v:version/ping' })).body).toBe('0')
    expect((await app.inject({ url: '/v2/ping' })).status).toBe(404)
  })
})

describe('small response fixes', () => {
  it('jsonWithEtag(undefined) sends null, as json(undefined) does', async () => {
    const app = ingenium()
    app.get('/', (ctx) => ctx.jsonWithEtag(undefined))
    const res = await app.inject({ url: '/' })
    expect(res.status).toBe(200)
    expect(res.body).toBe('null')
  })
})
