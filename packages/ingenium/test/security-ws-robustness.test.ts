/**
 * WebSocket server behavior against hostile or broken clients, over raw sockets.
 * An unhandled 'error' event fails the vitest run, so "does not crash" is
 * asserted by the tests completing.
 */
import { afterEach, describe, expect, it } from 'vitest'
import { createServer as createNetServer, type AddressInfo } from 'node:net'
import { WebSocket } from 'ws'
import {
  enableWebSockets,
  ingenium,
  NodeAdapter,
  type IngeniumAppOptions,
  type WebSocketApp,
} from '../src/index.ts'
import type { ListeningServer } from '../src/transport/types.ts'
import { delay, rawConnect, until, upgradeRequest } from './transport-helpers.ts'

const servers: ListeningServer[] = []
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => s.close({ gracefulTimeoutMs: 20 })))
})

function wsApp(options: IngeniumAppOptions = {}): WebSocketApp {
  const app = ingenium(options)
  enableWebSockets(app)
  return app
}
async function listen(app: WebSocketApp): Promise<number> {
  const server = await app.listen(0)
  servers.push(server)
  return server.port
}

describe('security: hostile WebSocket clients', () => {
  it.each([
    ['reserved opcode', [0xff, 0xff, 0xff, 0xff]],
    ['unmasked frame', [0x81, 0x01, 0x61]],
    ['message over maxPayload', [0x82, 0xff, 0, 0, 0, 0, 0x7f, 0xff, 0xff, 0xff, 1, 2, 3, 4]],
  ])('a handler without an error listener survives a %s', async (_name, frame) => {
    const app = wsApp()
    let closed = false
    app.ws('/w', (sock) => void sock.on('close', () => (closed = true)), { origin: false })
    const client = await rawConnect(await listen(app), upgradeRequest('/w'))
    await until(() => client.received.includes('101'))
    client.socket.write(Buffer.from(frame))
    await until(() => closed)
    client.socket.destroy()
  })

  it('survives clients that reset during the handshake', async () => {
    const app = wsApp()
    app.ws('/w', () => {}, { origin: async () => (await delay(20), true) })
    const port = await listen(app)
    for (let i = 0; i < 20; i++) {
      const client = await rawConnect(port, upgradeRequest('/w'))
      await delay(2)
      client.socket.resetAndDestroy()
    }
    await delay(60)
  })
})

describe('security: origin verifiers fail closed', () => {
  const cases: [string, () => boolean | Promise<boolean>, boolean][] = [
    ['returns true', () => true, true],
    ['resolves true', async () => true, true],
    ['returns false', () => false, false],
    // A Promise is truthy: this used to accept every origin.
    ['resolves false', async () => false, false],
    ['returns a truthy non-boolean', () => 'yes' as unknown as boolean, false],
    ['throws', () => { throw new Error('db down') }, false],
    ['rejects', async () => { throw new Error('db down') }, false],
  ]
  it.each(cases)('%s', async (_name, origin, accepted) => {
    const app = wsApp()
    app.ws('/w', () => {}, { origin })
    const client = await rawConnect(await listen(app), upgradeRequest('/w'))
    await until(() => client.received.includes('\r\n\r\n'))
    expect(client.received).toMatch(accepted ? /^HTTP\/1\.1 101 / : /^HTTP\/1\.1 403 /)
    client.socket.destroy()
  })

  it('same-origin compares host names case-insensitively', async () => {
    const app = wsApp()
    app.ws('/w', () => {}, { origin: true })
    const request = upgradeRequest('/w', 'Origin: http://example.com\r\n').replace('localhost', 'Example.com')
    const client = await rawConnect(await listen(app), request)
    await until(() => client.received.includes('101'))
    client.socket.destroy()
  })

  it.each([Number.NaN, -5])('rejects maxPayload: %s, which would disable the limit', (maxPayload) => {
    expect(() => wsApp().ws('/w', () => {}, { origin: false, maxPayload })).toThrow(RangeError)
  })
})

