/**
 * What happens to the rest of an upload once the response is out is up to the
 * Bun runtime, not to the adapter. These tests pin the two properties the
 * adapter relies on instead of having a drain deadline of its own, as the Node
 * adapters do: a body that was refused while it was being read costs nothing
 * more, and a body nobody read is not swallowed for longer than the idle
 * timeout, however steadily the client keeps sending.
 */
import { afterEach, describe, expect, it } from 'vitest'
import { connect, type Socket } from 'node:net'
import { ingenium } from 'ingenium'
import { BunAdapter } from '../src/index.ts'

const hasBun = typeof (globalThis as { Bun?: unknown }).Bun !== 'undefined'
const delay = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

describe.skipIf(!hasBun)('uploads that continue after the response (Bun)', () => {
  let socket: Socket | undefined
  let close: (() => Promise<void>) | undefined
  afterEach(async () => {
    socket?.destroy()
    await close?.()
    socket = undefined
    close = undefined
  })

  const chunk = (size: number): Buffer =>
    Buffer.concat([Buffer.from(`${size.toString(16)}\r\n`), Buffer.alloc(size, 0x61), Buffer.from('\r\n')])

  /** Start a chunked upload that goes on until the server closes the connection. */
  async function upload(path: string, chunkBytes: number, everyMs: number, forMs: number) {
    const app = ingenium({ maxRequestBytes: 100_000, transport: new BunAdapter({ idleTimeoutSeconds: 1 }) })
    app.post('/read', async (ctx) => `n=${(await ctx.body.buffer()).length}`)
    app.post('/ignore', (ctx) => {
      ctx.status(401)
      return 'no'
    })
    const server = await app.listen(0)
    close = () => server.close({ gracefulTimeoutMs: 50 })
    const client = connect(server.port, '127.0.0.1')
    socket = client
    let received = ''
    let closedAfter: number | undefined
    const started = Date.now()
    client.on('error', () => {})
    client.on('data', (data: Buffer) => (received += data.toString('latin1')))
    client.on('close', () => (closedAfter = Date.now() - started))
    client.write(`POST ${path} HTTP/1.1\r\nHost: h\r\nTransfer-Encoding: chunked\r\n\r\n`)
    while (closedAfter === undefined && Date.now() - started < forMs) {
      client.write(chunk(chunkBytes))
      await delay(everyMs)
    }
    return { received, closedAfter }
  }

  it('closes the connection at once when a chunked body is refused at the limit', async () => {
    const { received, closedAfter } = await upload('/read', 60_000, 20, 8_000)
    expect(received).toMatch(/^HTTP\/1\.1 413 /)
    expect(received.toLowerCase()).toContain('connection: close')
    expect(closedAfter).toBeLessThan(8_000)
  }, 20_000)

  it('stops discarding a body nobody read at the idle timeout, even while it keeps coming', async () => {
    const { received, closedAfter } = await upload('/ignore', 1_000, 100, 15_000)
    expect(received).toMatch(/^HTTP\/1\.1 401 /)
    // Bun rounds a 1 s idle timeout up to about 4 s.
    expect(closedAfter).toBeLessThan(15_000)
  }, 25_000)
})
