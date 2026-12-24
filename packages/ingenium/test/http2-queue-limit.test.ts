/**
 * The per-connection limit on response data that is waiting to be sent. It
 * exists for the client that requests large responses and reads nothing
 * (`security-stalled-reader.test.ts`). It used to count every waiting byte, so
 * one client that was busy downloading a single large buffered response had all
 * its other requests on that connection refused until the download was done.
 */
import { afterEach, describe, expect, it } from 'vitest'
import { connect as h2connect, constants, type ClientHttp2Session, type ClientHttp2Stream } from 'node:http2'
import { ingenium, Http2cAdapter } from '../src/index.ts'
import type { ListeningServer } from '../src/transport/types.ts'
import { delay, until } from './transport-helpers.ts'

const MIB = 1024 * 1024
// One buffer for every response: what waits is counted, not copied.
const big = Buffer.alloc(16 * MIB, 0x61)

let server: ListeningServer | undefined
let session: ClientHttp2Session | undefined
afterEach(async () => {
  session?.destroy()
  await server?.close({ gracefulTimeoutMs: 20 })
  server = undefined
  session = undefined
})

async function connect(responseStallTimeoutMs?: number): Promise<ClientHttp2Session> {
  const app = ingenium({
    transport: new Http2cAdapter(responseStallTimeoutMs === undefined ? {} : { responseStallTimeoutMs }),
  })
  app.get('/report', (ctx) => ctx.send(big))
  app.get('/ping', () => 'pong')
  server = await app.listen(0)
  const client = h2connect(`http://127.0.0.1:${server.port}`)
  session = client
  client.on('error', () => {})
  await new Promise<void>((r) => client.once('remoteSettings', () => r()))
  return client
}

/** A download that takes one chunk every `everyMs`: slow, but never stopped. */
function download(client: ClientHttp2Session, everyMs: number): { stream: ClientHttp2Stream; received: () => number } {
  const stream = client.request({ ':path': '/report' })
  let received = 0
  stream.on('error', () => {})
  stream.on('data', (chunk: Buffer) => {
    received += chunk.length
    stream.pause()
    setTimeout(() => stream.resume(), everyMs)
  })
  return { stream, received: () => received }
}

/** Status and body, or the reset code. */
function ping(client: ClientHttp2Session): Promise<string> {
  return new Promise((resolve) => {
    const stream = client.request({ ':path': '/ping' })
    let status: unknown
    let body = ''
    stream.on('response', (headers) => (status = headers[':status']))
    stream.on('data', (chunk: Buffer) => (body += chunk.toString()))
    stream.on('end', () => resolve(`${String(status)} ${body}`))
    stream.on('error', () => resolve(`reset ${stream.rstCode}`))
  })
}

describe('HTTP/2: limit on response data waiting per connection', () => {
  it.each([
    ['default', undefined],
    ['with the stall guard disabled', 0],
  ])('serves other requests while a large response is being downloaded (%s)', async (_name, stall) => {
    const client = await connect(stall)
    const { received } = download(client, 10)
    await until(() => received() > 256 * 1024)
    for (let i = 0; i < 3; i++) {
      expect(await ping(client)).toBe('200 pong')
      await delay(20)
    }
    // Still far from done: the pings were answered during the download.
    expect(received()).toBeLessThan(big.length)
  })

  it('still refuses requests when the client takes nothing of what is waiting', async () => {
    const client = await connect()
    // Never read: the stream's window fills up and the rest waits on the server.
    const stuck = client.request({ ':path': '/report' })
    stuck.on('error', () => {})
    // Refused from the moment the response is waiting, whenever that is.
    let answer = ''
    const deadline = Date.now() + 5_000
    while (!answer.startsWith('reset') && Date.now() < deadline) {
      await delay(20)
      answer = await ping(client)
    }
    expect(answer).toBe(`reset ${constants.NGHTTP2_ENHANCE_YOUR_CALM}`)
  })

  it('refuses requests once more is waiting than even a reading client may have', async () => {
    const client = await connect()
    // Five moving downloads of 16 MiB are over the 64 MiB a connection may have
    // waiting. Started one by one: a response nobody has taken anything of yet
    // counts as not being taken.
    for (let i = 0; i < 5; i++) {
      if (i === 4) expect(await ping(client)).toBe('200 pong')
      const { received } = download(client, 10)
      // Past the first slices, so that the server has seen writes complete.
      await until(() => received() > 256 * 1024)
    }
    expect(await ping(client)).toBe(`reset ${constants.NGHTTP2_ENHANCE_YOUR_CALM}`)
  })
})
