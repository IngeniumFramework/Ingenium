/**
 * The HTTP/1 side of `responseStallTimeoutMs`: who it must not disconnect.
 *
 * The guard used to borrow Node's socket timer. That timer cannot see progress
 * through TLS, so a healthy client on a slow link lost large downloads, and it
 * stayed armed on the connection after the response, where it cut the next
 * request's handler. `security-stalled-reader.test.ts` covers who it must
 * disconnect.
 */
import { describe, expect, it } from 'vitest'
import { Readable } from 'node:stream'
import { connect as netConnect, type Socket } from 'node:net'
import { connect as tlsConnect } from 'node:tls'
import { ingenium, Http2Adapter, NodeAdapter, type IngeniumApp, type Transport } from '../src/index.ts'
import type { ListeningServer } from '../src/transport/types.ts'
import { delay, selfSignedCert, until } from './transport-helpers.ts'

const MIB = 1024 * 1024
const pems = selfSignedCert()

type Kind = 'tcp' | 'tls'
const transport = (kind: Kind, responseStallTimeoutMs: number): Transport =>
  kind === 'tls'
    ? new Http2Adapter({ ...pems, allowHttp1: true, responseStallTimeoutMs })
    : new NodeAdapter({ responseStallTimeoutMs })

async function open(kind: Kind, port: number): Promise<Socket> {
  const socket =
    kind === 'tls'
      ? tlsConnect({ port, host: '127.0.0.1', rejectUnauthorized: false, ALPNProtocols: ['http/1.1'] })
      : netConnect({ port, host: '127.0.0.1' })
  socket.on('error', () => {})
  await new Promise<void>((resolve, reject) => {
    socket.once(kind === 'tls' ? 'secureConnect' : 'connect', () => resolve())
    socket.once('error', reject)
  })
  return socket
}

/** Run `body` against a listening app and always close both ends. */
async function withServer(
  kind: Kind,
  stallMs: number,
  routes: (app: IngeniumApp) => void,
  body: (socket: Socket, server: ListeningServer) => Promise<void>,
): Promise<void> {
  const app = ingenium({ transport: transport(kind, stallMs) })
  routes(app)
  const server = await app.listen(0)
  let socket: Socket | undefined
  try {
    socket = await open(kind, server.port)
    await body(socket, server)
  } finally {
    socket?.destroy()
    await server.close({ gracefulTimeoutMs: 20 })
  }
}

const GET = (path: string, extra = ''): string => `GET ${path} HTTP/1.1\r\nHost: x\r\n${extra}\r\n`

/**
 * Download at a steady, limited rate: `bytesPerStep` every `stepMs`. Resolves
 * with the number of bytes received once the server ends the connection.
 */
function slowDownload(socket: Socket, bytesPerStep: number, stepMs: number): Promise<number> {
  let received = 0
  let budget = bytesPerStep
  socket.on('data', (chunk: Buffer) => {
    received += chunk.length
    budget -= chunk.length
    if (budget <= 0) socket.pause()
  })
  const step = setInterval(() => {
    budget = bytesPerStep
    socket.resume()
  }, stepMs)
  return new Promise((resolve) => {
    socket.once('close', () => {
      clearInterval(step)
      resolve(received)
    })
  })
}

describe('responseStallTimeoutMs over HTTP/1: slow but healthy clients', () => {
  // The download takes several times the timeout, and the client is never more
  // than one step (a tenth of the timeout) without reading.
  const STALL = 1_000
  const SIZE = 16 * MIB
  const payload = Buffer.alloc(SIZE, 0x61)

  it.concurrent.each(['tls', 'tcp'] as const)(
    'lets a slow client finish a large buffered body (%s)',
    async (kind) => {
      await withServer(
        kind,
        STALL,
        (app) => app.get('/big', (ctx) => ctx.send(payload)),
        async (socket) => {
          const started = Date.now()
          socket.write(GET('/big', 'Connection: close\r\n'))
          const received = await slowDownload(socket, 384 * 1024, 100)
          expect(received).toBeGreaterThanOrEqual(SIZE)
          // Otherwise this did not test a client slower than the timeout.
          expect(Date.now() - started).toBeGreaterThan(STALL * 2)
        },
      )
    },
    30_000,
  )

  it.concurrent.each(['tls', 'tcp'] as const)(
    'lets a slow client finish a stream that yields one huge chunk (%s)',
    async (kind) => {
      await withServer(
        kind,
        STALL,
        (app) => app.get('/big', (ctx) => ctx.stream(Readable.from([payload]), 'application/octet-stream')),
        async (socket) => {
          socket.write(GET('/big', 'Connection: close\r\n'))
          const received = await slowDownload(socket, 384 * 1024, 100)
          expect(received).toBeGreaterThanOrEqual(SIZE)
        },
      )
    },
    30_000,
  )

  it.concurrent(
    'lets a large text body through unchanged when it is sent in slices',
    async () => {
      // Multi-byte characters across slice boundaries must survive.
      const text = 'grüße→'.repeat(60_000)
      await withServer(
        'tcp',
        STALL,
        (app) => app.get('/text', (ctx) => ctx.text(text)),
        async (socket) => {
          const chunks: Buffer[] = []
          socket.on('data', (chunk: Buffer) => chunks.push(chunk))
          socket.write(GET('/text', 'Connection: close\r\n'))
          await new Promise((r) => socket.once('close', r))
          const raw = Buffer.concat(chunks)
          const body = raw.subarray(raw.indexOf('\r\n\r\n') + 4)
          expect(raw.subarray(0, 200).toString('latin1')).toContain(`content-length: ${Buffer.byteLength(text)}`)
          expect(body.toString('utf8')).toBe(text)
        },
      )
    },
    30_000,
  )
})

