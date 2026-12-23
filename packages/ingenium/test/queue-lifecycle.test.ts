import { describe, it, expect, vi, afterEach } from 'vitest'
import { IngeniumQueue } from '../src/jobs/queue.ts'
import { QueueRegistry } from '../src/jobs/registry.ts'
import { CronRegistry } from '../src/cron/registry.ts'

/**
 * drain/reopen and stop/start. An app that closes and listens again must get
 * its background work back, without overriding what the user paused.
 */

const tick = (ms = 5) => new Promise<void>((r) => setTimeout(r, ms))

describe('queue drain and reopen', () => {
  it('reopen() accepts jobs again and runs them', async () => {
    const seen: number[] = []
    const q = new IngeniumQueue<number>('reopen', {}, (job) => { seen.push(job.data) })
    await q.add(1)
    await tick()
    await q.drain()
    await expect(q.add(2)).rejects.toThrow(/is closed/)

    q.reopen()
    await q.add(3)
    await tick()
    expect(seen).toEqual([1, 3])
  })

  it('reopen() picks up jobs that were still pending when the queue drained', async () => {
    const seen: number[] = []
    let release!: () => void
    const q = new IngeniumQueue<number>('pending', {}, async (job) => {
      if (job.data === 1) await new Promise<void>((r) => { release = r })
      seen.push(job.data)
    })
    await q.add(1)
    await q.add(2)
    await tick()
    const drained = q.drain()
    release()
    expect(await drained).toBe(true)
    await tick()
    expect(seen).toEqual([1])

    q.reopen()
    await tick()
    expect(seen).toEqual([1, 2])
  })

  it('reopen() keeps a pause the user asked for', async () => {
    const seen: number[] = []
    const q = new IngeniumQueue<number>('paused', {}, (job) => { seen.push(job.data) })
    q.start()
    q.pause()
    await q.drain()
    q.reopen()
    await q.add(1)
    await tick()
    expect(seen).toEqual([])
    q.resume()
    await tick()
    expect(seen).toEqual([1])
  })

  it('resume() does not restart a drained queue', async () => {
    const seen: number[] = []
    const q = new IngeniumQueue<number>('drained', {}, (job) => { seen.push(job.data) })
    q.start()
    q.pause()
    await q.add(1)
    await q.drain()
    q.resume()
    await tick()
    expect(seen).toEqual([])
  })

  it('reopen() does not start a pool that was never started', async () => {
    const next = vi.fn(async () => null)
    const q = new IngeniumQueue<number>('unstarted', {
      store: {
        enqueue: async () => ({ id: '1' }), next, ack: async () => {}, retry: async () => {},
        fail: async () => {}, size: async () => 0, failedCount: async () => 0,
      },
    }, () => {})
    await q.drain()
    q.reopen()
    await tick()
    expect(next).not.toHaveBeenCalled()
  })

  it('a drain resolves even when the queue is reopened and busy meanwhile', async () => {
    const releases: (() => void)[] = []
    const q = new IngeniumQueue<number>('overlap', {}, () => new Promise<void>((r) => { releases.push(r) }))
    await q.add(1)
    await tick()
    const drained = q.drain(1_000)
    q.reopen()
    await q.add(2)
    releases[0]!()
    expect(await drained).toBe(true)
    await tick()
    expect(releases).toHaveLength(2)
    releases[1]!()
  })

  it('drain() treats Infinity as no limit instead of an immediate timeout', async () => {
    let release!: () => void
    const q = new IngeniumQueue<number>('inf', {}, () => new Promise<void>((r) => { release = r }))
    await q.add(1)
    await tick()
    const drained = q.drain(Infinity)
    await tick(20)
    release()
    expect(await drained).toBe(true)
  })

  it('registry reopenAll() undoes drainAll()', async () => {
    const reg = new QueueRegistry()
    const seen: string[] = []
    reg.register<string>('a', {}, (j) => { seen.push(`a${j.data}`) })
    reg.register<string>('b', {}, (j) => { seen.push(`b${j.data}`) })
    reg.startAll()
    reg.get('b').pause()
    await reg.drainAll()
    reg.reopenAll()
    await reg.get<string>('a').add('1')
    await reg.get<string>('b').add('1')
    await tick()
    expect(seen).toEqual(['a1'])
  })
})

describe('cron stop and start', () => {
  afterEach(() => { vi.useRealTimers() })

  it('startAll() works again after stopAll()', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-05-12T12:00:30Z'))
    const reg = new CronRegistry()
    const fired: string[] = []
    const job = reg.register('* * * * *', {}, ({ firedAt }) => { fired.push(firedAt.toISOString()) })
    reg.startAll()
    reg.stopAll()
    await vi.advanceTimersByTimeAsync(120_000)
    expect(fired).toEqual([])

    reg.startAll()
    expect(job.nextRunAt()?.toISOString()).toBe('2026-05-12T12:03:00.000Z')
    await vi.advanceTimersByTimeAsync(30_000)
    expect(fired).toEqual(['2026-05-12T12:03:00.000Z'])
    reg.stopAll()
    expect(job.hasArmedTimer()).toBe(false)
  })
})
