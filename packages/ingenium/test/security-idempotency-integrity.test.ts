import { describe, it, expect, vi, afterEach } from 'vitest'
import { ingenium, IdempotencyMemoryStore } from '../src/index.ts'
import type { IngeniumContext } from '../src/context/context.ts'
import type { CachedResponse, IdempotencyOptions, IdempotencyStore } from '../src/idempotency/types.ts'

const HEADERS = { authorization: 'Bearer a', 'idempotency-key': 'k' }
const tick = (ms = 5): Promise<void> => new Promise((r) => setTimeout(r, ms))

function setup(handler: (ctx: IngeniumContext) => unknown, opts: IdempotencyOptions = {}) {
  const run = vi.fn(handler)
  const app = ingenium()
  app.use(ingenium.idempotency(opts))
  app.post('/pay', run)
  const send = (body?: unknown, url = '/pay', headers: Record<string, string> = {}) =>
    app.inject({
      method: 'POST',
      url,
      headers: { ...HEADERS, ...headers },
      ...(body === undefined ? {} : { body: body as string }),
    })
  return { app, run, send }
}
afterEach(() => { vi.restoreAllMocks() })

describe('security: idempotency key reuse', () => {
  const pay = async (ctx: IngeniumContext) => ({ paid: (await ctx.body.json<{ amount: number }>()).amount })

  it('a different body under the same key is a 422, not a replay', async () => {
    const { run, send } = setup(pay)
    expect((await send({ amount: 100 })).json()).toEqual({ paid: 100 })
    for (const amount of [999, 5, 1_000_000]) {
      const res = await send({ amount })
      expect(res.status).toBe(422)
      expect(res.json<{ code: string }>().code).toBe('IDEMPOTENCY_KEY_REUSED')
    }
    const retry = await send({ amount: 100 })
    expect(retry.headers['idempotent-replayed']).toBe('true')
    expect(retry.json()).toEqual({ paid: 100 })
    expect(run).toHaveBeenCalledTimes(1)
  })

  it('applies to concurrent requests too', async () => {
    const { run, send } = setup(async (ctx) => { const r = await pay(ctx); await tick(); return r })
    await send({ amount: 0 }, '/pay', { 'idempotency-key': 'warm-up' }) // compose first, so arrival order holds
    const [a, b, c] = await Promise.all([send({ amount: 1 }), send({ amount: 2 }), send({ amount: 1 })])
    expect([a.status, b.status, c.status]).toEqual([200, 422, 200])
    expect(run).toHaveBeenCalledTimes(2) // the warm-up and one payment
  })

  it('compares the query string, which is not part of the key', async () => {
    const { send } = setup((ctx) => ({ paid: ctx.query.get('amount') }))
    await send(undefined, '/pay?amount=1')
    expect((await send(undefined, '/pay?amount=9')).status).toBe(422)
    expect((await send(undefined, '/pay?amount=1')).status).toBe(200)
  })

  it('verifyRequest: false replays regardless', async () => {
    const { send } = setup(pay, { verifyRequest: false })
    await send({ amount: 1 })
    expect((await send({ amount: 2 })).json()).toEqual({ paid: 1 })
  })

  it('does not consume the body before a streaming handler', async () => {
    const { send } = setup(async (ctx) => {
      let n = 0
      for await (const chunk of ctx.body.stream()) n += (chunk as Buffer).length
      return { n }
    })
    expect((await send('hello')).json()).toEqual({ n: 5 })
  })

  it('bookkeeping never reaches the client', async () => {
    const { send } = setup(pay)
    await send({ amount: 1 })
    expect(Object.keys((await send({ amount: 1 })).headers).filter((h) => h.startsWith(':'))).toEqual([])
  })
})

describe('idempotency concurrency', () => {
  it('waiters run one at a time when responses are not cacheable', async () => {
    let active = 0
    let peak = 0
    const { run, send } = setup(async (ctx) => {
      peak = Math.max(peak, ++active)
      await tick(2)
      active--
      ctx.json({}, 500)
    })
    await Promise.all(Array.from({ length: 6 }, () => send()))
    expect(run).toHaveBeenCalledTimes(6)
    expect(peak).toBe(1)
  })

  it('the first success ends the queue', async () => {
    let calls = 0
    const { run, send } = setup(async (ctx) => { await tick(1); ctx.json({}, ++calls < 3 ? 500 : 201) })
    const all = await Promise.all(Array.from({ length: 6 }, () => send()))
    expect(run).toHaveBeenCalledTimes(3)
    expect(all.filter((r) => r.status === 201)).toHaveLength(4)
  })

  it('a slow store lookup cannot let the handler run twice', async () => {
    const memory = new IdempotencyMemoryStore()
    let lookups = 0
    const store: IdempotencyStore = {
      // The second lookup answers "missing" long after the first request is done.
      get: async (key) => { const hit = await memory.get(key); if (lookups++ === 1) await tick(30); return hit },
      set: (key, value, ttl) => memory.set(key, value, ttl),
      delete: (key) => memory.delete(key),
    }
    const { run, send } = setup(async () => { await tick(5); return { ok: 1 } }, { store })
    await Promise.all([send(), send()])
    expect(run).toHaveBeenCalledTimes(1)
  })

  it('a throwing handler releases the key', async () => {
    let calls = 0
    const { send } = setup(() => { if (calls++ === 0) throw new Error('x'); return { ok: 1 } })
    expect((await send()).status).toBe(500)
    expect((await send()).status).toBe(200)
  })
})

