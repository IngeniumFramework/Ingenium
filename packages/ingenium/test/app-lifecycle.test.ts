/** Composition, listen/close and re-listen behaviour of the app itself. */
import { describe, it, expect } from 'vitest'
import { IngeniumApp, type InjectRequest } from '../src/app.ts'
import { Router } from '../src/router/router.ts'

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

describe('composition', () => {
  it('concurrent first requests run onCompose once', async () => {
    const app = new IngeniumApp()
    let runs = 0
    app.hooks.onCompose(async () => { runs++; await sleep(5) })
    app.get('/', () => 'ok')
    const all = await Promise.all([1, 2, 3].map(() => app.inject({ url: '/' })))
    expect(all.map((r) => r.status)).toEqual([200, 200, 200])
    expect(runs).toBe(1)
  })

  it('hooks, decorators and mounted-router changes after the first request take effect', async () => {
    const app = new IngeniumApp()
    const router = new Router()
    const inner = new Router()
    router.use('/inner', inner)
    app.use('/r', router)
    app.get('/', (ctx) => ({ a: (ctx as { a?: number }).a, b: (ctx as { b?: number }).b }))
    await app.inject({ url: '/' })

    const calls: string[] = []
    app.hooks.onRequest(() => { calls.push('request') })
    app.decorate('a', () => 1)
    app.decorateRequest('b', () => 2)
    expect((await app.inject({ url: '/' })).json()).toEqual({ a: 1, b: 2 })
    expect(calls).toEqual(['request'])

    inner.get('/x', () => 'open')
    expect((await app.inject({ url: '/r/inner/x' })).status).toBe(200)
    inner.use((ctx) => ctx.text('denied', 401))
    expect((await app.inject({ url: '/r/inner/x' })).status).toBe(401)
  })

  it('a composition failure reaches the client as a 500, not a rejected dispatch', async () => {
    const app = new IngeniumApp()
    app.get('/', () => 'ok')
    const server = await app.listen(0)
    try {
      app.get('/a/:x', () => 1)
      app.get('/a/:y', () => 1)
      const res = await fetch(`http://127.0.0.1:${server.port}/`)
      expect(res.status).toBe(500)
      expect(((await res.json()) as { code: string }).code).toBe('INTERNAL_ERROR')
    } finally {
      await server.close({ gracefulTimeoutMs: 50 })
    }
  })
})

describe('dispatch fast path', () => {
  it('gives the same responses as the full path', async () => {
    const build = (full: boolean): IngeniumApp => {
      const app = new IngeniumApp({ cookieSecrets: 'k', ...(full ? { requestTimeoutMs: 5000 } : {}) })
      if (full) {
        app.hooks.onRequest(() => {})
        app.decorate('unused', () => 1)
      }
      app.use(async (ctx, next) => { ctx.set('x-mw', '1'); await next() })
      app.use('/scoped', (ctx) => ctx.text('denied', 401))
      app.get('/users/:id', (ctx) => ({ id: ctx.params.id, q: ctx.query.get('q') }))
      app.get('/:any/x', () => 'any')
      app.post('/echo', (ctx) => ctx.body.json())
      app.get('/throw', () => { throw new Error('boom') })
      app.get('/halt', (ctx) => ctx.halt(418, { tea: true }))
      app.get('/cookie', (ctx) => { ctx.cookies.set('a', 'b', { signed: true }); return 'ok' })
      app.get('/empty', () => {})
      return app
    }
    const fast = build(false)
    const full = build(true)
    const requests: InjectRequest[] = [
      { url: '/users/7?q=1' },
      { url: '/scoped/x' },
      { url: '/other/x' },
      { method: 'POST', url: '/echo', body: { a: 1 } },
      { method: 'POST', url: '/echo', body: '{bad' },
      { url: '/throw' },
      { url: '/halt' },
      { url: '/cookie' },
      { url: '/empty' },
      { url: '/missing' },
      { method: 'DELETE', url: '/empty' },
      { method: 'HEAD', url: '/users/7' },
    ]
    for (const request of requests) {
      const a = await fast.inject(request)
      const b = await full.inject(request)
      expect([a.status, a.headers, a.body], request.url).toEqual([b.status, b.headers, b.body])
    }
    const flag = (app: IngeniumApp): boolean => (app as unknown as { _useFastPath: boolean })._useFastPath
    expect([flag(fast), flag(full)]).toEqual([true, false])
  })

  it('is taken by a plain app, and ctx.queue works on it', async () => {
    const app = new IngeniumApp()
    const done: unknown[] = []
    app.queue<number>('jobs', async (job) => { done.push(job.data) })
    app.get('/', async (ctx) => { await ctx.queue<number>('jobs').add(7); return 'ok' })
    app.get('/typo', async (ctx) => { ctx.queue('nope') })
    expect((await app.inject({ url: '/' })).status).toBe(200)
    expect((app as unknown as { _useFastPath: boolean })._useFastPath).toBe(true)
    await sleep(20)
    expect(done).toEqual([7])
    const typo = await app.inject({ url: '/typo' })
    expect(typo.json<{ error: string }>().error).toBe(
      'ingenium: queue "nope" is not registered (call app.queue("nope", ...) first)',
    )
    await app.queues.drainAll(100)
  })
})

describe('listen and close', () => {
  it('two concurrent listen() calls bind once', async () => {
    const app = new IngeniumApp()
    const results = await Promise.allSettled([app.listen(0), app.listen(0)])
    expect(results.map((r) => r.status)).toEqual(['fulfilled', 'rejected'])
    const server = (results[0] as PromiseFulfilledResult<Awaited<ReturnType<typeof app.listen>>>).value
    await server.close()
  })

  it('a failed bind leaves the app re-listenable', async () => {
    const a = await new IngeniumApp().listen(0)
    const app = new IngeniumApp()
    await expect(app.listen(a.port)).rejects.toThrow()
    const b = await app.listen(0)
    await b.close()
    await a.close()
  })

  it('queues and crons work again after close() and a new listen()', async () => {
    const app = new IngeniumApp({ queueDrainTimeoutMs: 100 })
    const done: unknown[] = []
    app.queue<number>('jobs', async (job) => { done.push(job.data) })
    app.cron('0 0 1 1 *', () => {})
    app.get('/', async (ctx) => { await ctx.queue<number>('jobs').add(1); return 'ok' })
    const started = (): boolean => (app.crons as unknown as { started: boolean }).started

    const first = await app.listen(0)
    expect(started()).toBe(true)
    await first.close({ gracefulTimeoutMs: 50 })
    expect(started()).toBe(false)

    const second = await app.listen(0)
    expect(started()).toBe(true)
    // A repeated close() of the old handle must not stop the new server.
    await first.close()
    expect(started()).toBe(true)
    expect((await app.inject({ url: '/' })).status).toBe(200)
    await sleep(20)
    expect(done).toEqual([1])
    await second.close({ gracefulTimeoutMs: 50 })
  })

  it('a recompose after close() does not restart background work', async () => {
    const app = new IngeniumApp({ queueDrainTimeoutMs: 100 })
    app.cron('0 0 1 1 *', () => {})
    const server = await app.listen(0)
    await server.close({ gracefulTimeoutMs: 50 })
    app.get('/late', () => 'ok')
    await app.inject({ url: '/late' })
    expect((app.crons as unknown as { started: boolean }).started).toBe(false)
  })
})
