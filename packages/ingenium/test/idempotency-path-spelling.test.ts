import { describe, it, expect } from 'vitest'
import { ingenium } from '../src/index.ts'

// The router reads `/pay`, `/pay/` and `//pay` as one route. The idempotency
// key used the raw path, so a client (or a proxy that normalizes differently
// on a retry) could run the handler once per spelling with a single key.

function setup() {
  const app = ingenium()
  const runs: string[] = []
  app.use(ingenium.idempotency())
  app.post('/pay', () => { runs.push('pay'); return { n: runs.length } })
  app.post('/charge', async (ctx) => { runs.push('charge'); return { n: runs.length, amount: (await ctx.body.json<{ amount: number }>()).amount } })
  app.post('/orders/:id/pay', (ctx) => { runs.push(`order ${ctx.params.id}`); return { n: runs.length } })
  app.post('/files/:name', (ctx) => { runs.push(`file ${ctx.params.name}`); return { n: runs.length } })
  app.post('/files/:name/:part', (ctx) => { runs.push(`file ${ctx.params.name} / ${ctx.params.part}`); return { n: runs.length } })
  const post = (url: string, key = 'k', body?: string) =>
    app.inject({
      method: 'POST',
      url,
      headers: { authorization: 'Bearer t', 'idempotency-key': key, ...(body ? { 'content-type': 'application/json' } : {}) },
      ...(body ? { body } : {}),
    })
  return { post, runs }
}

describe('idempotency: one key covers every spelling of a route', () => {
  it.each([
    [['/pay', '/pay/', '//pay', '/pay//', '///pay/']],
    [['/orders/42/pay', '/orders//42/pay/', '/orders/%34%32/pay', '/orders/4%32/pay']],
    [['/files/a%20b', '/files/a b'.replace(' ', '%20') + '/', '//files/a%20b']],
  ])('%j run the handler once', async (urls) => {
    const { post, runs } = setup()
    const responses = []
    for (const url of urls) responses.push(await post(url))
    expect(responses.map((r) => r.status)).toEqual(urls.map(() => 200))
    expect(runs).toHaveLength(1)
    expect(responses.slice(1).map((r) => r.headers['idempotent-replayed'])).toEqual(urls.slice(1).map(() => 'true'))
    expect(new Set(responses.map((r) => r.body)).size).toBe(1)
  })

  it('still tells different routes apart', async () => {
    const { post, runs } = setup()
    // One segment that contains an encoded slash, against two segments.
    await post('/files/a%2Fb')
    await post('/files/a/b')
    // A literal `%2F` in a name, against an encoded slash.
    await post('/files/a%252Fb')
    await post('/pay')
    expect(runs).toEqual(['file a/b', 'file a / b', 'file a%2Fb', 'pay'])
  })

  it('an escape that cannot be decoded is the text it looks like, as for the router', async () => {
    const { post, runs } = setup()
    await post('/files/a%zz')
    const again = await post('/files/a%25zz')
    expect(runs).toEqual(['file a%zz'])
    expect(again.headers['idempotent-replayed']).toBe('true')
  })

  it('a reused key with another body is refused under every spelling', async () => {
    const { post, runs } = setup()
    const first = await post('/charge', 'k2', '{"amount":100}')
    expect(first.status).toBe(200)
    for (const url of ['/charge', '/charge/', '//charge']) {
      const other = await post(url, 'k2', '{"amount":999}')
      expect(other.status).toBe(422)
      expect(other.json<{ code: string }>().code).toBe('IDEMPOTENCY_KEY_REUSED')
      const same = await post(url, 'k2', '{"amount":100}')
      expect([same.status, same.json()]).toEqual([200, { n: 1, amount: 100 }])
    }
    expect(runs).toEqual(['charge'])
  })

  it('keeps the key that 0.0.6 stored for a plain path', async () => {
    const { buildIdempotencyCacheKey } = await import('../src/idempotency/middleware.ts')
    const store = new Map<string, unknown>()
    const app = ingenium()
    app.use(ingenium.idempotency({
      store: {
        get: async () => null,
        set: async (key, value) => { store.set(key, value) },
        delete: async () => {},
      },
    }))
    app.post('/orders/:id/pay', () => 'ok')
    await app.inject({ method: 'POST', url: '/orders/42/pay/', headers: { authorization: 'Bearer t', 'idempotency-key': 'k' } })
    expect([...store.keys()]).toEqual([buildIdempotencyCacheKey('Bearer t', 'POST', '/orders/42/pay', 'k')])
  })
})
