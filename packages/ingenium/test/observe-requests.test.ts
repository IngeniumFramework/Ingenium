/**
 * `observeRequests()`: the seam under `accessLog()` and `ingenium-otel`, and
 * the proof that an app without an observer pays nothing for it.
 */
import { AsyncLocalStorage } from 'node:async_hooks'
import { describe, expect, it, vi } from 'vitest'
import {
  accessLog,
  IngeniumApp,
  IngeniumContext,
  observeRequests,
  requestId,
  type InjectRequest,
  type RequestSummary,
} from '../src/index.ts'
import { delay } from './transport-helpers.ts'

interface Internals {
  _useFastPath: boolean
  _hasWrappers: boolean
  _wrapped: unknown
}
const internals = (app: IngeniumApp): Internals => app as unknown as Internals

/** The same routes on every app under comparison. */
function routes(app: IngeniumApp): IngeniumApp {
  app.use('/scoped', (ctx, next) => {
    ctx.set('x-scoped', '1')
    return next()
  })
  app.get('/', () => ({ ok: true }))
  app.get('/users/:id', (ctx) => ({ id: ctx.params.id }))
  app.get('/scoped/x', () => 'scoped')
  app.post('/echo', async (ctx) => ctx.json(await ctx.body.json()))
  app.get('/throw', () => {
    throw new Error('boom')
  })
  app.get('/halt', (ctx) => ctx.halt(403, 'no'))
  app.get('/empty', () => undefined)
  return app
}

const REQUESTS: InjectRequest[] = [
  { url: '/' },
  { url: '/users/7?x=1' },
  { url: '/scoped/x' },
  { method: 'POST', url: '/echo', body: { a: 1 } },
  { method: 'POST', url: '/echo', body: '{bad' },
  { url: '/throw' },
  { url: '/halt' },
  { url: '/empty' },
  { url: '/missing' },
  { method: 'DELETE', url: '/empty' },
  { method: 'HEAD', url: '/users/7' },
]

describe('an app without an observer', () => {
  it('takes the fast path exactly as before, and never stamps a route', async () => {
    const app = routes(new IngeniumApp())
    const seen: (string | null)[] = []
    app.get('/route', (ctx) => {
      seen.push(ctx._route)
      return 'ok'
    })
    for (const request of REQUESTS) await app.inject(request)
    await app.inject({ url: '/route' })
    expect(internals(app)).toMatchObject({ _useFastPath: true, _hasWrappers: false, _wrapped: null })
    expect(seen).toEqual([null])
  })

  it('stays on the fast path with requestId(), which is plain middleware', async () => {
    const app = routes(new IngeniumApp())
    app.use(requestId())
    await app.inject({ url: '/' })
    expect(internals(app)).toMatchObject({ _useFastPath: true, _hasWrappers: false })
  })

  it('is not slowed by an observer on another app in the same process', async () => {
    const observed = routes(new IngeniumApp())
    observeRequests(observed, { start: () => undefined, end: () => {} })
    const plain = routes(new IngeniumApp())
    await observed.inject({ url: '/' })
    await plain.inject({ url: '/' })
    expect(internals(plain)._useFastPath).toBe(true)
    expect(internals(observed)._useFastPath).toBe(false)
  })

  it('a hand-built context goes through handle() on the fast path untouched', async () => {
    const app = routes(new IngeniumApp())
    const ctx = new IngeniumContext()
    ctx.path = '/users/9'
    ctx.url = '/users/9'
    await app.handle(ctx)
    expect(ctx._statusCode).toBe(200)
    expect(ctx._route).toBeNull()
    expect(internals(app)._useFastPath).toBe(true)
  })
})