describe('idempotency outcomes', () => {
  it('a handler that returns nothing (204) is not run again', async () => {
    const { run, send } = setup(() => undefined)
    expect((await send()).status).toBe(204)
    const again = await send()
    expect(again.status).toBe(204)
    expect(again.headers['idempotent-replayed']).toBe('true')
    expect(run).toHaveBeenCalledTimes(1)
  })

  it('a 404 for an unknown path is not remembered as a 204', async () => {
    const { app, send } = setup(() => 'x')
    for (let i = 0; i < 2; i++) expect((await send(undefined, '/later')).status).toBe(404)
    const later = vi.fn(() => 'ran')
    app.post('/later', later)
    expect((await send(undefined, '/later')).body).toBe('ran')
    expect(later).toHaveBeenCalledTimes(1)
  })

  it.each([408, 425, 429])('%s means "retry", so it is not stored', async (status) => {
    let calls = 0
    const { send } = setup((ctx) => ctx.json({}, calls++ === 0 ? status : 200))
    await send()
    expect((await send()).status).toBe(200)
  })

  it('a store that fails to save does not fail the completed request', async () => {
    const warn = vi.spyOn(process, 'emitWarning').mockImplementation(() => {})
    const store: IdempotencyStore = {
      get: async () => null,
      set: async () => { throw new Error('redis down') },
      delete: async () => {},
    }
    const { send } = setup(() => ({ ok: 1 }), { store })
    expect((await send()).status).toBe(200)
    await send()
    expect(warn.mock.calls.filter((c) => String(c[0]).includes('redis down'))).toHaveLength(1)
  })

  it('a store that fails to look up stops the request before the handler', async () => {
    const store: IdempotencyStore = {
      get: async () => { throw new Error('redis down') },
      set: async () => {},
      delete: async () => {},
    }
    const { run, send } = setup(() => 'x', { store })
    expect((await send()).status).toBe(500)
    expect(run).not.toHaveBeenCalled()
  })

  it('a replay keeps the headers outer middleware set for this request', async () => {
    const app = ingenium()
    let n = 0
    app.use(ingenium.cors({ origin: true }))
    app.use((ctx, next) => { ctx.set('x-request-id', String(++n)); return next() })
    app.use(ingenium.idempotency())
    app.post('/pay', (ctx) => { ctx.set('x-charge', 'ch_1'); return 'ok' })
    const send = (origin: string) =>
      app.inject({ method: 'POST', url: '/pay', headers: { ...HEADERS, origin } })
    await send('https://a.example')
    expect((await send('https://b.example')).headers).toMatchObject({
      'access-control-allow-origin': 'https://b.example',
      'x-request-id': '2',
      'x-charge': 'ch_1',
      'idempotent-replayed': 'true',
    })
  })

  it('Set-Cookie is not retained in the store', async () => {
    const store = new IdempotencyMemoryStore()
    const set = vi.spyOn(store, 'set')
    const { send } = setup((ctx) => { ctx.cookies.set('sid', 'secret'); return 'x' }, { store })
    await send()
    expect(JSON.stringify(set.mock.calls[0]![1])).not.toContain('secret')
  })

  it.each([NaN, Infinity, 0, -1])('ttlSeconds %s throws', (ttlSeconds) => {
    expect(() => ingenium.idempotency({ ttlSeconds })).toThrow(/ttlSeconds/)
  })
})

describe('security: IdempotencyMemoryStore is bounded', () => {
  const entry = (body: string): CachedResponse => ({ statusCode: 200, headers: {}, body })

  it('evicts the oldest entry past maxEntries', async () => {
    const store = new IdempotencyMemoryStore({ maxEntries: 2 })
    for (const k of ['a', 'b', 'c']) await store.set(k, entry(k), 1000)
    expect(store.size).toBe(2)
    expect(await store.get('a')).toBeNull()
    expect((await store.get('c'))?.body).toBe('c')
    store.destroy()
  })

  it('evicts by bytes, and skips a response that could never fit', async () => {
    const store = new IdempotencyMemoryStore({ maxBytes: 5_000 })
    for (const k of ['a', 'b', 'c', 'd']) await store.set(k, entry('x'.repeat(1_500)), 1000)
    expect(store.size).toBe(2)
    await store.set('huge', entry('x'.repeat(10_000)), 1000)
    expect(await store.get('huge')).toBeNull()
    expect(await store.get('d')).not.toBeNull()
    store.destroy()
  })

  it('rejects unusable limits', () => {
    for (const n of [0, -1, NaN, Infinity]) {
      expect(() => new IdempotencyMemoryStore({ maxEntries: n })).toThrow(RangeError)
      expect(() => new IdempotencyMemoryStore({ maxBytes: n })).toThrow(RangeError)
    }
  })
})
