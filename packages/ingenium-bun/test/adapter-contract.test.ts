/**
 * Runs the adapter against a stand-in for `Bun.serve`, so its request and
 * response mapping is covered by CI on Node too. `bun-adapter.test.ts` is
 * skipped there. Behavior of the Bun runtime itself is NOT covered here.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { PassThrough, Readable } from 'node:stream'
import { ingenium, type IngeniumApp, type IngeniumAppOptions } from 'ingenium'
import { BunAdapter, type BunAdapterOptions } from '../src/index.ts'

interface ServeOptions {
  idleTimeout: number
  maxRequestBodySize: number
  fetch(req: Request, server: unknown): Promise<Response>
  error(err: unknown): Response
}

let served: ServeOptions
let peer: { address: string } | null
let stopCalls: boolean[]
let drained: Promise<void>
const timeout = vi.fn()

const fakeServer = {
  port: 1234,
  hostname: '127.0.0.1',
  requestIP: () => peer,
  timeout,
  stop(force = false): Promise<void> {
    stopCalls.push(force)
    return drained
  },
}

beforeEach(() => {
  peer = { address: '203.0.113.7' }
  stopCalls = []
  drained = Promise.resolve()
  timeout.mockClear()
  vi.stubGlobal('Bun', {
    serve(opts: ServeOptions) {
      served = opts
      return fakeServer
    },
  })
})
afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

async function boot(
  setup: (app: IngeniumApp) => void,
  options: IngeniumAppOptions = {},
  adapter?: BunAdapterOptions,
) {
  const app = ingenium({ ...options, transport: new BunAdapter(adapter) })
  setup(app)
  const server = await app.listen(0)
  const send = (path: string, init?: RequestInit): Promise<Response> =>
    served.fetch(new Request(`http://host.test${path}`, init), fakeServer)
  return { server, send }
}

const chunkedBody = (text: string): RequestInit =>
  ({ method: 'POST', body: new Blob([text]).stream(), duplex: 'half' }) as RequestInit

describe('request mapping', () => {
  it('reports the real peer address, and never loopback when it is unknown', async () => {
    const { send } = await boot((app) => app.get('/', (ctx) => ctx.remoteAddress))
    expect(await (await send('/')).text()).toBe('203.0.113.7')
    peer = null
    expect(await (await send('/')).text()).toBe('0.0.0.0')
  })

  it('refuses a declared length over maxRequestBytes without running the handler', async () => {
    const handler = vi.fn(() => 'ok')
    const { send } = await boot((app) => app.post('/', handler), { maxRequestBytes: 10 })
    const res = await send('/', { method: 'POST', headers: { 'content-length': '11' }, body: 'x'.repeat(11) })
    expect(res.status).toBe(413)
    expect(handler).not.toHaveBeenCalled()
  })

  it('caps bodies of unknown length', async () => {
    const { send } = await boot((app) => app.post('/', (ctx) => ctx.body.text(1e9)), { maxRequestBytes: 10 })
    expect((await send('/', chunkedBody('x'.repeat(11)))).status).toBe(413)
    expect(await (await send('/', chunkedBody('x'.repeat(10)))).text()).toBe('x'.repeat(10))
  })
})

describe('response mapping', () => {
  it.each([204, 205, 304])('sends no body with status %i', async (status) => {
    const { send } = await boot((app) => app.get('/', (ctx) => ctx.text('x', status)))
    const res = await send('/')
    expect(res.status).toBe(status)
    expect(res.body).toBeNull()
  })

  it('answers HEAD with the GET length, no body, and a disposed stream', async () => {
    const source = new PassThrough()
    const { send } = await boot((app) => {
      app.head('/text', () => 'hello')
      app.head('/stream', (ctx) => ctx.stream(source))
    })
    const res = await send('/text', { method: 'HEAD' })
    expect(res.headers.get('content-length')).toBe('5')
    expect(res.body).toBeNull()
    await send('/stream', { method: 'HEAD' })
    expect(source.destroyed).toBe(true)
  })

  it('drops stale framing headers', async () => {
    const { send } = await boot((app) =>
      app.get('/', (ctx) => {
        ctx.set('content-length', '500').set('transfer-encoding', 'chunked')
        ctx.text('hi')
      }),
    )
    const res = await send('/')
    expect(res.headers.has('content-length')).toBe(false)
    expect(res.headers.has('transfer-encoding')).toBe(false)
  })

  it('answers 500 when a stream fails before its first byte', async () => {
    vi.spyOn(process, 'emitWarning').mockImplementation(() => {})
    const { send } = await boot((app) =>
      app.get('/', (ctx) => {
        ctx.stream(
          new Readable({
            read() {
              this.destroy(new Error('ENOENT /etc/secret'))
            },
          }),
        )
      }),
    )
    const res = await send('/')
    expect(res.status).toBe(500)
    expect(await res.text()).not.toContain('secret')
  })

  it('exempts event streams from the idle timeout and does not wait for their first event', async () => {
    const { send } = await boot((app) =>
      app.get('/', (ctx) => ctx.stream(new PassThrough(), 'text/event-stream')),
    )
    const res = await send('/')
    expect(res.status).toBe(200)
    expect(timeout).toHaveBeenCalledWith(expect.anything(), 0)
    await res.body?.cancel()
  })

  it('does not reveal errors through the runtime error page', async () => {
    vi.spyOn(process, 'emitWarning').mockImplementation(() => {
      throw new Error('not available in workers')
    })
    await boot(() => {})
    const res = served.error(new Error('secret detail'))
    expect(res.status).toBe(500)
    expect(await res.text()).not.toContain('secret')
  })
})

describe('close()', () => {
  it('lets requests finish, then closes the connections that are left', async () => {
    const { server } = await boot(() => {})
    await server.close({ gracefulTimeoutMs: 1_000 })
    // The forced stop comes after the graceful one has resolved: Bun on Linux
    // resolves it while idle connections are still open.
    expect(stopCalls).toEqual([false, true])
  })

  it('forces connections closed after gracefulTimeoutMs', async () => {
    drained = new Promise(() => {})
    const { server } = await boot(() => {})
    await server.close({ gracefulTimeoutMs: 20 })
    expect(stopCalls).toEqual([false, true])
  })
})

describe('options', () => {
  it('sets an idle timeout that lets slow handlers answer', async () => {
    await boot(() => {})
    expect(served.idleTimeout).toBe(120)
    await boot(() => {}, {}, { idleTimeoutSeconds: 0 })
    expect(served.idleTimeout).toBe(0)
  })

  it('raises the body limit of Bun when maxRequestBytes is higher', async () => {
    await boot(() => {}, { maxRequestBytes: 10 })
    expect(served.maxRequestBodySize).toBe(128 * 1024 * 1024)
    await boot(() => {}, { maxRequestBytes: 1e9 })
    expect(served.maxRequestBodySize).toBe(1e9)
  })

  it.each([-1, 256, 1.5, Number.NaN])('rejects idleTimeoutSeconds: %s', (idleTimeoutSeconds) => {
    expect(() => new BunAdapter({ idleTimeoutSeconds })).toThrow(RangeError)
  })
})
