import { afterEach, describe, expect, it, vi } from 'vitest'
import { IngeniumQueue } from 'ingenium'
import { RedisQueueStore, type RedisQueueStoreOptions } from '../src/queue.ts'
import { FakeRedisClient } from './fake-client.ts'

/** Who may settle a job once its lease has changed hands. */

const K = 'ingenium:queue:'
const VIS = 1_000

function setup(opts: Partial<RedisQueueStoreOptions> = {}) {
  const clock = { t: 1_000_000 }
  const now = () => clock.t
  const client = new FakeRedisClient()
  client.now = now
  const replica = <T = unknown>() =>
    new RedisQueueStore<T>({ client, now, visibilityTimeoutMs: VIS, ...opts })
  /** Where job `id` is right now, as Redis sees it. */
  const where = (id: string) => ({
    inflight: isMember(client, `${K}inflight`, id),
    pending: client.call('ZSCORE', `${K}pending`, id) !== null,
    failed: client.call('LLEN', `${K}failed`) as number,
    attempt: client.call('HGET', `${K}jobs`, `${id}:a`),
  })
  return { clock, client, replica, where }
}

function isMember(client: FakeRedisClient, key: string, member: string): boolean {
  // The fake has no SISMEMBER. Adding a member that is there reports 0.
  const added = client.call('SADD', key, member) === 1
  if (added) client.call('SREM', key, member)
  return !added
}

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

const HELD_BY_NEW_OWNER = { inflight: true, pending: false, failed: 0, attempt: '2' }

describe('a worker that lost its job to another', () => {
  /** `old` took job 1, its lease ran out, `current` has it now as attempt 2. */
  async function takenOver() {
    const s = setup()
    const [old, current] = [s.replica<string>(), s.replica<string>()]
    await old.enqueue('x')
    await old.next()
    s.clock.t += VIS
    expect((await current.next())!.attempt).toBe(2)
    return { ...s, old, current }
  }

  it.each([
    ['retry', 'fail'],
    ['retry', 'retry'],
    ['fail', 'retry'],
    ['fail', 'fail'],
  ] as const)('cannot settle it with %s followed by %s', async (first, second) => {
    const { old, where } = await takenOver()
    await old[first]('1', 0)
    expect(where('1')).toEqual(HELD_BY_NEW_OWNER)
    await old[second]('1', 0)
    expect(where('1')).toEqual(HELD_BY_NEW_OWNER)
  })

  it('cannot settle it after settling a thousand other jobs in between', async () => {
    const { old, where } = await takenOver()
    for (let i = 0; i < 1_001; i++) {
      await old.enqueue('filler')
      await old.fail((await old.next())!.id)
    }
    await old.clearFailed()
    await old.retry('1', 0)
    await old.fail('1')
    expect(where('1')).toEqual(HELD_BY_NEW_OWNER)
  })

  it('leaves the new owner able to settle', async () => {
    const { old, current } = await takenOver()
    await old.retry('1', 0)
    await old.fail('1')
    await current.retry('1', 0)
    expect(await current.next()).toEqual({ id: '1', data: 'x', attempt: 3 })
  })
})

describe('a caller that never took the job', () => {
  it.each(['retry', 'fail'] as const)('cannot %s a job somebody holds a lease on', async (op) => {
    const { replica, where } = setup()
    const [worker, script] = [replica<string>(), replica<string>()]
    await worker.enqueue('x')
    await worker.next()
    await script[op]('1', 0)
    expect(where('1')).toEqual({ inflight: true, pending: false, failed: 0, attempt: '1' })
  })

  it('can still move a job whose lease has run out', async () => {
    const { clock, replica } = setup()
    const [worker, script] = [replica<string>(), replica<string>()]
    await worker.enqueue('x')
    await worker.next()
    clock.t += VIS
    await script.fail('1')
    expect(await script.failedCount()).toBe(1)
  })

  it('can still move a stuck job on a queue without leases', async () => {
    const { replica } = setup({ visibilityTimeoutMs: 0 })
    const [worker, script] = [replica<string>(), replica<string>()]
    await worker.enqueue('x')
    await worker.next()
    await script.retry('1', 0)
    expect((await script.next())!.attempt).toBe(2)
  })
})

