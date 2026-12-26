import { afterEach, describe, expect, it } from 'vitest'
import { connect as h2connect, type ClientHttp2Session } from 'node:http2'
import { ingenium, Http2cAdapter, type Http2LimitOptions } from '../src/index.ts'
import type { ListeningServer } from '../src/transport/types.ts'
import { delay, H2, h2frame, H2_POST_HEADERS, H2_PREFACE, rawConnect, until } from './transport-helpers.ts'

let server: ListeningServer | undefined
let session: ClientHttp2Session | undefined
afterEach(async () => {
  session?.destroy()
  await server?.close({ gracefulTimeoutMs: 20 })
  server = undefined
  session = undefined
})

async function connect(limits: Http2LimitOptions, handler: () => Promise<unknown>): Promise<ClientHttp2Session> {
  const app = ingenium({ transport: new Http2cAdapter(limits) })
  app.get('/', handler)
  server = await app.listen(0)
  const client = h2connect(`http://127.0.0.1:${server.port}`)
  session = client
  client.on('error', () => {})
  await new Promise<void>((r) => client.once('remoteSettings', () => r()))
  return client
}

describe('security: HTTP/2 resource limits', () => {
  it('caps concurrent requests per connection (Node allows 2^32-1 by default)', async () => {
    let active = 0
    let peak = 0
    const client = await connect({}, async () => {
      peak = Math.max(peak, ++active)
      await delay(50)
      active--
      return 'ok'
    })
    for (let i = 0; i < 300; i++) client.request({ ':path': '/' }).on('error', () => {}).resume()
    await delay(80)
    expect(peak).toBeGreaterThan(0)
    expect(peak).toBeLessThanOrEqual(100)
  })

  it('closes idle connections but not ones with a request in progress', async () => {
    // The idle window also has to cover the gap between connecting and sending
    // the request. At 60 ms a busy machine lost that race: the server closed
    // the still idle session and refused the stream.
    const client = await connect({ sessionIdleTimeoutMs: 300 }, async () => {
      await delay(900)
      return 'slow'
    })
    let body = ''
    const stream = client.request({ ':path': '/' })
    stream.on('data', (c: Buffer) => (body += c.toString()))
    await new Promise<void>((r) => stream.once('close', () => r()))
    expect(body).toBe('slow')
    await until(() => client.destroyed)
  })

  it('drops a request whose body never finishes', async () => {
    let started = false
    let failed = false
    const app = ingenium({ transport: new Http2cAdapter({ requestTimeoutMs: 80 }) })
    app.post('/', async (ctx) => {
      started = true
      await ctx.body.text().catch(() => (failed = true))
    })
    server = await app.listen(0)
    const client = await rawConnect(
      server.port,
      Buffer.concat([
        H2_PREFACE,
        h2frame(H2.SETTINGS, 0, 0, Buffer.alloc(0)),
        h2frame(H2.HEADERS, 0x4, 1, H2_POST_HEADERS),
      ]),
    )
    await until(() => started)
    await until(() => failed)
    client.socket.destroy()
  })

  it('shuts down promptly while an idle client stays connected', async () => {
    const client = await connect({}, async () => 'ok')
    const start = Date.now()
    await server?.close()
    expect(Date.now() - start).toBeLessThan(1_000)
    await until(() => client.closed)
    server = undefined
  })

  it.each([{ maxConcurrentStreams: 0 }, { sessionIdleTimeoutMs: Number.NaN }, { requestTimeoutMs: -1 }])(
    'rejects invalid limits: %o',
    (limits) => {
      expect(() => new Http2cAdapter(limits)).toThrow(RangeError)
    },
  )
})
