import { describe, it, expect, vi, afterEach } from 'vitest'
import { IngeniumQueue } from 'ingenium'
import { RedisQueueStore, type RedisQueueStoreOptions } from '../src/queue.ts'
import { FakeRedisClient } from './fake-client.ts'

/** Ordering, damaged data, crashed workers and ownership of redelivered jobs. */

const K = 'ingenium:queue:'

function setup(opts: Partial<RedisQueueStoreOptions> = {}) {
  const clock = { t: 1_000_000 }
  const now = () => clock.t
  const client = new FakeRedisClient()
  client.now = now
  /** Another replica: same Redis, own memory. */
  const replica = <T = unknown>() => new RedisQueueStore<T>({ client, now, ...opts })
  return { clock, client, replica }
}

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('ordering', () => {
  it('stays FIFO past job 9 when all jobs arrive in the same millisecond', async () => {
    const store = setup().replica<number>()
    for (let i = 1; i <= 25; i++) await store.enqueue(i)
    const order: number[] = []
    for (let job = await store.next(); job; job = await store.next()) order.push(job.data)
    expect(order).toEqual(Array.from({ length: 25 }, (_, i) => i + 1))
  })
})

describe('payloads', () => {
  it('stores a job without data', async () => {
    const store = setup().replica<unknown>()
    await store.enqueue(undefined)
    expect(await store.next()).toEqual({ id: '1', data: null, attempt: 1 })
  })

  it('rejects data JSON would silently drop', async () => {
    const store = setup().replica<unknown>()
    await expect(store.enqueue(() => {})).rejects.toThrow(/cannot be stored as JSON/)
    expect(await store.size()).toBe(0)
  })

  it('dead-letters an unreadable payload and moves on to the next job', async () => {
    const warn = vi.spyOn(process, 'emitWarning').mockImplementation((() => {}) as never)
    const { client, replica } = setup()
    const store = replica<string>()
    await store.enqueue('broken')
    await store.enqueue('fine')
    client.call('HSET', `${K}jobs`, '1', '{"half":"a pay')

    expect((await store.next())!.data).toBe('fine')
    expect(await store.failedCount()).toBe(1)
    expect(client.call('HGET', `${K}jobs`, '1')).toBeNull()
    const [entry] = client.call('LRANGE', `${K}failed`, '0', '-1') as string[]
    expect(JSON.parse(entry!)).toEqual({ id: '1', raw: '{"half":"a pay', a: 1 })
    expect(warn).toHaveBeenCalledOnce()
  })

  it('skips an id whose payload is gone instead of reporting an empty queue', async () => {
    const { client, replica } = setup()
    const store = replica<string>()
    await store.enqueue('gone')
    await store.enqueue('here')
    client.call('HDEL', `${K}jobs`, '1')
    expect((await store.next())!.data).toBe('here')
  })

  it('drops __proto__ keys', async () => {
    const { client, replica } = setup()
    const store = replica<Record<string, unknown>>()
    await store.enqueue({})
    client.call('HSET', `${K}jobs`, '1', '{"a":1,"__proto__":{"admin":true}}')
    const { data } = (await store.next())!
    expect(Object.getOwnPropertyNames(data)).toEqual(['a'])
  })
})

describe('retry delay', () => {
  it.each([[NaN, 0], [0.5, 1], [-5, 0]])('accepts a delay of %s', async (delay, due) => {
    const { clock, replica } = setup()
    const store = replica<string>()
    await store.enqueue('x')
    await store.retry((await store.next())!.id, delay)
    clock.t += due
    expect((await store.next())!.attempt).toBe(2)
  })
})