describe('responseStallTimeoutMs over HTTP/1: clients that stop reading', () => {
  const STALL = 300

  it.concurrent.each(['tls', 'tcp'] as const)(
    'disconnects a client that reads nothing of a large buffered body (%s)',
    async (kind) => {
      // Larger than what the sockets on both ends will buffer by themselves.
      const SIZE = 48 * MIB
      const payload = Buffer.alloc(SIZE, 0x61)
      await withServer(
        kind,
        STALL,
        (app) => app.get('/big', (ctx) => ctx.send(payload)),
        async (socket) => {
          socket.pause()
          socket.write(GET('/big'))
          await delay(STALL * 5)
          // A paused socket does not notice that the other end is gone. Read
          // what is left: after a disconnect that is less than the body.
          let received = 0
          socket.on('data', (chunk: Buffer) => (received += chunk.length))
          const closed = new Promise((r) => socket.once('close', r))
          socket.resume()
          await Promise.race([closed, delay(5_000)])
          expect(socket.destroyed).toBe(true)
          expect(received).toBeLessThan(SIZE)
        },
      )
    },
    30_000,
  )
})

describe('responseStallTimeoutMs over HTTP/1: only while a response is being written', () => {
  const STALL = 200
  const routes = (app: IngeniumApp): void => {
    app.get('/fast', () => 'fast')
    app.get('/slow', async () => {
      await delay(STALL * 3)
      return 'slow-done'
    })
    app.get('/small', () => 'small-done')
    app.get('/big', (ctx) => ctx.send(Buffer.alloc(2 * MIB, 0x62)))
  }
  const collect = (socket: Socket): { text: () => string } => {
    let text = ''
    socket.on('data', (chunk: Buffer) => (text += chunk.toString('latin1')))
    return { text: () => text }
  }

  it.concurrent.each(['tcp', 'tls'] as const)(
    'does not cut the slow handler of a pipelined request (%s)',
    async (kind) => {
      await withServer(kind, STALL, routes, async (socket) => {
        const seen = collect(socket)
        socket.write(GET('/fast') + GET('/slow'))
        await until(() => seen.text().includes('slow-done') || socket.destroyed, 5_000)
        expect(seen.text()).toContain('slow-done')
      })
    },
  )

  it.concurrent.each(['tcp', 'tls'] as const)(
    'does not cut the slow handler of the next keep-alive request (%s)',
    async (kind) => {
      await withServer(kind, STALL, routes, async (socket) => {
        const seen = collect(socket)
        socket.write(GET('/fast'))
        await until(() => seen.text().includes('fast'))
        socket.write(GET('/slow'))
        await until(() => seen.text().includes('slow-done') || socket.destroyed, 5_000)
        expect(seen.text()).toContain('slow-done')
        // And the connection is not cut while it sits idle afterwards.
        await delay(STALL * 2)
        expect(socket.destroyed).toBe(false)
        socket.write(GET('/small'))
        await until(() => seen.text().includes('small-done') || socket.destroyed)
        expect(seen.text()).toContain('small-done')
      })
    },
  )

  it.concurrent.each(['/small', '/big'])(
    'does not count the time a pipelined response waits behind a slow one (%s)',
    async (path) => {
      await withServer('tcp', STALL, routes, async (socket) => {
        let received = 0
        socket.on('data', (chunk: Buffer) => (received += chunk.length))
        // The second response is ready at once and waits three timeouts for its turn.
        socket.write(GET('/slow') + GET(path, 'Connection: close\r\n'))
        await new Promise((r) => socket.once('close', r))
        expect(received).toBeGreaterThan(path === '/big' ? 2 * MIB : 'slow-done'.length + 'small-done'.length)
      })
    },
  )
})