describe('a job without an attempt count', () => {
  it('is given one, so its worker can settle it', async () => {
    const { client, replica } = setup()
    client.call('HSET', `${K}jobs`, '7', '"planted"')
    client.call('ZADD', `${K}pending`, '1', '7')
    const store = replica<string>()
    expect(await store.next()).toEqual({ id: '7', data: 'planted', attempt: 1 })
    await store.retry('7', 0)
    expect(await store.next()).toEqual({ id: '7', data: 'planted', attempt: 2 })
  })
})

describe('a replica that is handed its own running job again', () => {
  /** The lease ran out under a running job, e.g. while the event loop was blocked. */
  async function lapsed() {
    const s = setup()
    const [mine, other] = [s.replica<string>(), s.replica<string>()]
    await mine.enqueue('slow')
    await mine.next()
    s.clock.t += VIS
    return { ...s, mine, other }
  }

  it('does not start a second run', async () => {
    const { mine, where } = await lapsed()
    expect(await mine.next()).toBeNull()
    expect(where('1')).toEqual(HELD_BY_NEW_OWNER)
  })

  it('goes on to the job behind it', async () => {
    const { mine } = await lapsed()
    await mine.enqueue('next in line')
    expect((await mine.next())!.data).toBe('next in line')
  })

  it('keeps the job from the other replicas while the first run goes on', async () => {
    vi.useFakeTimers()
    const { clock, mine, other } = await lapsed()
    await mine.next()
    for (let i = 0; i < 10; i++) {
      clock.t += VIS / 4
      await vi.advanceTimersByTimeAsync(VIS / 4)
      expect(await other.next()).toBeNull()
    }
    await mine.ack('1')
    expect(vi.getTimerCount()).toBe(0)
  })

  it('never has the job running more than once when the first run fails', async () => {
    const { mine, other, where } = await lapsed()
    const deliveries = [await mine.next(), await other.next()].filter((j) => j !== null)
    // The first run (and only run) fails now.
    await mine.retry('1', 0)
    expect(where('1')).toEqual({ inflight: false, pending: true, failed: 0, attempt: '3' })
    deliveries.push(...[await other.next(), await mine.next()].filter((j) => j !== null))
    expect(deliveries).toEqual([{ id: '1', data: 'slow', attempt: 3 }])
  })

  it('lets the first run dead-letter the job', async () => {
    const { mine } = await lapsed()
    await mine.next()
    await mine.fail('1')
    expect(await mine.failedCount()).toBe(1)
  })

  it('delivers normally once the first run has reported, even if Redis ignored it', async () => {
    const { clock, mine, other } = await lapsed()
    expect((await other.next())!.attempt).toBe(2) // another replica took over
    await mine.retry('1', 0) // ignored: not ours any more
    clock.t += VIS // ...and the other replica died
    expect(await mine.next()).toEqual({ id: '1', data: 'slow', attempt: 3 })
  })

  it('runs each job once at a time behind IngeniumQueue', async () => {
    const { clock, client } = setup()
    let running = 0
    let most = 0
    const attempts: number[] = []
    const gate: { open: () => void } = { open: () => {} }
    const q = new IngeniumQueue<string>('slow', {
      store: new RedisQueueStore({ client, now: () => clock.t, visibilityTimeoutMs: VIS }),
      concurrency: 3,
      pollIntervalMs: 5,
      retries: { attempts: 5, backoffMs: () => 0 },
    }, async (job) => {
      attempts.push(job.attempt)
      most = Math.max(most, ++running)
      // Only the first run is slow, and it fails once it is let go.
      if (attempts.length === 1) {
        await new Promise<void>((resolve) => { gate.open = resolve })
        running--
        throw new Error('first run failed')
      }
      running--
    })
    await q.add('x')
    q.start()
    await vi.waitFor(() => expect(attempts).toEqual([1]))
    clock.t += VIS // the lease lapses under the running job
    await new Promise((r) => setTimeout(r, 40)) // several polls
    expect(attempts).toEqual([1])
    gate.open()
    await vi.waitFor(() => expect(attempts).toHaveLength(2))
    await q.drain()
    expect(most).toBe(1)
    expect(attempts).toEqual([1, 3])
  })
})
