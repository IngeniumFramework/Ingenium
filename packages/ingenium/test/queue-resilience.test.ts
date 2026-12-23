import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { IngeniumQueue } from '../src/jobs/queue.ts'
import { MemoryQueueStore } from '../src/jobs/store-memory.ts'
import type { QueueStore } from '../src/jobs/types.ts'

/** What a queue does when its store, its config, or user callbacks misbehave. */

const tick = (ms = 5) => new Promise<void>((r) => setTimeout(r, ms))

async function waitFor(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const start = Date.now()
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error('waitFor: predicate never became true')
    await tick(2)
  }
}

/** Delegates to a memory store without being one, i.e. looks like a remote store. */
function remoteStore<T>(overrides: Partial<QueueStore<T>> = {}): QueueStore<T> & { inner: MemoryQueueStore<T> } {
  const inner = new MemoryQueueStore<T>()
  return {
    inner,
    enqueue: (d) => inner.enqueue(d),
    next: () => inner.next(),
    ack: (id) => inner.ack(id),
    retry: (id, ms) => inner.retry(id, ms),
    fail: (id) => inner.fail(id),
    size: () => inner.size(),
    failedCount: () => inner.failedCount(),
    ...overrides,
  }
}

let warnings: { message: string; type: string }[]
beforeEach(() => {
  warnings = []
  vi.spyOn(process, 'emitWarning').mockImplementation(((message: string, opts: { type: string }) => {
    warnings.push({ message: String(message), type: opts.type })
  }) as never)
})
afterEach(() => { vi.restoreAllMocks() })

describe('store failures', () => {
  it('keeps pulling after store.next() rejects', async () => {
    let failures = 2
    const store = remoteStore<string>()
    const realNext = store.next
    store.next = () => (failures-- > 0 ? Promise.reject(new Error('blip')) : realNext())
    const seen: string[] = []
    const q = new IngeniumQueue<string>('blip', { store, pollIntervalMs: 0 }, (j) => { seen.push(j.data) })
    await q.add('x')
    await waitFor(() => seen.length === 1)
    expect(warnings.filter((w) => w.message.includes('could not read its store'))).toHaveLength(1)
    await q.drain()
  })

  it('does not run a finished job again when ack fails', async () => {
    let acks = 0
    const store = remoteStore<string>()
    store.ack = async (id) => {
      if (acks++ === 0) throw new Error('connection reset')
      return store.inner.ack(id)
    }
    const runs: number[] = []
    const q = new IngeniumQueue<string>(
      'ack', { store, retries: { attempts: 3, backoffMs: () => 0 } },
      (j) => { runs.push(j.attempt) },
    )
    await q.add('charge the card')
    await waitFor(() => acks === 2)
    await tick(20)
    expect(runs).toEqual([1])
    expect(store.inner.inFlightCount()).toBe(0)
    await q.drain()
  })

  it('retries a failed retry() call instead of dead-lettering the job', async () => {
    let calls = 0
    const store = remoteStore<string>()
    store.retry = async (id, ms) => {
      if (calls++ === 0) throw new Error('connection reset')
      return store.inner.retry(id, ms)
    }
    const attempts: number[] = []
    const q = new IngeniumQueue<string>(
      'retry', { store, retries: { attempts: 2, backoffMs: () => 0 } },
      (j) => { attempts.push(j.attempt); if (j.attempt === 1) throw new Error('once') },
    )
    await q.add('x')
    await waitFor(() => attempts.length === 2)
    expect(await store.failedCount()).toBe(0)
    await q.drain()
  })
})

describe('a store that is down when a job fails', () => {
  const down = async () => { throw new Error('connection refused') }

  it.each([[5, 0], [1, 1]])('with %i attempts allowed calls onFailed %i times', async (attempts, calls) => {
    const onFailed = vi.fn()
    const q = new IngeniumQueue<string>(
      'outage',
      { store: remoteStore({ retry: down, fail: down }), onFailed, retries: { attempts, backoffMs: () => 0 } },
      () => { throw new Error('nope') },
    )
    await q.add('x')
    await waitFor(() => warnings.some((w) => w.message.includes('could not move job')), 4000)
    await tick(20)
    expect(onFailed).toHaveBeenCalledTimes(calls)
    await q.drain()
  })
})

