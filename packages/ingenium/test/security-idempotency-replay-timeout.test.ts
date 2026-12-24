import { describe, it, expect, vi } from 'vitest'
import { ingenium } from '../src/index.ts'
import type { CachedResponse, IdempotencyStore } from '../src/idempotency/types.ts'

// A retry that waits for the original request can time out while it waits. Its
// client is then answered 503 by the error boundary. When the original finishes
// a moment later, the waiting retry must not write the replay over that answer:
// with an `onError` that takes a while, the boundary would find a response
// already written and send it in place of its own.

const TIMEOUT = 600
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))
const headers = { authorization: 'Bearer t', 'idempotency-key': 'k' }

describe('security: idempotency replay onto a request that already timed out', () => {
  it('a waiter that timed out keeps the 503 from a slow onError', async () => {
    vi.spyOn(process, 'emitWarning').mockImplementation(() => {})
    const app = ingenium({ requestTimeoutMs: TIMEOUT })
    // The retry reaches the idempotency check late, so that its own deadline
    // (at 600 ms) comes before the original has finished (at 750 ms), although
    // the original stays within its own (it runs for 450 ms).
    app.use(async (ctx, next) => {
      if (ctx.headers['x-late']) await sleep(400)
      return next()
    })
    app.use(ingenium.idempotency())
    let runs = 0
    app.post('/pay', async (ctx) => {
      runs++
      await sleep(450)
      ctx.set('location', '/payments/1')
      return ctx.json({ paid: true }, 201)
    })
    // Returns its body, as most handlers do: the boundary then only writes it
    // if nothing was written in the meantime. Still running when the original
    // finishes.
    app.onError(async (err) => {
      await sleep(300)
      return { error: (err as { code?: string }).code ?? 'unknown' }
    })

    const retry = app.inject({ method: 'POST', url: '/pay', headers: { ...headers, 'x-late': '1' } })
    await sleep(300)
    const original = app.inject({ method: 'POST', url: '/pay', headers })

    const [late, first] = await Promise.all([retry, original])
    expect([first.status, first.json()]).toEqual([201, { paid: true }])
    expect(late.status).toBe(503)
    expect(late.json()).toEqual({ error: 'REQUEST_TIMEOUT' })
    expect(late.headers['idempotent-replayed']).toBeUndefined()
    expect(late.headers['location']).toBeUndefined()
    expect(runs).toBe(1)
  })

  it('a store lookup that outlasts the deadline does not replay either', async () => {
    vi.spyOn(process, 'emitWarning').mockImplementation(() => {})
    const cached: CachedResponse = { statusCode: 201, headers: { location: '/payments/1' }, body: '{"paid":true}' }
    const store: IdempotencyStore = {
      get: async () => { await sleep(TIMEOUT + 150); return cached },
      set: async () => {},
      delete: async () => {},
    }
    const app = ingenium({ requestTimeoutMs: TIMEOUT })
    app.use(ingenium.idempotency({ store }))
    app.post('/pay', () => ({ paid: true }))
    app.onError(async (err, ctx) => {
      await sleep(300)
      ctx.json({ error: (err as { code?: string }).code ?? 'unknown' }, (err as { statusCode?: number }).statusCode ?? 500)
    })
    const res = await app.inject({ method: 'POST', url: '/pay', headers })
    expect(res.status).toBe(503)
    expect(res.json()).toEqual({ error: 'REQUEST_TIMEOUT' })
    expect(res.headers['location']).toBeUndefined()
  })
})
