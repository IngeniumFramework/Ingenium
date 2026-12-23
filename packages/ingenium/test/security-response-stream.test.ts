/**
 * Stream response bodies against real sockets. `source.pipe(res)` used to be the
 * whole implementation, so a failing source crashed the process and a client
 * that left kept the source (file descriptor, producer) alive forever.
 *
 * An unhandled 'error' event fails the vitest run, so "does not crash" is
 * asserted by these tests completing.
 */
import { afterEach, describe, expect, it } from 'vitest'
import { createReadStream } from 'node:fs'
import { PassThrough, Readable } from 'node:stream'
import { connect as h2connect, type ClientHttp2Session } from 'node:http2'
import { ingenium, Http2cAdapter, enableWebSockets, type IngeniumApp } from '../src/index.ts'
import type { ListeningServer } from '../src/transport/types.ts'
import { delay, rawConnect, until } from './transport-helpers.ts'

const GET = 'GET / HTTP/1.1\r\nHost: x\r\n\r\n'

const servers: ListeningServer[] = []
const sessions: ClientHttp2Session[] = []
afterEach(async () => {
  for (const s of sessions.splice(0)) s.destroy()
  await Promise.all(servers.splice(0).map((s) => s.close({ gracefulTimeoutMs: 20 })))
})

async function listen(app: IngeniumApp): Promise<number> {
  const server = await app.listen(0)
  servers.push(server)
  return server.port
}

function endless(): Readable {
  return new Readable({
    read() {
      setTimeout(() => this.push(Buffer.alloc(1024)), 1)
    },
  })
}

interface H2Result {
  status: number
  body: string
  headers: Record<string, unknown>
  error: string | undefined
}

function h2get(port: number, headers: Record<string, string> = {}): Promise<H2Result> {
  const session = h2connect(`http://127.0.0.1:${port}`)
  session.on('error', () => {})
  sessions.push(session)
  return new Promise((resolve) => {
    const out: H2Result = { status: 0, body: '', headers: {}, error: undefined }
    const stream = session.request({ ':path': '/', ...headers })
    stream.on('response', (h) => {
      out.status = Number(h[':status'])
      out.headers = h
    })
    stream.on('data', (c: Buffer) => (out.body += c.toString()))
    stream.on('error', (e: NodeJS.ErrnoException) => (out.error = e.code))
    stream.on('close', () => resolve(out))
  })
}

// Same behavior is required with and without WebSockets enabled; these used to
// be two copies of the adapter.
for (const withWs of [false, true]) {
  const makeApp = (): IngeniumApp => {
    const app = ingenium()
    if (withWs) enableWebSockets(app)
    return app
  }

  describe(`stream responses over HTTP/1 (${withWs ? 'WebSockets enabled' : 'default'})`, () => {
    it('answers 500 when the source fails before the first byte', async () => {
      const app = makeApp()
      app.get('/', (ctx) => {
        ctx.set('cache-control', 'public, max-age=3600')
        ctx.stream(createReadStream('/definitely/not/here'), 'text/plain')
      })
      const client = await rawConnect(await listen(app), GET)
      await until(() => client.received.includes('INTERNAL_ERROR'))
      expect(client.received).toMatch(/^HTTP\/1\.1 500 Internal Server Error\r\n/)
      expect(client.received).toContain('application/json')
      // Headers meant for the successful response must not go out with the error.
      expect(client.received).not.toContain('max-age')
      expect(client.received).not.toContain('definitely')
      client.socket.destroy()
    })

    it('cuts the connection when the source fails part way, so the client sees truncation', async () => {
      const app = makeApp()
      app.get('/', (ctx) => {
        const body = new PassThrough()
        body.write('partial')
        setTimeout(() => body.destroy(new Error('disk gone')), 20)
        ctx.stream(body)
      })
      const client = await rawConnect(await listen(app), GET)
      await client.closed
      expect(client.received).toContain('partial')
      // The terminating chunk would tell the client that the body is complete.
      expect(client.received).not.toContain('0\r\n\r\n')
    })

    it('destroys the source when the client disconnects', async () => {
      const source = endless()
      const app = makeApp()
      app.get('/', (ctx) => ctx.stream(source))
      const client = await rawConnect(await listen(app), GET)
      await until(() => client.received.length > 1000)
      client.socket.resetAndDestroy()
      await until(() => source.destroyed)
    })
  })
}

