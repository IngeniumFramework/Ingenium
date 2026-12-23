/** `requestTimeoutMs` also covers requests answered by middleware alone. */
import { describe, it, expect } from 'vitest'
import { IngeniumApp } from '../src/app.ts'
import { IngeniumTimeoutError } from '../src/errors.ts'

describe('requestTimeoutMs without a matching route', () => {
  it('times out hanging middleware', async () => {
    const app = new IngeniumApp({ requestTimeoutMs: 20 })
    app.use(() => new Promise(() => {}))
    expect((await app.inject({ url: '/' })).status).toBe(503)
  })

  it('swallows a late jsonWithEtag from the orphan while onError is still running', async () => {
    const app = new IngeniumApp({ requestTimeoutMs: 10 })
    app.get('/', async (ctx) => {
      await new Promise((r) => setTimeout(r, 25))
      ctx.jsonWithEtag({ late: true })
    })
    app.onError(async (_err, ctx) => {
      ctx.json({ timedOut: true }, 503)
      await new Promise((r) => setTimeout(r, 40))
    })
    const res = await app.inject({ url: '/' })
    expect([res.status, res.json()]).toEqual([503, { timedOut: true }])
  })

  it('a timeout error thrown by the handler itself does not cost the context', async () => {
    const app = new IngeniumApp({ poolSize: 1, requestTimeoutMs: 1000 })
    const seen = new Set<unknown>()
    app.get('/', (ctx) => { seen.add(ctx); throw new IngeniumTimeoutError(5) })
    await app.inject({ url: '/' })
    await app.inject({ url: '/' })
    expect(seen.size).toBe(1)
  })
})
