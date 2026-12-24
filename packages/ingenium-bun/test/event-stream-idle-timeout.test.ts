/**
 * The idle timeout is switched off for an event stream, on the connection. It
 * has to come back when the stream is over: otherwise the client keeps the
 * connection, or a request it never finishes sending, for as long as it likes.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { connect, type Socket } from 'node:net'
import { PassThrough, Readable } from 'node:stream'
import { ingenium, sse, type IngeniumApp } from 'ingenium'
import { BunAdapter, type BunAdapterOptions } from '../src/index.ts'

const hasBun = typeof (globalThis as { Bun?: unknown }).Bun !== 'undefined'
const delay = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

// Against a stand-in for `Bun.serve`, so the Node jobs cover the adapter's part.
describe.skipIf(hasBun)('event streams and the idle timeout (fake server)', () => {
  let fetch: (req: Request, server: unknown) => Promise<Response>
  const timeout = vi.fn()
  const fakeServer = {
    port: 1234,
    hostname: '127.0.0.1',
    requestIP: () => null,
    timeout,
    stop: () => Promise.resolve(),
  }

  beforeEach(() => {
    timeout.mockReset()
    vi.stubGlobal('Bun', {
      serve(opts: { fetch: typeof fetch }) {
        fetch = opts.fetch
        return fakeServer
      },
    })
  })
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  async function request(setup: (app: IngeniumApp) => void, adapter?: BunAdapterOptions) {
    const app = ingenium({ transport: new BunAdapter(adapter) })
    setup(app)
    await app.listen(0)
    const req = new Request('http://host.test/')
    return { req, res: await fetch(req, fakeServer) }
  }
  const seconds = (): unknown[] => timeout.mock.calls.map((call) => call[1])

  it('restores the configured timeout when the stream ends', async () => {
    const source = new PassThrough()
    const { req, res } = await request(
      (app) => app.get('/', (ctx) => ctx.stream(source, 'text/event-stream')),
      { idleTimeoutSeconds: 7 },
    )
    expect(seconds()).toEqual([0])
    source.end('data: only\n\n')
    expect(await res.text()).toBe('data: only\n\n')
    expect(seconds()).toEqual([0, 7])
    expect(timeout.mock.calls[1]?.[0]).toBe(req)
  })

  it('restores the default timeout when none is configured', async () => {
    const { res } = await request((app) =>
      app.get('/', (ctx) => ctx.stream(Readable.from(['data: x\n\n']), 'text/event-stream')),
    )
    await res.text()
    expect(seconds()).toEqual([0, 120])
  })

  it('restores it when the client cancels the stream', async () => {
    const { res } = await request((app) =>
      app.get('/', (ctx) => ctx.stream(new PassThrough(), 'text/event-stream')),
    )
    await res.body?.cancel()
    expect(seconds()).toEqual([0, 120])
  })

  it('restores it when the stream fails part way', async () => {
    const warn = vi.spyOn(process, 'emitWarning').mockImplementation(() => {})
    const source = new PassThrough()
    const { res } = await request((app) => app.get('/', (ctx) => ctx.stream(source, 'text/event-stream')))
    source.destroy(new Error('upstream gone'))
    await expect(res.text()).rejects.toThrow()
    expect(seconds()).toEqual([0, 120])
    warn.mockRestore()
  })

  it('survives a runtime that no longer knows the request', async () => {
    timeout.mockImplementation((_req: Request, s: number) => {
      if (s !== 0) throw new Error('request is gone')
    })
    const { res } = await request((app) =>
      app.get('/', (ctx) => ctx.stream(Readable.from(['data: x\n\n']), 'text/event-stream')),
    )
    expect(await res.text()).toBe('data: x\n\n')
    expect(seconds()).toEqual([0, 120])
  })

  it('has nothing to restore when the timeout is disabled', async () => {
    const { res } = await request(
      (app) => app.get('/', (ctx) => ctx.stream(Readable.from(['data: x\n\n']), 'text/event-stream')),
      { idleTimeoutSeconds: 0 },
    )
    await res.text()
    expect(seconds()).toEqual([0])
  })

  it('leaves the timeout of other streams alone', async () => {
    const { res } = await request((app) =>
      app.get('/', (ctx) => ctx.stream(Readable.from(['abc']), 'application/octet-stream')),
    )
    expect(await res.text()).toBe('abc')
    expect(timeout).not.toHaveBeenCalled()
  })
})

// Bun rounds its idle timer up, so a 1 s timeout takes up to about 4 s.
describe.skipIf(!hasBun)('event streams and the idle timeout (Bun)', () => {
  let socket: Socket | undefined
  let close: (() => Promise<void>) | undefined
  afterEach(async () => {
    socket?.destroy()
    await close?.()
    socket = undefined
    close = undefined
  })

  async function open(path: string): Promise<{ closed: () => boolean; received: () => string }> {
    const app = ingenium({ transport: new BunAdapter({ idleTimeoutSeconds: 1 }) })
    app.get('/finite', (ctx) => {
      const events = sse(ctx)
      events.send('only-one')
      setTimeout(() => events.close(), 50)
    })
    app.get('/quiet', (ctx) => {
      const events = sse(ctx)
      events.send('first')
      setTimeout(() => events.send('late'), 6_000)
    })
    const server = await app.listen(0)
    close = () => server.close({ gracefulTimeoutMs: 50 })
    const client = connect(server.port, '127.0.0.1')
    socket = client
    let closed = false
    let received = ''
    client.on('error', () => {})
    client.on('close', () => (closed = true))
    client.on('data', (chunk: Buffer) => (received += chunk.toString()))
    client.write(`GET ${path} HTTP/1.1\r\nHost: h\r\n\r\n`)
    return { closed: () => closed, received: () => received }
  }
  const until = async (check: () => boolean, timeoutMs: number): Promise<boolean> => {
    const deadline = Date.now() + timeoutMs
    while (!check() && Date.now() < deadline) await delay(50)
    return check()
  }

  it('closes an idle connection after its event stream has ended', async () => {
    const client = await open('/finite')
    expect(await until(() => client.received().includes('only-one'), 5_000)).toBe(true)
    expect(await until(client.closed, 12_000)).toBe(true)
  }, 20_000)

  it('closes a connection that starts another request after the stream and never finishes it', async () => {
    const client = await open('/finite')
    expect(await until(() => client.received().includes('only-one'), 5_000)).toBe(true)
    await delay(300)
    socket?.write('GET /finite HTTP/1.1\r\nHost: h\r\nX-Never-Ends: ')
    expect(await until(client.closed, 12_000)).toBe(true)
  }, 20_000)

  it('still keeps a quiet event stream open past the timeout', async () => {
    const client = await open('/quiet')
    expect(await until(() => client.received().includes('late'), 12_000)).toBe(true)
    expect(client.closed()).toBe(false)
  }, 20_000)
})