describe('waking up with a store that is not MemoryQueueStore', () => {
  it('runs a delayed retry when its backoff elapses', async () => {
    const attempts: number[] = []
    const q = new IngeniumQueue<string>(
      'delayed',
      { store: remoteStore(), pollIntervalMs: 0, retries: { attempts: 2, backoffMs: () => 40 } },
      (j) => { attempts.push(j.attempt); if (j.attempt === 1) throw new Error('once') },
    )
    await q.add('x')
    await waitFor(() => attempts.length === 2, 1000)
    await q.drain()
  })

  it('does not lose a job added while next() was already answering "empty"', async () => {
    const store = remoteStore<string>()
    const realNext = store.next
    // The answer is computed first and delivered later, like a network reply.
    store.next = async () => {
      const answer = await realNext()
      await tick(20)
      return answer
    }
    const seen: string[] = []
    const q = new IngeniumQueue<string>('race', { store, pollIntervalMs: 0 }, (j) => { seen.push(j.data) })
    q.start()
    await tick(5)
    await q.add('x')
    await waitFor(() => seen.length === 1, 1000)
    await q.drain()
  })

  it('polls for jobs that another process enqueued', async () => {
    const store = remoteStore<string>()
    const seen: string[] = []
    const q = new IngeniumQueue<string>('poll', { store, pollIntervalMs: 20 }, (j) => { seen.push(j.data) })
    q.start()
    await tick(5)
    await store.inner.enqueue('from elsewhere')
    await waitFor(() => seen.length === 1, 1000)
    await q.drain()
  })

  it('an idle poll asks the store once, not once per slot', async () => {
    const next = vi.fn(async () => null)
    const q = new IngeniumQueue<string>(
      'cheap', { store: remoteStore({ next }), pollIntervalMs: 50, concurrency: 20 }, () => {},
    )
    q.start()
    await tick(5)
    expect(next).toHaveBeenCalledTimes(20)
    next.mockClear()
    await tick(70)
    expect(next.mock.calls.length).toBeGreaterThanOrEqual(1)
    expect(next.mock.calls.length).toBeLessThanOrEqual(2)
    await q.drain()
  })
})

describe('earliestPendingAt()', () => {
  it.each([[NaN], [0], [undefined as unknown as number]])('does not spin when a store answers %s', async (at) => {
    const next = vi.fn(async () => null)
    const q = new IngeniumQueue<string>(
      'spin', { store: remoteStore({ next, earliestPendingAt: () => at }), pollIntervalMs: 0 }, () => {},
    )
    q.start()
    await tick(60)
    expect(next.mock.calls.length).toBeLessThanOrEqual(13)
    await q.drain()
  })
})

describe('retry policy', () => {
  it.each([
    ['throws', () => { throw new Error('bad policy') }],
    ['returns NaN', () => NaN],
    ['returns undefined', () => undefined as unknown as number],
  ])('falls back to the default backoff when backoffMs %s', async (_label, backoffMs) => {
    const attempts: number[] = []
    const q = new IngeniumQueue<string>(
      'backoff', { retries: { attempts: 2, backoffMs } },
      (j) => { attempts.push(j.attempt); if (j.attempt === 1) throw new Error('once') },
    )
    await q.add('x')
    await waitFor(() => attempts.length === 2)
    expect(warnings.some((w) => w.message.includes('backoffMs(1) failed'))).toBe(true)
  })

  it('dead-letters a job redelivered beyond its last attempt without running it', async () => {
    let delivered = false
    const failed: unknown[] = []
    const worker = vi.fn()
    const q = new IngeniumQueue<string>('crashloop', {
      retries: 2,
      store: remoteStore<string>({
        next: async () => {
          if (delivered) return null
          delivered = true
          return { id: '7', data: 'poison', attempt: 3 }
        },
      }),
      onFailed: (j) => { failed.push(j.id) },
    }, worker)
    q.start()
    await waitFor(() => failed.length === 1)
    expect(worker).not.toHaveBeenCalled()
    await q.drain()
  })
})

describe('configuration', () => {
  const make = (opts: object) => () => new IngeniumQueue('cfg', opts as never, () => {})

  it.each([
    [{ concurrency: NaN }], [{ concurrency: Infinity }], [{ concurrency: '4' }],
    [{ retries: NaN }], [{ retries: { attempts: NaN, backoffMs: () => 0 } }],
    [{ retries: { attempts: 2, backoffMs: 100 } }], [{ pollIntervalMs: NaN }],
  ])('rejects %o at registration', (opts) => {
    expect(make(opts)).toThrow(TypeError)
  })

  it('still clamps small numbers and accepts endless retries', () => {
    expect(make({ concurrency: 0, retries: 0 })).not.toThrow()
    expect(make({ retries: Infinity })).not.toThrow()
  })
})

describe('visibility of failures', () => {
  it('warns when a job dies and there is no onFailed', async () => {
    const q = new IngeniumQueue<string>('silent', { retries: 1 }, () => { throw new Error('nope') })
    await q.add('x')
    await waitFor(() => warnings.length === 1)
    expect(warnings[0]).toEqual({
      type: 'IngeniumQueueWarning',
      message: 'ingenium: queue "silent" gave up on job 1 after attempt 1: nope',
    })
  })

  it('warns when onFailed itself throws', async () => {
    const q = new IngeniumQueue<string>(
      'cb', { retries: 1, onFailed: () => { throw new Error('pager down') } },
      () => { throw new Error('nope') },
    )
    await q.add('x')
    await waitFor(() => warnings.length === 1)
    expect(warnings[0]!.message).toContain('pager down')
  })
})

describe('MemoryQueueStore', () => {
  it('caps the dead-letter list and drops the oldest entries', async () => {
    const s = new MemoryQueueStore<number>({ maxFailed: 2 })
    for (let i = 0; i < 5; i++) {
      await s.enqueue(i)
      await s.fail((await s.next())!.id)
    }
    expect(await s.failedCount()).toBe(2)
  })

  it('treats a NaN retry delay as due now', async () => {
    const s = new MemoryQueueStore<string>()
    await s.enqueue('x')
    await s.retry((await s.next())!.id, NaN)
    expect((await s.next())?.attempt).toBe(2)
  })

  it('rejects a NaN cap', () => {
    expect(() => new MemoryQueueStore({ maxFailed: NaN })).toThrow(RangeError)
  })
})
