/**
 * Clients that send a request target exactly as given.
 *
 * `fetch` and `http.request` normalize or refuse most of what a fuzz case
 * wants to send, and an attacker is not bound by either. HTTP/1 therefore goes
 * out as bytes on a socket. For HTTP/2 the node client is raw enough: it passes
 * any `:path`, `:method` and `:scheme` on to the server.
 *
 * Both keep one connection per app and end it with a reset. A long run opens
 * tens of thousands of connections, and each one closed the polite way leaves
 * its port unusable for up to a minute (TIME_WAIT). On macOS, with 16k
 * ephemeral ports, such a run died of EADDRNOTAVAIL after half a minute.
 */
import http2 from 'node:http2'
import net from 'node:net'
import type { FuzzRequest, Outcome } from './guard-oracle.ts'

/** A stuck request must fail the test, not hang the run. */
const REQUEST_TIMEOUT_MS = 10_000

export interface WireClient {
  send(request: FuzzRequest): Promise<Outcome>
  close(): Promise<void>
}

/** Bytes that would end the request line or cannot be sent as one byte each. */
function unsendable(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i)
    if (code > 0xff || code === 0x0a || code === 0x0d) return true
  }
  return false
}

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * Open a TCP connection to the test server. Waits and retries when the system
 * has no free port: other test files open sockets too, and a pause is all it
 * takes for ports to come back.
 */
export async function connectTo(port: number): Promise<net.Socket> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await new Promise<net.Socket>((resolve, reject) => {
        // Half-open, so that node does not answer the server's FIN with one of
        // its own before `reset()` gets to send the RST.
        const socket = net.connect({ port, host: '127.0.0.1', allowHalfOpen: true })
        socket.once('connect', () => {
          socket.off('error', reject)
          resolve(socket)
        })
        socket.once('error', reject)
      })
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EADDRNOTAVAIL' || attempt >= 60) throw err
      await delay(250)
    }
  }
}

/** Close with RST, which frees the port at once. See the note at the top. */
export function reset(socket: net.Socket): Promise<void> {
  if (socket.destroyed) return Promise.resolve()
  return new Promise((resolve) => {
    socket.once('close', () => resolve())
    socket.resetAndDestroy()
  })
}

function withTimeout<T>(what: string, run: (resolve: (value: T) => void) => void): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`no answer within ${REQUEST_TIMEOUT_MS}ms: ${what}`)), REQUEST_TIMEOUT_MS)
    run((value) => {
      clearTimeout(timer)
      resolve(value)
    })
  })
}

/** HTTP/1.1 over one keep-alive socket, reconnecting when the server closes it. */
export class RawHttp1Client implements WireClient {
  private socket: net.Socket | null = null
  private received: Buffer = Buffer.alloc(0)
  private ended = false
  private wake: (() => void) | null = null

  constructor(private readonly port: number) {}

  private async connect(): Promise<void> {
    const socket = await connectTo(this.port)
    this.socket = socket
    this.received = Buffer.alloc(0)
    this.ended = false
    socket.setNoDelay(true)
    socket.on('data', (chunk: Buffer) => {
      this.received = Buffer.concat([this.received, chunk])
      this.wake?.()
    })
    const end = (): void => {
      if (this.socket !== socket) return
      this.ended = true
      this.socket = null
      void reset(socket)
      this.wake?.()
    }
    socket.on('end', end)
    socket.on('close', end)
    socket.on('error', end)
  }

  /** Wait until `ready` sees enough bytes, or the connection is gone. */
  private async until(ready: () => boolean): Promise<boolean> {
    while (!ready()) {
      if (this.ended) return false
      await new Promise<void>((resolve) => (this.wake = resolve))
      this.wake = null
    }
    return true
  }

