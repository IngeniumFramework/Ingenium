/**
 * Requests whose body never arrives in full, or arrives when nobody wants it.
 * Covers handlers that used to hang forever, truncated bodies that were accepted
 * as complete, and keep-alive connections that got stuck.
 */
import { afterEach, describe, expect, it } from 'vitest'
import { request as httpRequest } from 'node:http'
import { PassThrough } from 'node:stream'
import { ingenium, Http2cAdapter, IngeniumPayloadTooLargeError, type IngeniumApp } from '../src/index.ts'
import type { ListeningServer } from '../src/transport/types.ts'
import {
  delay,
  H2,
  h2frame,
  H2_POST_HEADERS,
  H2_PREFACE,
  rawConnect,
  until,
} from './transport-helpers.ts'

const servers: ListeningServer[] = []
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => s.close({ gracefulTimeoutMs: 20 })))
})
async function listen(app: IngeniumApp): Promise<number> {
  const server = await app.listen(0)
  servers.push(server)
  return server.port
}

/** POST route that records how reading the body turned out. */
function recorder(app: IngeniumApp, beforeRead?: () => Promise<void>): { outcome: string } {
  const state = { outcome: 'pending' }
  app.post('/', async (ctx) => {
    await beforeRead?.()
    try {
      state.outcome = `resolved:${await ctx.body.text()}`
    } catch (err) {
      state.outcome = `rejected:${(err as { statusCode?: number }).statusCode}`
    }
  })
  return state
}

const CHUNKED = 'POST / HTTP/1.1\r\nHost: x\r\nTransfer-Encoding: chunked\r\n\r\n'

describe('client disconnects during an upload', () => {
  it.each([
    ['chunked', `${CHUNKED}3\r\nabc\r\n`],
    ['content-length', 'POST / HTTP/1.1\r\nHost: x\r\nContent-Length: 10\r\n\r\nabc'],
  ])('rejects the body read with 400 (%s)', async (_name, bytes) => {
    const app = ingenium()
    const state = recorder(app)
    const client = await rawConnect(await listen(app), bytes)
    await delay(30)
    client.socket.destroy()
    await until(() => state.outcome !== 'pending')
    expect(state.outcome).toBe('rejected:400')
  })

  it('rejects when the handler starts reading after the client has left', async () => {
    const app = ingenium()
    const state = recorder(app, () => delay(100))
    const client = await rawConnect(
      await listen(app),
      'POST / HTTP/1.1\r\nHost: x\r\nContent-Length: 10\r\n\r\nabc',
    )
    await delay(30)
    client.socket.destroy()
    await until(() => state.outcome !== 'pending')
    expect(state.outcome).toBe('rejected:400')
  })

  it('destroys a stream that ctx.body.stream() was piped into', async () => {
    const sink = new PassThrough()
    sink.on('error', () => {})
    const app = ingenium()
    app.post('/', async (ctx) => {
      ctx.body.stream().pipe(sink)
      await delay(200)
    })
    const client = await rawConnect(await listen(app), `${CHUNKED}3\r\nabc\r\n`)
    await delay(30)
    client.socket.destroy()
    await until(() => sink.destroyed)
  })

  // node:http2 ends the readable side normally on RST_STREAM, so without a check
  // the handler received half a body and believed it was whole.
  it.each([
    ['CANCEL', 8],
    ['NO_ERROR', 0],
  ])('does not accept a truncated HTTP/2 body as complete (%s)', async (_name, code) => {
    const app = ingenium({ transport: new Http2cAdapter() })
    const state = recorder(app)
    const client = await rawConnect(
      await listen(app),
      Buffer.concat([
        H2_PREFACE,
        h2frame(H2.SETTINGS, 0, 0, Buffer.alloc(0)),
        h2frame(H2.HEADERS, 0x4, 1, H2_POST_HEADERS),
        h2frame(H2.DATA, 0, 1, Buffer.from('{"admin":false')),
      ]),
    )
    await delay(30)
    expect(state.outcome).toBe('pending')
    client.socket.write(h2frame(H2.RST_STREAM, 0, 1, Buffer.from([0, 0, 0, code])))
    await until(() => state.outcome !== 'pending')
    expect(state.outcome).toBe('rejected:400')
    client.socket.destroy()
  })

  it('survives an HTTP/2 stream reset with an error code', async () => {
    const app = ingenium({ transport: new Http2cAdapter() })
    app.post('/', async () => {
      await delay(50)
      return 'ok'
    })
    const client = await rawConnect(
      await listen(app),
      Buffer.concat([
        H2_PREFACE,
        h2frame(H2.SETTINGS, 0, 0, Buffer.alloc(0)),
        h2frame(H2.HEADERS, 0x5, 1, H2_POST_HEADERS),
        h2frame(H2.RST_STREAM, 0, 1, Buffer.from([0, 0, 0, 1])),
      ]),
    )
    // An unhandled 'error' here fails the whole run.
    await delay(120)
    client.socket.destroy()
  })
})