describe('stream responses over HTTP/1', () => {
  it('destroys sources of pipelined responses that never got their turn', async () => {
    const sources: Readable[] = []
    const app = ingenium()
    app.get('/', (ctx) => {
      const s = endless()
      sources.push(s)
      ctx.stream(s)
    })
    const client = await rawConnect(await listen(app), GET.repeat(3))
    await until(() => sources.length === 3)
    client.socket.destroy()
    await until(() => sources.every((s) => s.destroyed))
  })

  it('answers 500 when the stream already failed before it was handed over', async () => {
    const app = ingenium()
    app.get('/', async (ctx) => {
      const body = new PassThrough()
      body.on('error', () => {})
      body.destroy(new Error('early'))
      await delay(5)
      ctx.stream(body)
    })
    const res = await fetch(`http://127.0.0.1:${await listen(app)}/`)
    expect(res.status).toBe(500)
  })

  it('answers 500 for an object-mode stream of records', async () => {
    const app = ingenium()
    app.get('/', (ctx) => ctx.stream(Readable.from([{ a: 1 }])))
    const res = await fetch(`http://127.0.0.1:${await listen(app)}/`)
    expect(res.status).toBe(500)
  })

  it('does not let a short body desynchronize a keep-alive connection', async () => {
    const app = ingenium()
    app.get('/', (ctx) => {
      ctx.set('content-length', '10')
      ctx.stream(Readable.from([Buffer.from('abc')]))
    })
    app.get('/second', () => 'SECOND')
    const client = await rawConnect(
      await listen(app),
      `${GET}GET /second HTTP/1.1\r\nHost: x\r\n\r\n`,
    )
    await client.closed
    // Sent on the same connection, it would be read as the missing 7 bytes.
    expect(client.received).not.toContain('SECOND')
  })

  it('never writes past the declared Content-Length', async () => {
    const app = ingenium()
    app.get('/', (ctx) => {
      ctx.set('content-length', '3')
      ctx.stream(Readable.from([Buffer.from('abc'), Buffer.from('HTTP/1.1 200 Injected')]))
    })
    const client = await rawConnect(await listen(app), GET)
    await client.closed
    expect(client.received).not.toContain('Injected')
  })

  it('sends event-stream headers before the first event', async () => {
    const app = ingenium()
    const body = new PassThrough()
    app.get('/', (ctx) => ctx.stream(body, 'text/event-stream'))
    const client = await rawConnect(await listen(app), GET)
    await until(() => client.received.includes('text/event-stream'))
    client.socket.destroy()
    await until(() => body.destroyed)
  })

  it('sends no body and destroys the source for HEAD, 204 and 304', async () => {
    const sources: Readable[] = []
    const make = (): Readable => {
      const s = endless()
      sources.push(s)
      return s
    }
    const app = ingenium()
    app.head('/', (ctx) => {
      ctx.set('content-length', '99')
      ctx.stream(make())
    })
    app.get('/204', (ctx) => ctx.status(204).stream(make()))
    app.get('/304', (ctx) => ctx.status(304).stream(make()))
    const port = await listen(app)
    for (const [method, path] of [['HEAD', '/'], ['GET', '/204'], ['GET', '/304']]) {
      // A second request on the connection proves the framing is intact.
      const client = await rawConnect(
        port,
        `${method} ${path} HTTP/1.1\r\nHost: x\r\n\r\nGET /missing HTTP/1.1\r\nHost: x\r\n\r\n`,
      )
      await until(() => client.received.includes('NOT_FOUND'))
      const [first, second] = client.received.split('\r\n\r\n')
      if (method === 'HEAD') expect(first).toMatch(/content-length: 99/i)
      expect(second).toMatch(/^HTTP\/1\.1 404/)
      client.socket.destroy()
    }
    await until(() => sources.length === 3 && sources.every((s) => s.destroyed))
  })
})