describe('crashed workers', () => {
  it('redelivers a job once its lease runs out, counting an attempt', async () => {
    const { clock, client, replica } = setup({ visibilityTimeoutMs: 1_000 })
    const [a, b] = [replica<string>(), replica<string>()]
    await a.enqueue('x')
    expect((await a.next())!.attempt).toBe(1) // ...and then `a` dies.
    clock.t += 999
    expect(await b.next()).toBeNull()
    clock.t += 1
    expect(await b.next()).toEqual({ id: '1', data: 'x', attempt: 2 })
    await b.ack('1')
    for (const key of ['pending', 'jobs', 'inflight', 'leases']) {
      expect((client as unknown as { data: Map<string, unknown> }).data.has(K + key)).toBe(false)
    }
  })

  it('keeps the lease of a job that is still running', async () => {
    vi.useFakeTimers()
    const { clock, replica } = setup({ visibilityTimeoutMs: 900 })
    const [a, b] = [replica<string>(), replica<string>()]
    await a.enqueue('slow')
    await a.next()
    for (let i = 0; i < 10; i++) {
      clock.t += 300
      await vi.advanceTimersByTimeAsync(300)
      expect(await b.next()).toBeNull()
    }
    await a.ack('1')
    expect(vi.getTimerCount()).toBe(0)
  })

  it('0 turns redelivery off', async () => {
    const { clock, replica } = setup({ visibilityTimeoutMs: 0 })
    const [a, b] = [replica<string>(), replica<string>()]
    await a.enqueue('x')
    await a.next()
    clock.t += 1e9
    expect(await b.next()).toBeNull()
  })

  it.each(['retry', 'fail'] as const)('ignores %s from a worker that lost the job', async (op) => {
    const { clock, replica } = setup({ visibilityTimeoutMs: 1_000 })
    const [a, b] = [replica<string>(), replica<string>()]
    await a.enqueue('x')
    await a.next()
    clock.t += 1_000
    await b.next()
    await a[op]('1', 0)
    expect(await a.size()).toBe(0)
    expect(await a.failedCount()).toBe(0)
    // `b` still owns it.
    await b.fail('1')
    expect(await b.failedCount()).toBe(1)
  })

  it('a late ack settles the job for good', async () => {
    const { clock, replica } = setup({ visibilityTimeoutMs: 1_000 })
    const [a, b] = [replica<string>(), replica<string>()]
    await a.enqueue('x')
    await a.enqueue('y')
    await a.next()
    clock.t += 1_000
    expect((await b.next())!.data).toBe('y') // 'x' is back in pending, behind 'y'
    await a.ack('1')
    expect(await b.size()).toBe(0)
    expect(await b.next()).toBeNull()
  })
})

describe('dead-letter list', () => {
  it('honours maxFailed and clearFailed()', async () => {
    const { client, replica } = setup({ maxFailed: 2 })
    const store = replica<number>()
    for (let i = 1; i <= 4; i++) {
      await store.enqueue(i)
      await store.fail((await store.next())!.id)
    }
    const entries = client.call('LRANGE', `${K}failed`, '0', '-1') as string[]
    expect(entries.map((e) => (JSON.parse(e) as { d: number }).d)).toEqual([3, 4])
    await store.clearFailed()
    expect(await store.failedCount()).toBe(0)
  })
})

describe('configuration', () => {
  it.each([{ visibilityTimeoutMs: NaN }, { visibilityTimeoutMs: -1 }, { maxFailed: 0 }, { maxFailed: NaN }])(
    'rejects %o',
    (opts) => { expect(() => setup(opts).replica()).toThrow(RangeError) },
  )
})

describe('behind IngeniumQueue', () => {
  it('a replica that never enqueues still gets work, and retries run on time', async () => {
    const client = new FakeRedisClient()
    const attempts: number[] = []
    const producer = new RedisQueueStore<string>({ client })
    const q = new IngeniumQueue<string>('emails', {
      store: new RedisQueueStore<string>({ client }),
      pollIntervalMs: 10,
      retries: { attempts: 3, backoffMs: () => 5 },
    }, (job) => {
      attempts.push(job.attempt)
      if (job.attempt < 3) throw new Error('again')
    })
    q.start()
    await producer.enqueue('hello')
    await vi.waitFor(() => expect(attempts).toEqual([1, 2, 3]))
    expect(await q.drain(1_000)).toBe(true)
    expect(await producer.failedCount()).toBe(0)
  })
})