  async send(request: FuzzRequest): Promise<Outcome> {
    if (unsendable(request.target) || unsendable(request.method)) return { rejected: 'not sendable as a request line' }
    if (this.socket === null) await this.connect()
    const socket = this.socket as net.Socket
    socket.write(Buffer.from(`${request.method} ${request.target} HTTP/1.1\r\nHost: fuzz\r\n\r\n`, 'latin1'))

    return withTimeout(`${request.method} ${JSON.stringify(request.target)} over HTTP/1`, (resolve) => {
      void (async () => {
        let headEnd = -1
        if (!(await this.until(() => (headEnd = this.received.indexOf('\r\n\r\n')) !== -1))) {
          return resolve({ rejected: 'connection closed without a response' })
        }
        const head = this.received.subarray(0, headEnd).toString('latin1')
        const status = Number(/^HTTP\/1\.1 (\d{3})/.exec(head)?.[1])
        const length = Number(/^content-length:\s*(\d+)/im.exec(head)?.[1] ?? 0)
        const bodyless = request.method === 'HEAD' || status === 204 || status === 304
        const total = headEnd + 4 + (bodyless ? 0 : length)
        const complete = await this.until(() => this.received.length >= total)
        this.received = this.received.subarray(Math.min(total, this.received.length))
        // After `Connection: close` the next request needs a new socket.
        if (/^connection:\s*close/im.test(head) || !complete) {
          if (this.socket === socket) this.socket = null
          await reset(socket)
        }
        resolve(Number.isInteger(status) ? { status } : { rejected: 'unreadable response' })
      })()
    })
  }

  async close(): Promise<void> {
    const socket = this.socket
    this.socket = null
    if (socket !== null) await reset(socket)
  }
}

/** HTTP/2 over cleartext on one session, reopened when a request kills it. */
export class Http2Client implements WireClient {
  private session: http2.ClientHttp2Session | null = null
  private socket: net.Socket | null = null

  constructor(private readonly port: number) {}

  private async open(): Promise<http2.ClientHttp2Session> {
    // Our own socket, so that it can be reset at the end.
    const socket = await connectTo(this.port)
    const session = http2.connect(`http://127.0.0.1:${this.port}`, { createConnection: () => socket })
    // A session error also fails the stream in flight, which reports it.
    session.on('error', () => {})
    session.on('close', () => {
      if (this.session === session) this.session = null
    })
    socket.on('end', () => void reset(socket))
    this.session = session
    this.socket = socket
    return session
  }

  async send(request: FuzzRequest): Promise<Outcome> {
    // node encodes header values as latin1 and cuts higher code points down to
    // a byte, so the server would see another path than the case describes.
    if (unsendable(request.target) || unsendable(request.method)) return { rejected: 'not sendable as a header value' }
    let session = this.session
    if (session === null || session.closed || session.destroyed) {
      await this.close()
      session = await this.open()
    }
    const live = session
    const headers: Record<string, string> = { ':method': request.method, ':path': request.target }
    if (request.scheme !== undefined) headers[':scheme'] = request.scheme

    return withTimeout(`${request.method} ${JSON.stringify(request.target)} over HTTP/2`, (resolve) => {
      let stream: http2.ClientHttp2Stream
      try {
        stream = live.request(headers)
      } catch (err) {
        return resolve({ rejected: `client refused: ${(err as NodeJS.ErrnoException).code ?? String(err)}` })
      }
      let status: number | undefined
      stream.on('response', (h) => {
        status = Number(h[':status'])
      })
      stream.on('error', (err: NodeJS.ErrnoException) => resolve({ rejected: `stream error: ${err.code ?? err.message}` }))
      stream.on('close', () => resolve(status === undefined ? { rejected: 'stream closed without a response' } : { status }))
      stream.resume()
      stream.end()
    })
  }

  async close(): Promise<void> {
    const { session, socket } = this
    this.session = null
    this.socket = null
    if (socket !== null) await reset(socket)
    if (session !== null && !session.destroyed) session.destroy()
  }
}
