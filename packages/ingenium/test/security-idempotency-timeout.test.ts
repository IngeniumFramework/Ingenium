import { describe, it, expect, vi } from 'vitest'
import { ingenium, IdempotencyMemoryStore } from '../src/index.ts'
import type { IngeniumContext } from '../src/context/context.ts'
import type { IdempotencyOptions } from '../src/idempotency/types.ts'

const TIMEOUT = 30
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

/** `handler` gets the number of the run; the first run outlives its deadline. */
function setup(handler: (ctx: IngeniumContext, run: number) => unknown, opts: IdempotencyOptions = {}) {
  vi.spyOn(process, 'emitWarning').mockImplementation(() => {})
  let runs = 0
  const app = ingenium({ requestTimeoutMs: TIMEOUT })
  app.use(ingenium.idempotency(opts))
  app.post('/pay', async (ctx) => {
    const run = ++runs
    if (run === 1) await sleep(TIMEOUT * 2)
    return handler(ctx, run)
  })
  const send = async (url = '/pay', body?: string) => {
    const res = await app.inject({
      method: 'POST', url, headers: { authorization: 'a', 'idempotency-key': 'k' }, ...(body ? { body } : {}),
    })
    return { status: res.status, code: res.body.startsWith('{') ? res.json<{ code?: string }>().code : undefined }
  }
  const timeOutFirst = async (url?: string, body?: string) => {
    expect((await send(url, body)).status).toBe(503)
    await sleep(TIMEOUT * 2)
  }
  return { app, send, timeOutFirst, runs: () => runs }
}

describe('security: idempotency when requestTimeoutMs fires', () => {
  it.each<[string, (ctx: IngeniumContext) => unknown]>([
    ['returns a value', () => ({ ok: 1 })],
    ['returns nothing', () => undefined],
    ['calls ctx.json', (ctx) => ctx.json({ ok: 1 }, 201)],
    ['chains ctx.status', (ctx) => ctx.status(201).json({ ok: 1 })],
  ])('a handler that completes late (%s) is never run again', async (_name, handler) => {
    const { send, timeOutFirst, runs } = setup(handler)
    await timeOutFirst()
    for (let i = 0; i < 2; i++) {
      expect(await send()).toEqual({ status: 409, code: 'IDEMPOTENCY_OUTCOME_UNKNOWN' })
    }
    expect(runs()).toBe(1)
  })

  it.each<[string, (ctx: IngeniumContext) => unknown]>([
    ['throws', () => { throw new Error('db down') }],
    ['halts', (ctx) => ctx.halt(502)],
    ['reports a 5xx', (ctx) => ctx.json({}, 502)],
    ['reports a 4xx', (ctx) => ctx.json({}, 400)],
  ])('a handler that fails late (%s) can be retried', async (_name, fail) => {
    const { send, timeOutFirst, runs } = setup((ctx, run) => (run === 1 ? fail(ctx) : { ok: 1 }))
    await timeOutFirst()
    expect((await send()).status).toBe(200)
    expect(runs()).toBe(2)
  })

  it('so it is with problemDetails between the two', async () => {
    vi.spyOn(process, 'emitWarning').mockImplementation(() => {})
    let runs = 0
    // An error handler that is still busy when the late failure arrives.
    const app = ingenium({ requestTimeoutMs: TIMEOUT })
    app.onError(async (_err, ctx) => { await sleep(TIMEOUT * 2); ctx.json({}, 503) })
    app.use(ingenium.idempotency())
    app.use(ingenium.problemDetails())
    app.post('/pay', async () => {
      if (++runs === 1) { await sleep(TIMEOUT + 15); throw new Error('db down') }
      return { ok: 1 }
    })
    const send = () => app.inject({ method: 'POST', url: '/pay', headers: { authorization: 'a', 'idempotency-key': 'k' } })
    expect((await send()).status).toBe(503)
    expect((await send()).status).toBe(200)
  })

  it('retries that arrive meanwhile, and time out themselves, do not run it later', async () => {
    const { send, runs } = setup((_ctx, run) => { if (run === 1) throw new Error('db down'); return { ok: 1 } })
    const first = send()
    await sleep(5)
    const queued = [send(), send()]
    expect((await Promise.all([first, ...queued])).map((r) => r.status)).toEqual([503, 503, 503])
    await sleep(TIMEOUT * 3)
    expect(runs()).toBe(1)
    expect((await send()).status).toBe(200)
  })

  it('a different request under the same key is still a 422', async () => {
    const { send, timeOutFirst } = setup(async (ctx) => ctx.body.text())
    await timeOutFirst('/pay', 'one')
    expect((await send('/pay', 'two')).status).toBe(422)
    expect((await send('/pay?x=1', 'one')).status).toBe(422)
    expect((await send('/pay', 'one')).status).toBe(409)
  })

  it('an unknown path stays a 404', async () => {
    const { app, send } = setup(() => 'x')
    app.use(async (_ctx, next) => { await sleep(TIMEOUT * 2); return next() })
    expect((await send('/nope')).status).toBe(503)
    await sleep(TIMEOUT * 3)
    app.post('/nope', () => 'now it exists')
    expect((await send('/nope')).status).not.toBe(409)
  })

  it('a request that finishes in time is replayed as before', async () => {
    const store = new IdempotencyMemoryStore()
    const app = ingenium({ requestTimeoutMs: 1_000 })
    let runs = 0
    app.use(ingenium.idempotency({ store }))
    app.post('/pay', (ctx) => ctx.set('x-charge', 'ch_1').json({ run: ++runs }, 201))
    const send = () => app.inject({ method: 'POST', url: '/pay', headers: { authorization: 'a', 'idempotency-key': 'k' } })
    await send()
    const again = await send()
    expect([again.status, again.body, again.headers['x-charge']]).toEqual([201, '{"run":1}', 'ch_1'])
    // The observers are gone: the context went back to the pool as usual.
    expect((app as unknown as { pool: { size: number } }).pool.size).toBe(1)
  })
})
