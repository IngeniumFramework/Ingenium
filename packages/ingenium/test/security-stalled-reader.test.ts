/**
 * Clients that ask for a response and then stop reading it. Each one used to hold
 * its response, buffers and open files for as long as it kept the connection.
 */
import { afterEach, describe, expect, it } from 'vitest'
import { PassThrough, Readable } from 'node:stream'
import { connect as h2connect, type ClientHttp2Session, type ClientHttp2Stream } from 'node:http2'
import { connect as netConnect, type Socket } from 'node:net'
import { ingenium, Http2cAdapter, NodeAdapter, type IngeniumApp } from '../src/index.ts'
import type { ListeningServer } from '../src/transport/types.ts'
import { delay, until } from './transport-helpers.ts'

const STALL = 300

let server: ListeningServer | undefined
let session: ClientHttp2Session | undefined
let socket: Socket | undefined
afterEach(async () => {
  session?.destroy()
  socket?.destroy()
  await server?.close({ gracefulTimeoutMs: 20 })
  server = undefined
  session = undefined
  socket = undefined
})

function endless(): Readable {
  return new Readable({
    read() {
      this.push(Buffer.alloc(65_536))
    },
  })
}

describe('security: stalled readers over HTTP/2', () => {
  async function connect(app: IngeniumApp, initialWindowSize: number): Promise<ClientHttp2Session> {
    server = await app.listen(0)
    const client = h2connect(`http://127.0.0.1:${server.port}`, { settings: { initialWindowSize } })
    session = client
    client.on('error', () => {})
    await new Promise<void>((r) => client.once('localSettings', () => r()))
    return client
  }
  const makeApp = (): IngeniumApp =>
    ingenium({ transport: new Http2cAdapter({ responseStallTimeoutMs: STALL }) })

  function open(client: ClientHttp2Session, path: string): { stream: ClientHttp2Stream; closed: () => boolean } {
    const stream = client.request({ ':path': path })
    let closed = false
    stream.on('error', () => {})
    stream.on('close', () => (closed = true))
    return { stream, closed: () => closed }
  }

  it('releases streams and buffers of a client with a zero window', async () => {
    const sources: Readable[] = []
    const app = makeApp()
    app.get('/stream', (ctx) => {
      const source = endless()
      sources.push(source)
      ctx.stream(source)
    })
    app.get('/buffer', () => 'x'.repeat(500_000))
    app.get('/small', () => 'x')
    const client = await connect(app, 0)
    const streams = ['/stream', '/stream', '/buffer', '/small'].map((path) => open(client, path))
    await until(() => sources.length === 2 && sources.every((s) => s.destroyed))
    await until(() => streams.every((s) => s.closed()))
  })

  it('refuses more requests while a connection has too much waiting to be sent', async () => {
    let handled = 0
    const app = makeApp()
    app.get('/', () => {
      handled++
      return Buffer.alloc(2_000_000)
    })
    const client = await connect(app, 0)
    const streams = Array.from({ length: 50 }, () => open(client, '/'))
    await until(() => streams.filter((s) => s.closed()).length >= 40)
    // 10 MiB is reached after 6 responses of 2 MB.
    expect(handled).toBeLessThan(15)
  })

  it('does not let one moving stream vouch for a stuck one', async () => {
    const sources: Record<string, Readable> = {}
    const app = makeApp()
    app.get('/:id', (ctx) => {
      ctx.stream((sources[ctx.params.id] = endless()))
    })
    const client = await connect(app, 65_535)
    const moving = open(client, '/moving')
    moving.stream.resume()
    // Never read, so its window runs out and stays that way.
    open(client, '/stuck')
    await until(() => sources.stuck?.destroyed === true)
    expect(sources.moving?.destroyed).toBe(false)
  })

  it.each(['/buffer', '/stream'])('lets a slow reader finish (%s)', async (path) => {
    const size = 400_000
    const app = makeApp()
    app.get('/buffer', () => Buffer.alloc(size))
    // One chunk, so that progress inside a chunk is what counts.
    app.get('/stream', (ctx) => ctx.stream(Readable.from([Buffer.alloc(size)])))
    const client = await connect(app, 16_384)
    const { stream, closed } = open(client, path)
    const start = Date.now()
    let received = 0
    stream.on('data', (chunk: Buffer) => {
      received += chunk.length
      stream.pause()
      setTimeout(() => stream.resume(), STALL / 10)
    })
    await until(closed, 10_000)
    expect(received).toBe(size)
    // Otherwise this test proves nothing.
    expect(Date.now() - start).toBeGreaterThan(STALL * 1.5)
  })

  it('ignores the time during which nothing is waiting to be sent', async () => {
    const events = new PassThrough()
    const app = makeApp()
    app.get('/', (ctx) => ctx.stream(events, 'text/event-stream'))
    const client = await connect(app, 65_535)
    const { stream, closed } = open(client, '/')
    let received = ''
    stream.on('data', (chunk: Buffer) => (received += chunk.toString()))
    events.write('one')
    await until(() => received === 'one')
    await delay(STALL * 3)
    events.write('two')
    await until(() => received === 'onetwo')
    expect(closed()).toBe(false)
    events.end()
  })
})

describe('security: stalled readers over HTTP/1', () => {
  const makeApp = (): IngeniumApp =>
    ingenium({ transport: new NodeAdapter({ responseStallTimeoutMs: STALL }) })

  async function get(app: IngeniumApp): Promise<Socket> {
    server = await app.listen(0)
    socket = netConnect(server.port, '127.0.0.1')
    socket.on('error', () => {})
    socket.write('GET / HTTP/1.1\r\nHost: x\r\n\r\n')
    return socket
  }

  it('disconnects a client that stops reading', async () => {
    let source: Readable | undefined
    const app = makeApp()
    app.get('/', (ctx) => ctx.stream((source = endless())))
    ;(await get(app)).pause()
    await until(() => source?.destroyed === true)
  })

  it('leaves quiet event streams and slow handlers alone', async () => {
    const events = new PassThrough()
    const app = makeApp()
    app.get('/', async (ctx) => {
      await delay(STALL * 2)
      ctx.stream(events, 'text/event-stream')
    })
    const client = await get(app)
    let received = ''
    client.on('data', (chunk: Buffer) => (received += chunk.toString()))
    await until(() => received.includes('event-stream'))
    await delay(STALL * 3)
    events.write('hello')
    await until(() => received.includes('hello'))
    events.end()
  })
})

describe('responseStallTimeoutMs', () => {
  it.each([-1, Number.NaN, 2 ** 31])('rejects %s', (responseStallTimeoutMs) => {
    expect(() => new NodeAdapter({ responseStallTimeoutMs })).toThrow(RangeError)
    expect(() => new Http2cAdapter({ responseStallTimeoutMs })).toThrow(RangeError)
  })
})
