import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { IngeniumQueue } from 'ingenium'
import { RedisQueueStore } from '../src/queue.ts'
import { FakeRedisClient } from './fake-client.ts'

/** Redis is unreachable at the moment a worker reports how a job went. */

const VIS = 900

class FlakyClient extends FakeRedisClient {
  down = false
  override async eval(...args: Parameters<FakeRedisClient['eval']>): Promise<unknown> {
    if (this.down) throw new Error('connection refused')
    return super.eval(...args)
  }
}

/** One Redis, seen by two replicas with their own connections. */
function setup() {
  const redis = new FakeRedisClient()
  const link = new FlakyClient()
  link.call = redis.call.bind(redis)
  return {
    link,
    mine: new RedisQueueStore<string>({ client: link, visibilityTimeoutMs: VIS }),
    other: new RedisQueueStore<string>({ client: redis, visibilityTimeoutMs: VIS }),
  }
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.spyOn(process, 'emitWarning').mockImplementation((() => {}) as never)
})
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe.each(['retry', 'fail'] as const)('a rejected %s', (op) => {
  async function outage() {
    const s = setup()
    await s.mine.enqueue('x')
    await s.mine.next()
    s.link.down = true
    await expect(s.mine[op]('1', 0)).rejects.toThrow('connection refused')
    s.link.down = false
    return s
  }

  it('lets the lease run out, so the job is redelivered', async () => {
    const { other } = await outage()
    await vi.advanceTimersByTimeAsync(VIS)
    expect(await other.next()).toEqual({ id: '1', data: 'x', attempt: 2 })
  })

  it('can be repeated successfully', async () => {
    const { mine } = await outage()
    await mine[op]('1', 0)
    expect([await mine.size(), await mine.failedCount()]).toEqual(op === 'retry' ? [1, 0] : [0, 1])
  })

  it('does nothing when repeated after another worker took over', async () => {
    const { mine, other } = await outage()
    await vi.advanceTimersByTimeAsync(VIS)
    await other.next()
    await mine[op]('1', 0)
    expect([await mine.size(), await mine.failedCount()]).toEqual([0, 0])
  })

  it('leaves no timer behind', async () => {
    await outage()
    expect(vi.getTimerCount()).toBe(0)
  })
})

describe('a rejected ack', () => {
  async function outage() {
    const s = setup()
    await s.mine.enqueue('done')
    await s.mine.enqueue('waiting')
    await s.mine.next()
    s.link.down = true
    await expect(s.mine.ack('1')).rejects.toThrow('connection refused')
    return s
  }

  it('is repeated until it gets through', async () => {
    const { link, other } = await outage()
    await vi.advanceTimersByTimeAsync(VIS / 3)
    link.down = false
    await vi.advanceTimersByTimeAsync(1_000)
    expect((await other.next())!.data).toBe('waiting')
    await other.ack('2')
    await vi.advanceTimersByTimeAsync(VIS * 2)
    expect(await other.next()).toBeNull()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('goes out before the next pull, so this replica never reruns its own finished job', async () => {
    const { link, mine } = await outage()
    vi.setSystemTime(Date.now() + VIS * 10)
    await expect(mine.next()).rejects.toThrow('connection refused')
    link.down = false
    expect((await mine.next())!.data).toBe('waiting')
    expect(await mine.next()).toBeNull()
  })

  it('does not block other replicas from recovering the job', async () => {
    const { other } = await outage()
    await vi.advanceTimersByTimeAsync(VIS)
    expect((await other.next())!.data).toBe('waiting')
    expect((await other.next())!.attempt).toBe(2)
  })
})

describe('memory', () => {
  it('stays bounded when settling keeps failing', async () => {
    const { link, mine } = setup()
    for (let i = 0; i < 1_200; i++) {
      await mine.enqueue('x')
      const job = await mine.next()
      link.down = true
      await mine.fail(job!.id).catch(() => {})
      link.down = false
    }
    const { held, settled } = mine as unknown as Record<'held' | 'settled', Map<string, string>>
    expect(held.size).toBe(0)
    expect(settled.size).toBe(1_000)
  })
})

describe('behind IngeniumQueue', () => {
  it('runs the job again after an outage longer than the bookkeeping retries', async () => {
    const { link } = setup()
    const attempts: number[] = []
    const onFailed = vi.fn()
    const q = new IngeniumQueue<string>('mail', {
      store: new RedisQueueStore({ client: link, visibilityTimeoutMs: VIS }),
      retries: { attempts: 5, backoffMs: () => 10 },
      onFailed,
    }, (job) => {
      attempts.push(job.attempt)
      if (attempts.length > 1) return
      link.down = true
      setTimeout(() => { link.down = false }, 3_000)
      throw new Error('smtp down')
    })
    await q.add('a')
    await vi.advanceTimersByTimeAsync(10_000)
    expect(attempts).toEqual([1, 2])
    expect(onFailed).not.toHaveBeenCalled()
    await q.drain()
  })
})
