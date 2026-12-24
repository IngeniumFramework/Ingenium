/**
 * A handler that outlives `requestTimeoutMs` must not change the response the
 * client gets for the timeout, however long an async `onError` takes.
 */
import { describe, it, expect, vi } from 'vitest'
import { IngeniumApp } from '../src/app.ts'
import type { IngeniumContext } from '../src/context/context.ts'

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

function slowApp(late: (ctx: IngeniumContext) => unknown): IngeniumApp {
  // The handler writes while `onError` is still running, and `onError` ends
  // inside its own deadline, which is one more `requestTimeoutMs`.
  const app = new IngeniumApp({ requestTimeoutMs: 100 })
  app.get('/', async (ctx) => {
    await sleep(140)
    return late(ctx)
  })
  app.onError(async (_err, ctx) => {
    ctx.status(503).set('x-reason', 'timeout')
    await sleep(80)
  })
  return app
}

describe('late writes during an async onError', () => {
  const late: Record<string, (ctx: IngeniumContext) => unknown> = {
    'status and headers, chained': (ctx) => ctx.status(200).set('x-late', '1').setHeader('x-reason', 'late'),
    cookie: (ctx) => { ctx.cookies.set('sid', 'late') },
    // Returning nothing no longer touches a status that is already set.
    'nothing at all': () => {},
    'a body': () => ({ late: true }),
  }
  for (const [name, write] of Object.entries(late)) {
    it(`${name}: dropped, with a warning for each write`, async () => {
      const warn = vi.spyOn(process, 'emitWarning').mockImplementation(() => {})
      try {
        const res = await slowApp(write).inject({ url: '/' })
        expect(res.status).toBe(503)
        expect(res.headers).toMatchObject({ 'x-reason': 'timeout' })
        expect(res.headers).not.toHaveProperty('x-late')
        expect(res.headers).not.toHaveProperty('set-cookie')
        expect(res.body).toBe('')
        const types = warn.mock.calls.map((call) => (call[1] as { type?: string }).type)
        expect(types).toEqual(name === 'nothing at all' ? [] : ['IngeniumLateWriteWarning'])
      } finally {
        warn.mockRestore()
      }
    })
  }

  it('an app called from inside another timed app still reports its own timeout', async () => {
    const inner = new IngeniumApp({ requestTimeoutMs: 20 })
    inner.get('/', () => sleep(60))
    const outer = new IngeniumApp({ requestTimeoutMs: 1000 })
    outer.get('/', async () => {
      const res = await inner.inject({ url: '/' })
      return { status: res.status, body: res.body }
    })
    const res = await outer.inject({ url: '/' })
    expect(res.json<{ status: number }>().status).toBe(503)
    expect(res.body).toContain('REQUEST_TIMEOUT')
  })

  it('contexts are still reused when nothing timed out', async () => {
    const app = new IngeniumApp({ requestTimeoutMs: 1000, poolSize: 1 })
    const seen = new Set<unknown>()
    app.get('/', (ctx) => { seen.add(ctx); return ctx.status(201).set('x-a', '1') })
    for (let i = 0; i < 3; i++) expect((await app.inject({ url: '/' })).status).toBe(201)
    expect(seen.size).toBe(1)
  })
})
