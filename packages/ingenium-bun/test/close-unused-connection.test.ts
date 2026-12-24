/**
 * `close()` must not wait for a connection that has no request on it: a browser
 * preconnect or a load balancer's spare never sends a byte, and Bun's graceful
 * stop waits for it for ever.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { connect, type Socket } from 'node:net'
import { ingenium, sse } from 'ingenium'
import { BunAdapter } from '../src/index.ts'

const hasBun = typeof (globalThis as { Bun?: unknown }).Bun !== 'undefined'
const delay = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

/** `settled` flips once the promise resolves, so a test can assert "still pending". */
function watch(promise: Promise<void>): { settled: () => boolean } {
  let settled = false
  void promise.then(() => (settled = true))
  return { settled: () => settled }
}

// Against a stand-in for `Bun.serve`, so the Node jobs cover the adapter's part.
describe.skipIf(hasBun)('close() and unused connections (fake server)', () => {
  let stopCalls: boolean[]
  let drained: Promise<void>
  const fakeServer: Record<string, unknown> = {
    port: 1234,
    hostname: '127.0.0.1',
    requestIP: () => null,
    timeout: () => {},
    stop(force = false): Promise<void> {
      stopCalls.push(force)
      return drained
    },
  }

  beforeEach(() => {
    stopCalls = []
    // A connection that never goes away by itself.
    drained = new Promise(() => {})
    fakeServer.pendingRequests = 0
    vi.stubGlobal('Bun', { serve: () => fakeServer })
  })
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  const listen = () => ingenium({ transport: new BunAdapter() }).listen(0)

  it('resolves without a deadline when no request is in flight', async () => {
    const server = await listen()
    await server.close()
    expect(stopCalls).toEqual([false, true])
  })

  it('does not wait for the deadline either', async () => {
    const server = await listen()
    const started = Date.now()
    await server.close({ gracefulTimeoutMs: 60_000 })
    expect(Date.now() - started).toBeLessThan(30_000)
    expect(stopCalls).toEqual([false, true])
  })

  it('lets a request in flight finish first', async () => {
    fakeServer.pendingRequests = 1
    const server = await listen()
    const closing = watch(server.close())
    await delay(300)
    expect(closing.settled()).toBe(false)
    expect(stopCalls).toEqual([false])
    fakeServer.pendingRequests = 0
    await vi.waitFor(() => expect(closing.settled()).toBe(true), { timeout: 5_000 })
    expect(stopCalls).toEqual([false, true])
  })

  it('still cuts a request that outlasts gracefulTimeoutMs, once', async () => {
    fakeServer.pendingRequests = 1
    const server = await listen()
    await server.close({ gracefulTimeoutMs: 100 })
    expect(stopCalls).toEqual([false, true])
    fakeServer.pendingRequests = 0
    await delay(200)
    expect(stopCalls).toEqual([false, true])
  })

  it('closes what is left, once, when the server reports that it has drained', async () => {
    drained = Promise.resolve()
    const server = await listen()
    await server.close()
    await delay(200)
    expect(stopCalls).toEqual([false, true])
  })

  it('waits as before on a runtime that does not report requests in flight', async () => {
    delete fakeServer.pendingRequests
    const server = await listen()
    const closing = watch(server.close())
    await delay(300)
    expect(closing.settled()).toBe(false)
    expect(stopCalls).toEqual([false])
  })
})

describe.skipIf(!hasBun)('close() and unused connections (Bun)', () => {
  const sockets: Socket[] = []
  afterEach(() => {
    for (const socket of sockets.splice(0)) socket.destroy()
  })

  function client(port: number): { socket: Socket; closed: () => boolean; received: () => string } {
    const socket = connect(port, '127.0.0.1')
    sockets.push(socket)
    let closed = false
    let received = ''
    socket.on('error', () => {})
    socket.on('close', () => (closed = true))
    socket.on('data', (chunk: Buffer) => (received += chunk.toString('latin1')))
    return { socket, closed: () => closed, received: () => received }
  }
  const settlesWithin = (promise: Promise<void>, ms: number): Promise<boolean> =>
    Promise.race([promise.then(() => true), delay(ms).then(() => false)])

  it.each([undefined, 60_000])('closes a connection that never sent a byte (gracefulTimeoutMs: %s)', async (ms) => {
    const app = ingenium({ transport: new BunAdapter() })
    app.get('/', () => 'ok')
    const server = await app.listen(0)
    const unused = client(server.port)
    await delay(200)
    // The guarantee: close() does not wait for a connection nobody used.
    expect(await settlesWithin(server.close(ms === undefined ? undefined : { gracefulTimeoutMs: ms }), 5_000)).toBe(true)
    // What becomes of that socket is up to Bun. On macOS `stop(true)` closes it
    // at once. On Linux (Bun 1.5.0, seen in CI) it stays open until its client
    // leaves, the idle timeout ends it or the process exits; nothing in Bun's
    // API reaches a connection that has not sent a request.
    for (let waited = 0; waited < 3_000 && !unused.closed(); waited += 100) await delay(100)
    if (process.platform === 'darwin') expect(unused.closed()).toBe(true)
    else if (!unused.closed()) console.warn('bun: unused connection still open 3 s after close()')
  }, 15_000)

  it('answers the request in flight in full before closing', async () => {
    // Larger than a socket buffer, so part of it is still with Bun when the handler is done.
    const body = Buffer.alloc(8 * 1024 * 1024, 0x61)
    const app = ingenium({ transport: new BunAdapter() })
    app.get('/slow', async (ctx) => {
      await delay(400)
      ctx.send(body)
    })
    const server = await app.listen(0)
    client(server.port)
    const busy = client(server.port)
    busy.socket.write('GET /slow HTTP/1.1\r\nHost: h\r\n\r\n')
    await delay(150)
    expect(await settlesWithin(server.close(), 10_000)).toBe(true)
    await delay(300)
    const [head, payload = ''] = busy.received().split('\r\n\r\n')
    expect(head).toContain('200 OK')
    expect(payload.length).toBe(body.length)
  }, 20_000)

  it('keeps waiting for an open event stream until the deadline', async () => {
    const app = ingenium({ transport: new BunAdapter() })
    app.get('/events', (ctx) => {
      sse(ctx).send('first')
    })
    const server = await app.listen(0)
    const stream = client(server.port)
    stream.socket.write('GET /events HTTP/1.1\r\nHost: h\r\n\r\n')
    await delay(200)
    const started = Date.now()
    await server.close({ gracefulTimeoutMs: 1_000 })
    expect(Date.now() - started).toBeGreaterThanOrEqual(900)
    expect(stream.received()).toContain('first')
  }, 15_000)
})