describe('an app with an observer', () => {
  it('leaves the fast path and answers every request the same as before', async () => {
    const plain = routes(new IngeniumApp())
    const observed = routes(new IngeniumApp())
    await observed.register(accessLog({ logger: { info() {} } }))
    for (const request of REQUESTS) {
      const a = await plain.inject(request)
      const b = await observed.inject(request)
      expect([b.status, b.headers, b.body], request.url).toEqual([a.status, a.headers, a.body])
    }
    expect([internals(plain)._useFastPath, internals(observed)._useFastPath]).toEqual([true, false])
  })

  it('reports start, settled and end once each, in that order, with a summary', async () => {
    const calls: string[] = []
    const summaries: RequestSummary[] = []
    const app = routes(new IngeniumApp())
    observeRequests<{ url: string }>(app, {
      start(ctx) {
        calls.push(`start ${ctx.url}`)
        return { url: ctx.url }
      },
      settled(state, ctx) {
        calls.push(`settled ${state.url} ${ctx._statusCode}`)
      },
      end(state, summary) {
        calls.push(`end ${state.url}`)
        summaries.push(summary)
      },
    })
    await app.inject({ url: '/users/7?x=1' })
    await app.inject({ url: '/throw' })
    expect(calls).toEqual([
      'start /users/7?x=1',
      'settled /users/7?x=1 200',
      'end /users/7?x=1',
      'start /throw',
      'settled /throw 500',
      'end /throw',
    ])
    expect(summaries[0]).toEqual({
      method: 'GET',
      path: '/users/7',
      route: '/users/:id',
      status: 200,
      outcome: 'ok',
      error: undefined,
      durationMs: expect.any(Number),
      bytes: 10,
    })
    expect(summaries[1]).toMatchObject({ route: '/throw', status: 500, outcome: 'error' })
    expect((summaries[1]!.error as Error).message).toBe('boom')
  })

  it('around runs the whole request, hooks and error handler included, inside it', async () => {
    const store = new AsyncLocalStorage<string>()
    const seen: Record<string, string | undefined> = {}
    const app = new IngeniumApp({ requestTimeoutMs: 1_000 })
    observeRequests<string>(app, {
      start: (ctx) => `req:${ctx.path}`,
      around: (state, next) => store.run(state, next),
      end: () => {},
    })
    app.hooks.onRequest(() => void (seen.hook = store.getStore()))
    app.use((_ctx, next) => {
      seen.middleware = store.getStore()
      return next()
    })
    app.onError((_err, ctx) => {
      seen.onError = store.getStore()
      ctx.json({}, 500)
    })
    app.get('/x', async () => {
      await delay(1)
      seen.handler = store.getStore()
      throw new Error('boom')
    })
    await app.inject({ url: '/x' })
    expect(seen).toEqual({ hook: 'req:/x', middleware: 'req:/x', handler: 'req:/x', onError: 'req:/x' })
    expect(store.getStore()).toBeUndefined()
  })

  it('runs the request exactly once whatever around does with next', async () => {
    const emit = vi.spyOn(process, 'emitWarning').mockImplementation(() => {})
    try {
      for (const around of [
        async () => {}, // never calls next
        async (_s: unknown, next: () => Promise<void>) => {
          await next()
          await next() // calls it twice
        },
        async (_s: unknown, next: () => Promise<void>) => {
          await next()
          throw new Error('after')
        },
        () => {
          throw new Error('before')
        },
      ]) {
        let runs = 0
        let ends = 0
        const app = new IngeniumApp()
        observeRequests(app, { start: () => undefined, around: around as never, end: () => void ends++ })
        app.get('/', () => {
          runs++
          return 'ok'
        })
        const res = await app.inject({ url: '/' })
        expect([res.status, res.body, runs, ends]).toEqual([200, 'ok', 1, 1])
      }
    } finally {
      emit.mockRestore()
    }
  })

  it('an observer that throws in start, settled or end never fails a request', async () => {
    const warnings: string[] = []
    const emit = vi.spyOn(process, 'emitWarning').mockImplementation((w) => void warnings.push(String(w)))
    try {
      for (const stage of ['start', 'settled', 'end'] as const) {
        const app = new IngeniumApp()
        const fail = (name: string) => () => {
          if (name === stage) throw new Error(`${name} failed`)
        }
        observeRequests(app, { start: fail('start'), settled: fail('settled'), end: fail('end') })
        app.get('/', () => 'ok')
        for (let i = 0; i < 2; i++) expect((await app.inject({ url: '/' })).body).toBe('ok')
      }
      expect(warnings).toEqual([
        'ingenium: request observer start() threw: start failed',
        'ingenium: request observer settled() threw: settled failed',
        'ingenium: request observer end() threw: end failed',
      ])
    } finally {
      emit.mockRestore()
    }
  })

  it('nests observers in registration order, the first outermost', async () => {
    const order: string[] = []
    const app = new IngeniumApp()
    for (const name of ['a', 'b']) {
      observeRequests(app, {
        start: () => void order.push(`${name} start`),
        end: () => void order.push(`${name} end`),
      })
    }
    app.get('/', () => void order.push('handler'))
    await app.inject({ url: '/' })
    expect(order).toEqual(['a start', 'b start', 'handler', 'b end', 'a end'])
  })

  it('sees ctx.ip resolved through trustProxy, in start as well', async () => {
    const ips: string[] = []
    const app = new IngeniumApp({ trustProxy: 1 })
    observeRequests(app, { start: (ctx) => void ips.push(ctx.ip), end: () => {} })
    app.get('/', (ctx) => ctx.ip)
    const res = await app.inject({ url: '/', headers: { 'x-forwarded-for': '203.0.113.7' }, remoteAddress: '10.0.0.1' })
    expect([ips, res.body]).toEqual([['203.0.113.7'], '203.0.113.7'])
  })

  it('a composition that fails between the two passes of handle() does not unhook the context', async () => {
    const seen: string[] = []
    let breakCompose = false
    let fail = false
    const app = new IngeniumApp()
    observeRequests(app, {
      start() {
        // Registering anything marks the app dirty, so the pass of `handle()`
        // that follows the wrappers has to compose again.
        if (breakCompose) {
          breakCompose = false
          fail = true
          app.get('/late', () => 'late')
        }
        seen.push('start')
      },
      end: (_state, summary) => void seen.push(`end ${summary.status}`),
    })
    app.hooks.onCompose(() => {
      if (fail) throw new Error('compose failed')
    })
    app.get('/', () => 'ok')

    // One context for all three requests, as the pool would hand it out.
    const ctx = new IngeniumContext()
    await app.handle(ctx)
    expect(ctx._statusCode).toBe(200)

    ctx.reset()
    breakCompose = true
    await app.handle(ctx)
    expect(ctx._statusCode).toBe(500)

    fail = false
    ctx.reset()
    await app.handle(ctx)
    expect(ctx._statusCode).toBe(200)
    // The third request is observed like the first: the second one did not
    // leave the context marked as already past the observers.
    expect(seen).toEqual(['start', 'end 200', 'start', 'end 500', 'start', 'end 200'])
  })

  it('the seam alone, without the hook observeRequests adds, leaves the fast path too', async () => {
    // `observeRequests` also registers an onError hook, which by itself would
    // take the app off the fast path. The wrapper must not depend on that.
    const order: string[] = []
    const app = new IngeniumApp()
    ;(app as unknown as { _wrapDispatch(w: (ctx: IngeniumContext, next: () => Promise<void>) => Promise<void>): void })._wrapDispatch(
      async (ctx, next) => {
        order.push('before')
        await next()
        order.push(`after ${ctx._statusCode} ${String(ctx._route)}`)
      },
    )
    app.get('/a/:id', () => {
      order.push('handler')
      throw new Error('boom')
    })
    const res = await app.inject({ url: '/a/1' })
    expect(res.status).toBe(500)
    expect(order).toEqual(['before', 'handler', 'after 500 /a/:id'])
    expect(internals(app)).toMatchObject({ _useFastPath: false, _hasWrappers: true })
  })

  it('a body that claims to be a stream and is not: reported once, and not what breaks the request', async () => {
    const summaries: RequestSummary[] = []
    const app = new IngeniumApp()
    observeRequests(app, { start: () => undefined, end: (_s, summary) => void summaries.push(summary) })
    app.get('/', (ctx) => {
      ctx._body = { kind: 'stream', data: { not: 'a stream' } as never }
      ctx._written = true
    })
    const ctx = new IngeniumContext()
    // Dispatch itself completes; it is the transport that cannot send this.
    await expect(app.handle(ctx)).resolves.toBeUndefined()
    expect(summaries).toHaveLength(1)
    expect(summaries[0]).toMatchObject({ outcome: 'error', bytes: null })
    expect(summaries[0]!.error).toBeInstanceOf(TypeError)
  })

  it('validates its arguments', () => {
    const app = new IngeniumApp()
    expect(() => observeRequests(app, {} as never)).toThrow(TypeError)
    expect(() => observeRequests(app, null as never)).toThrow(TypeError)
    expect(() => observeRequests({ hooks: app.hooks } as never, { start() {}, end() {} })).toThrow(
      /must be registered on the app itself/,
    )
  })
})
