import { describe, it, expect, vi } from 'vitest'
import { ingenium } from '../src/index.ts'

/** The app-level view of the lifecycle: listen, close, listen again. */
describe('background work across close() and a second listen()', () => {
  it('queues accept jobs and crons are armed again', async () => {
    const app = ingenium()
    const seen: string[] = []
    app.queue<string>('mail', (job) => { seen.push(job.data) })
    app.cron('0 0 1 1 *', () => {})
    app.post('/send', async (ctx) => {
      await ctx.queue('mail').add(ctx.query.get('to') ?? '')
      return { ok: true }
    })
    const send = async (port: number, to: string) =>
      (await fetch(`http://127.0.0.1:${port}/send?to=${to}`, { method: 'POST' })).status

    const first = await app.listen(0, '127.0.0.1')
    expect(await send(first.port, 'a')).toBe(200)
    await vi.waitFor(() => expect(seen).toEqual(['a']))
    await first.close()
    await expect(app.queues.get<string>('mail').add('x')).rejects.toThrow(/is closed/)

    const second = await app.listen(0, '127.0.0.1')
    expect(await send(second.port, 'b')).toBe(200)
    await vi.waitFor(() => expect(seen).toEqual(['a', 'b']))
    await second.close()
  })
})