describe('WebSocket integration', () => {
  it('gives handlers the same context an HTTP handler gets', async () => {
    const app = wsApp({ cookieSecrets: 'a-secret-that-is-long-enough-for-hmac' })
    app.queue<string>('mail', async () => {})
    app.get('/login', (ctx) => {
      ctx.cookies.set('sid', 'user-1', { signed: true })
      return 'ok'
    })
    let seen: unknown
    app.ws(
      '/w',
      (_sock, ctx) => {
        seen = {
          sid: ctx.cookies.get('sid', { signed: true }),
          protocol: ctx.protocol,
          query: ctx.query.get('a'),
          queue: typeof ctx.queue('mail').add,
        }
      },
      { origin: false },
    )
    const port = await listen(app)
    const login = await fetch(`http://127.0.0.1:${port}/login`)
    const cookie = (login.headers.get('set-cookie') ?? '').split(';')[0]
    const client = await rawConnect(port, upgradeRequest('/w?a=1', `Cookie: ${cookie}\r\n`))
    await until(() => seen !== undefined)
    expect(seen).toEqual({ sid: 'user-1', protocol: 'http', query: '1', queue: 'function' })
    client.socket.destroy()
  })

  it('leaves paths it does not know to other integrations', async () => {
    const app = wsApp()
    app.ws('/w', () => {}, { origin: false })
    app.upgradeWith((server) => {
      server.on('upgrade', (req, socket) => {
        if (req.url === '/socket.io') setTimeout(() => socket.end('HTTP/1.1 101 Other\r\n\r\n'), 10)
      })
    })
    const client = await rawConnect(await listen(app), upgradeRequest('/socket.io'))
    await client.closed
    expect(client.received).toContain('101 Other')
  })

  it('answers 404 for an unknown path when nothing else handles upgrades', async () => {
    const client = await rawConnect(await listen(wsApp()), upgradeRequest('/nope'))
    await client.closed
    expect(client.received).toMatch(/^HTTP\/1\.1 404 /)
  })

  // Needs `shouldUpgradeCallback` (Node 24.9+).
  const [major = 0, minor = 0] = process.versions.node.split('.').map(Number)
  it.skipIf(major < 24 || (major === 24 && minor < 9))(
    'still routes ordinary requests that offer Upgrade: h2c (curl, Java)',
    async () => {
      const app = wsApp()
      app.get('/', () => 'plain')
      const client = await rawConnect(
        await listen(app),
        'GET / HTTP/1.1\r\nHost: x\r\nConnection: Upgrade, HTTP2-Settings\r\nUpgrade: h2c\r\nHTTP2-Settings: AAMAAABk\r\n\r\n',
      )
      await until(() => client.received.endsWith('plain'))
      client.socket.destroy()
    },
  )

  it('can listen again after a failed bind', async () => {
    const blocker = createNetServer().listen(0, '127.0.0.1')
    await new Promise<void>((r) => blocker.once('listening', () => r()))
    const app = wsApp()
    app.ws('/w', (sock) => sock.send('hi'), { origin: false })
    await expect(app.listen((blocker.address() as AddressInfo).port)).rejects.toMatchObject({ code: 'EADDRINUSE' })
    const client = await rawConnect(await listen(app), upgradeRequest('/w'))
    await until(() => client.received.includes('hi'))
    client.socket.destroy()
    blocker.close()
  })

  it('works with a NodeAdapter subclass, whatever the class is called', async () => {
    class a extends NodeAdapter {}
    const app = wsApp({ transport: new a() })
    app.ws('/w', (sock) => sock.send('hi'), { origin: false })
    const client = await rawConnect(await listen(app), upgradeRequest('/w'))
    await until(() => client.received.includes('hi'))
    client.socket.destroy()
  })

  it('tells clients the server is going away, and does not wait for silent ones', async () => {
    const app = wsApp()
    app.ws('/w', () => {}, { origin: false })
    const server = await app.listen(0)
    const polite = new WebSocket(`ws://127.0.0.1:${server.port}/w`)
    const code = new Promise<number>((r) => polite.once('close', (c) => r(c)))
    await new Promise<void>((r) => polite.once('open', () => r()))
    const silent = await rawConnect(server.port, upgradeRequest('/w'))
    await until(() => silent.received.includes('101'))
    const start = Date.now()
    await server.close({ gracefulTimeoutMs: 150 })
    expect(await code).toBe(1001)
    expect(Date.now() - start).toBeLessThan(1_000)
    await silent.closed
  })

  it('does not crash when accepting connections fails repeatedly', async () => {
    const app = wsApp()
    let emit = (_err: Error): void => {}
    app.upgradeWith((server) => {
      emit = (err) => void server.emit('error', err)
    })
    app.get('/', () => 'ok')
    const port = await listen(app)
    // What node:net does when accept() returns EMFILE.
    for (let i = 0; i < 3; i++) emit(Object.assign(new Error('accept EMFILE'), { code: 'EMFILE' }))
    expect((await fetch(`http://127.0.0.1:${port}/`)).status).toBe(200)
  })
})
