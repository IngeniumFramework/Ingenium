import { describe, expect, it } from 'vitest'
import { ingenium, sse, startKeepAlive, type SseStream } from '../src/index.ts'
import { rawConnect, until } from './transport-helpers.ts'

const GET = 'GET / HTTP/1.1\r\nHost: x\r\n\r\n'

async function open(options?: { maxBufferedBytes?: number }) {
  let stream: SseStream | undefined
  const app = ingenium()
  app.get('/', (ctx) => {
    stream = sse(ctx, options)
  })
  const server = await app.listen(0)
  const client = await rawConnect(server.port, GET)
  // Headers arrive although no event was sent: EventSource 'open' depends on it.
  await until(() => client.received.includes('text/event-stream'))
  return { stream: stream as SseStream, client, close: () => server.close({ gracefulTimeoutMs: 20 }) }
}

describe('security: SSE backpressure', () => {
  it('disconnects a client that stops reading instead of buffering without limit', async () => {
    const { stream, client, close } = await open({ maxBufferedBytes: 1_000_000 })
    client.socket.pause()
    let sent = 0
    while (!stream.closed && sent < 200_000_000) {
      stream.send('x'.repeat(100_000))
      sent += 100_000
      if (sent % 1_000_000 === 0) await new Promise((r) => setImmediate(r))
    }
    expect(stream.closed).toBe(true)
    expect(stream.send('more')).toBe(false)
    await close()
  })

  it('delivers one event larger than the limit to a client that keeps up', async () => {
    const { stream, client, close } = await open({ maxBufferedBytes: 1_000 })
    stream.send('x'.repeat(50_000))
    await until(() => client.received.length > 50_000)
    expect(stream.closed).toBe(false)
    await close()
  })

  it('reports backpressure through the return value of send()', async () => {
    const { stream, close } = await open()
    expect(stream.send('small')).toBe(true)
    expect(stream.send('x'.repeat(1_000_000))).toBe(false)
    await close()
  })

  it('reports closed once the client has left', async () => {
    const { stream, client, close } = await open()
    client.socket.destroy()
    await until(() => stream.closed)
    await close()
  })

  it('does not throw on undefined data', async () => {
    const { stream, client, close } = await open()
    stream.send({ data: undefined as unknown as string })
    await until(() => client.received.includes('data: \n\n'))
    await close()
  })

  // Sending starts when the handler returns, so until then nobody is behind.
  it('delivers everything a handler sent before returning, whatever its size', async () => {
    const app = ingenium()
    app.get('/', async (ctx) => {
      const stream = sse(ctx)
      for (let i = 0; i < 60; i++) {
        stream.send('x'.repeat(100_000))
        await null
      }
      stream.close()
    })
    const server = await app.listen(0)
    const res = await fetch(`http://127.0.0.1:${server.port}/`)
    expect(res.status).toBe(200)
    expect((await res.text()).length).toBe(60 * (100_000 + 'data: \n\n'.length))
    await server.close({ gracefulTimeoutMs: 20 })
  })

  it('does not hold the early events against a client later', async () => {
    let stream: SseStream | undefined
    const app = ingenium()
    app.get('/', (ctx) => {
      stream = sse(ctx, { maxBufferedBytes: 1_000_000 })
      for (let i = 0; i < 100; i++) stream.send('x'.repeat(100_000))
    })
    const server = await app.listen(0)
    const client = await rawConnect(server.port, GET)
    client.socket.pause()
    await until(() => stream !== undefined)
    // Long enough for the transport to start and fill the socket.
    await new Promise((r) => setTimeout(r, 50))
    expect(stream?.send('later')).toBe(false)
    expect(stream?.closed).toBe(false)
    client.socket.resume()
    await until(() => client.received.includes('data: later'))
    client.socket.destroy()
    await server.close({ gracefulTimeoutMs: 20 })
  })

  it('signals backpressure inside the handler, and stops one that never returns', async () => {
    let stream: SseStream | undefined
    const results: boolean[] = []
    const app = ingenium()
    app.get('/', async (ctx) => {
      stream = sse(ctx, { maxBufferedBytes: 100_000 })
      // Small, because Node 20 buffers 16 KB before `write()` returns false.
      results.push(stream.send('x'))
      // Terminates only because the stream gets closed.
      while (!stream.closed) {
        results.push(stream.send('x'.repeat(50_000)))
        await null
      }
    })
    const res = await app.inject({ method: 'GET', url: '/' }).catch((err: unknown) => err)
    expect(res).toBeDefined()
    expect(results[0]).toBe(true)
    expect(results.at(-1)).toBe(false)
    // 16 times the limit, in events of 50 KB.
    expect(results.length).toBeLessThan(40)
  })

  it.each([0, -1, Number.NaN, 2 ** 31])('rejects a keep-alive interval of %s', async (ms) => {
    const { stream, close } = await open()
    expect(() => startKeepAlive(stream, ms)).toThrow(RangeError)
    await close()
  })
})