describe('bodies nobody reads', () => {
  it('does not wedge a keep-alive connection', async () => {
    const app = ingenium()
    app.post('/', () => 'one')
    app.get('/two', () => 'TWO')
    const body = 'a'.repeat(300_000)
    const client = await rawConnect(
      await listen(app),
      `${CHUNKED}${body.length.toString(16)}\r\n${body}\r\n0\r\n\r\nGET /two HTTP/1.1\r\nHost: x\r\n\r\n`,
    )
    await until(() => client.received.includes('TWO'))
    client.socket.destroy()
  })

  it('does not wedge the connection when only part of the stream is read', async () => {
    const app = ingenium()
    app.post('/', async (ctx) => {
      for await (const _ of ctx.body.stream()) break
      return 'one'
    })
    app.get('/two', () => 'TWO')
    const body = 'a'.repeat(300_000)
    const client = await rawConnect(
      await listen(app),
      `${CHUNKED}${body.length.toString(16)}\r\n${body}\r\n0\r\n\r\nGET /two HTTP/1.1\r\nHost: x\r\n\r\n`,
    )
    await until(() => client.received.includes('TWO'))
    client.socket.destroy()
  })
})

describe('transport ceiling', () => {
  it('applies to GET requests with a chunked body', async () => {
    let error: unknown
    const app = ingenium({ maxRequestBytes: 1_000 })
    app.get('/', async (ctx) => {
      try {
        for await (const _ of ctx.body.stream()) {
          /* drain */
        }
      } catch (err) {
        error = err
      }
      return 'done'
    })
    const body = 'a'.repeat(50_000)
    const client = await rawConnect(
      await listen(app),
      `GET / HTTP/1.1\r\nHost: x\r\nTransfer-Encoding: chunked\r\n\r\n${body.length.toString(16)}\r\n${body}\r\n0\r\n\r\n`,
    )
    await until(() => error !== undefined)
    expect(error).toBeInstanceOf(IngeniumPayloadTooLargeError)
    client.socket.destroy()
  })

  // Closing a socket with unread input sends RST, which made about half of the
  // clients report ECONNRESET instead of the 413.
  it.each([
    ['declared length', { 'content-length': '3000000' }],
    ['chunked', {}],
  ])('always delivers the 413 to a client that is still uploading (%s)', async (_name, headers) => {
    const app = ingenium({ maxRequestBytes: 1_000 })
    app.post('/', async (ctx) => ctx.body.text(1e9))
    const port = await listen(app)
    const attempt = (): Promise<number | string> =>
      new Promise((resolve) => {
        const req = httpRequest({ port, method: 'POST', headers }, (res) => {
          res.resume()
          res.on('end', () => resolve(res.statusCode ?? 0))
          res.on('error', (e) => resolve(String(e)))
        })
        req.on('error', (e) => resolve(String(e)))
        req.write(Buffer.alloc(1_500_000))
        req.end(Buffer.alloc(1_500_000))
      })
    const results = await Promise.all(Array.from({ length: 20 }, attempt))
    expect(results).toEqual(Array.from({ length: 20 }, () => 413))
  })

  it('refuses an oversized upload before the client sends it (Expect: 100-continue)', async () => {
    const app = ingenium({ maxRequestBytes: 1_000 })
    app.post('/', async (ctx) => ctx.body.text())
    const port = await listen(app)
    const expectRequest = (length: number): string =>
      `POST / HTTP/1.1\r\nHost: x\r\nContent-Length: ${length}\r\nExpect: 100-continue\r\n\r\n`

    const big = await rawConnect(port, expectRequest(5_000))
    await big.closed
    expect(big.received).toMatch(/^HTTP\/1\.1 413 /)

    const ok = await rawConnect(port, expectRequest(3))
    await until(() => ok.received.includes('100 Continue'))
    ok.socket.write('abc')
    await until(() => ok.received.endsWith('abc'))
    ok.socket.destroy()
  })

  it.each([Number.NaN, -1])('rejects maxRequestBytes: %s instead of disabling the cap', async (value) => {
    await expect(
      (async () => {
        const server = await ingenium({ maxRequestBytes: value }).listen(0)
        await server.close()
      })(),
    ).rejects.toBeInstanceOf(RangeError)
  })
})
