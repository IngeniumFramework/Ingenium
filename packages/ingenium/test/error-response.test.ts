/** What the client receives when a handler fails halfway through a response. */
import { Readable } from 'node:stream'
import { describe, it, expect } from 'vitest'
import { IngeniumApp, type IngeniumErrorHandler } from '../src/app.ts'
import { IngeniumNotFoundError, IngeniumPayloadTooLargeError } from '../src/errors.ts'
import type { IngeniumHandler } from '../src/middleware/types.ts'

function appWith(handler: IngeniumHandler, onError?: IngeniumErrorHandler): IngeniumApp {
  const app = new IngeniumApp()
  app.get('/', handler)
  if (onError) app.onError(onError)
  return app
}

describe('error boundary: response reset', () => {
  it('drops headers about the abandoned body and keeps the rest', async () => {
    const res = await appWith((ctx) => {
      ctx
        .set('content-type', 'text/csv')
        .set('content-length', '5')
        .set('content-encoding', 'gzip')
        .set('etag', '"v1"')
        .set('cache-control', 'public, max-age=3600')
        .set('set-cookie', ['a=1', 'b=2'])
        .set('vary', 'origin')
        .set('access-control-allow-origin', 'https://a.example')
      throw new Error('boom')
    }).inject({ url: '/' })
    expect(res.status).toBe(500)
    expect(res.headers).toEqual({
      'content-type': 'application/json; charset=utf-8',
      'set-cookie': ['a=1', 'b=2'],
      vary: 'origin',
      'access-control-allow-origin': 'https://a.example',
    })
  })

  it('keeps a cache-control that forbids reuse', async () => {
    for (const value of ['no-store', 'private, no-store', 'max-age=0, No-Cache']) {
      const res = await appWith((ctx) => {
        ctx.set('cache-control', value)
        throw new Error('boom')
      }).inject({ url: '/' })
      expect(res.headers['cache-control']).toBe(value)
    }
  })

  // The lifetime was meant for the page, not for the error that replaced it:
  // see error-response-cache-lifetime.test.ts.
  it('keeps `private` but not the lifetime next to it', async () => {
    const res = await appWith((ctx) => {
      ctx.set('cache-control', 'private, max-age=60')
      throw new Error('boom')
    }).inject({ url: '/' })
    expect(res.headers['cache-control']).toBe('private')
  })

  it('destroys a stream body that will never be sent', async () => {
    const source = new Readable({ read() {} })
    const app = new IngeniumApp()
    app.use(async (_ctx, next) => {
      await next()
      throw new Error('late')
    })
    app.get('/', (ctx) => ctx.stream(source))
    expect((await app.inject({ url: '/' })).status).toBe(500)
    expect(source.destroyed).toBe(true)
  })

  it('a stream that fails before the adapter attaches does not crash the process', async () => {
    const app = new IngeniumApp()
    app.after(() => new Promise((resolve) => setTimeout(resolve, 5)))
    app.get('/', (ctx) => {
      const source = new Readable({ read() {} })
      ctx.stream(source)
      source.destroy(new Error('ENOENT'))
    })
    // Without a listener this would surface as an uncaught exception.
    await expect(app.inject({ url: '/' })).rejects.toThrow('ENOENT')
  })

  it('answers 500 when the error itself cannot be serialized', async () => {
    const res = await appWith((ctx) => ctx.halt(422, { n: 1n })).inject({ url: '/' })
    expect(res.status).toBe(500)
    expect(res.json()).toEqual({ error: 'Internal Server Error', code: 'INTERNAL_ERROR' })
  })

  it('answers 500 when the halt status is not a valid final status', async () => {
    for (const status of [NaN, 0, 100, 12345]) {
      expect((await appWith((ctx) => ctx.halt(status)).inject({ url: '/' })).status).toBe(500)
    }
  })

  it('closes the connection on 413', async () => {
    const res = await appWith(() => { throw new IngeniumPayloadTooLargeError() }).inject({ url: '/' })
    expect(res.status).toBe(413)
    expect(res.headers.connection).toBe('close')
  })
})

describe('app.onError', () => {
  const boom = (): never => { throw new IngeniumNotFoundError('gone') }

  it('reflects a returned value with the status of the error', async () => {
    const res = await appWith(boom, () => ({ message: 'nope' })).inject({ url: '/' })
    expect(res.status).toBe(404)
    expect(res.json()).toEqual({ message: 'nope' })
  })

  it('uses 500 for errors without a status, and a status the handler set', async () => {
    const plain = (): never => { throw new Error('x') }
    expect((await appWith(plain, () => 'sorry').inject({ url: '/' })).status).toBe(500)
    const teapot: IngeniumErrorHandler = (_err, ctx) => {
      ctx.status(418)
      return 'short'
    }
    const res = await appWith(plain, teapot).inject({ url: '/' })
    expect([res.status, res.body]).toEqual([418, 'short'])
  })

  it('never adopts an invalid halt status', async () => {
    const res = await appWith((ctx) => ctx.halt(NaN), () => 'x').inject({ url: '/' })
    expect(res.status).toBe(500)
  })

  it('falls back to the default boundary when the handler does nothing', async () => {
    let seen: unknown
    const res = await appWith(boom, (err) => { seen = err }).inject({ url: '/' })
    expect(seen).toBeInstanceOf(IngeniumNotFoundError)
    expect(res.status).toBe(404)
    expect(res.json()).toEqual({ error: 'gone', code: 'NOT_FOUND' })
  })

  it('a header-only handler still gets the default body', async () => {
    const res = await appWith(boom, (_err, ctx) => ctx.set('x-trace', '1')).inject({ url: '/' })
    expect(res.headers['x-trace']).toBe('1')
    expect(res.json()).toEqual({ error: 'gone', code: 'NOT_FOUND' })
  })

  it('a status without a body is respected', async () => {
    const res = await appWith(boom, (_err, ctx) => { ctx.status(410) }).inject({ url: '/' })
    expect([res.status, res.body]).toEqual([410, ''])
  })

  it('a handler that fails after writing does not leave its headers behind', async () => {
    const res = await appWith(boom, (_err, ctx) => {
      ctx.set('content-length', '3').html('<p>')
      throw new Error('again')
    }).inject({ url: '/' })
    expect(res.status).toBe(500)
    expect(res.headers).toEqual({ 'content-type': 'application/json; charset=utf-8' })
  })
})

describe('ctx.json edge values', () => {
  it('sends null for undefined and 500 for a function or symbol', async () => {
    const res = await appWith((ctx) => ctx.json(undefined)).inject({ url: '/' })
    expect([res.status, res.body]).toEqual([200, 'null'])
    for (const value of [() => 1, Symbol('x')]) {
      const bad = await appWith((ctx) => ctx.json(value)).inject({ url: '/' })
      expect(bad.status).toBe(500)
      expect(bad.json<{ code: string }>().code).toBe('UNSERIALIZABLE_RESPONSE')
    }
  })
})