describe('buffered responses over HTTP/1', () => {
  it('replaces a stale content-length and drops a copied transfer-encoding', async () => {
    const app = ingenium()
    app.get('/', (ctx) => {
      ctx.set('content-length', '500').set('transfer-encoding', 'chunked')
      ctx.text('hi')
    })
    const client = await rawConnect(await listen(app), GET)
    await until(() => client.received.endsWith('hi'))
    expect(client.received).toMatch(/content-length: 2\r\n/i)
    expect(client.received).not.toMatch(/transfer-encoding/i)
    client.socket.destroy()
  })

  it('reports the GET length on HEAD', async () => {
    const app = ingenium()
    app.head('/', () => 'hello')
    const res = await fetch(`http://127.0.0.1:${await listen(app)}/`, { method: 'HEAD' })
    expect(res.headers.get('content-length')).toBe('5')
  })

  it('ignores headers set to undefined', async () => {
    const app = ingenium()
    app.get('/', (ctx) => {
      ctx.set('x-optional', undefined as unknown as string)
      ctx.text('ok')
    })
    const res = await fetch(`http://127.0.0.1:${await listen(app)}/`)
    expect(res.status).toBe(200)
    expect(res.headers.has('x-optional')).toBe(false)
  })

  it('answers a clean 500 when the response cannot be written', async () => {
    const app = ingenium()
    app.get('/', (ctx) => {
      ctx._headers['x-bad'] = 'snowman \u2603'
      ctx.text('secret')
    })
    const client = await rawConnect(await listen(app), GET)
    await until(() => client.received.includes('INTERNAL_ERROR'))
    expect(client.received).toMatch(/^HTTP\/1\.1 500 Internal Server Error\r\n/)
    expect(client.received).not.toContain('secret')
    client.socket.destroy()
  })
})

describe('stream responses over HTTP/2', () => {
  it('answers 500 when the source fails before the first byte', async () => {
    const app = ingenium({ transport: new Http2cAdapter() })
    app.get('/', (ctx) => ctx.stream(createReadStream('/definitely/not/here')))
    const res = await h2get(await listen(app))
    expect(res.status).toBe(500)
    expect(JSON.parse(res.body).code).toBe('INTERNAL_ERROR')
  })

  it('resets the stream when the source fails part way', async () => {
    const app = ingenium({ transport: new Http2cAdapter() })
    app.get('/', (ctx) => {
      const body = new PassThrough()
      body.write('partial')
      setTimeout(() => body.destroy(new Error('disk gone')), 20)
      ctx.stream(body)
    })
    const res = await h2get(await listen(app))
    expect(res.body).toBe('partial')
    expect(res.error).toBe('ERR_HTTP2_STREAM_ERROR')
  })

  it('destroys the source when the client disconnects', async () => {
    const source = endless()
    const app = ingenium({ transport: new Http2cAdapter() })
    app.get('/', (ctx) => ctx.stream(source))
    void h2get(await listen(app))
    await until(() => source.readableDidRead)
    sessions[0]?.destroy()
    await until(() => source.destroyed)
  })

  it('sends no body for HEAD, 204 and 304', async () => {
    const app = ingenium({ transport: new Http2cAdapter() })
    app.head('/', () => 'hello')
    app.get('/204', (ctx) => ctx.text('x', 204))
    app.get('/304', (ctx) => ctx.text('x', 304))
    const port = await listen(app)
    const head = await h2get(port, { ':method': 'HEAD' })
    expect(head).toMatchObject({ status: 200, body: '', error: undefined })
    expect(head.headers['content-length']).toBe('5')
    expect(await h2get(port, { ':path': '/204' })).toMatchObject({ status: 204, body: '', error: undefined })
    expect(await h2get(port, { ':path': '/304' })).toMatchObject({ status: 304, body: '', error: undefined })
  })
})
