/**
 * A WebSocket handler registers listeners on its socket, and those run long
 * after the handler has returned. Whatever they throw used to be nobody's: one
 * frame that a `message` listener could not parse ended the process. vitest
 * fails the run on an uncaught exception or unhandled rejection, so "the
 * process survives" is asserted by these tests completing.
 */
import { afterEach, describe, expect, it } from 'vitest'
import { WebSocket } from 'ws'
import { enableWebSockets, ingenium, type WebSocketApp } from '../src/index.ts'
import type { ListeningServer } from '../src/transport/types.ts'
import type { WebSocket as ServerSocket } from '../src/ws/types.ts'
import { until } from './transport-helpers.ts'

const servers: ListeningServer[] = []
const clients: WebSocket[] = []
const warnings: string[] = []
const onWarning = (warning: Error): void => void warnings.push(warning.message)
process.on('warning', onWarning)

afterEach(async () => {
  for (const client of clients.splice(0)) client.terminate()
  await Promise.all(servers.splice(0).map((s) => s.close({ gracefulTimeoutMs: 20 })))
  warnings.length = 0
})

interface Client {
  ws: WebSocket
  messages: string[]
  /** Close code, once the connection is gone. */
  closed: () => number | undefined
}

async function serve(register: (app: WebSocketApp) => void, path = '/w'): Promise<Client> {
  const app = ingenium()
  enableWebSockets(app)
  register(app)
  const server = await app.listen(0)
  servers.push(server)
  const ws = new WebSocket(`ws://127.0.0.1:${server.port}${path}`)
  clients.push(ws)
  const messages: string[] = []
  let code: number | undefined
  ws.on('error', () => {})
  ws.on('message', (data) => messages.push(String(data)))
  ws.on('close', (c) => (code = c))
  await new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve())
    ws.once('error', reject)
  })
  return { ws, messages, closed: () => code }
}

const reported = (): string[] => warnings.filter((w) => w.startsWith('ingenium.ws: handler for /w'))

describe('security: errors in WebSocket event listeners', () => {
  it('closes with 1011 when a message listener throws', async () => {
    const client = await serve((app) =>
      app.ws(
        '/w',
        (sock) => {
          sock.on('message', (data) => sock.send(JSON.stringify({ echo: JSON.parse(String(data)) })))
        },
        { origin: false },
      ),
    )
    client.ws.send('{"ok":1}')
    await until(() => client.messages.length === 1)
    expect(client.messages[0]).toBe('{"echo":{"ok":1}}')

    client.ws.send('not json')
    await until(() => client.closed() !== undefined)
    expect(client.closed()).toBe(1011)
    await until(() => reported().length > 0)
    expect(reported()[0]).toMatch(/listener threw: .*JSON/)
  })

  it('closes with 1011 when an async listener rejects', async () => {
    const client = await serve((app) =>
      app.ws(
        '/w',
        async (sock) => {
          sock.on('message', async () => {
            await Promise.resolve()
            throw new Error('lookup failed')
          })
        },
        { origin: false },
      ),
    )
    client.ws.send('x')
    await until(() => client.closed() !== undefined)
    expect(client.closed()).toBe(1011)
    await until(() => reported().length > 0)
    expect(reported()[0]).toContain('listener rejected: lookup failed')
  })

  it.each(['once', 'addListener', 'prependListener', 'prependOnceListener', 'addEventListener', 'onmessage'] as const)(
    'covers listeners added through %s',
    async (how) => {
      const boom = (): never => {
        throw new Error('boom')
      }
      const client = await serve((app) =>
        app.ws(
          '/w',
          (sock) => {
            if (how === 'onmessage') sock.onmessage = boom
            else (sock as unknown as Record<string, (event: string, listener: () => void) => void>)[how]!('message', boom)
          },
          { origin: false },
        ),
      )
      client.ws.send('x')
      await until(() => client.closed() !== undefined)
      expect(client.closed()).toBe(1011)
    },
  )

  it('contains a throwing close listener, and reports a flood of bad frames once', async () => {
    let closeListenerRan = false
    const client = await serve((app) =>
      app.ws(
        '/w',
        (sock) => {
          sock.on('message', () => {
            throw new Error('bad frame')
          })
          sock.on('close', () => {
            closeListenerRan = true
            throw new Error('cleanup failed')
          })
        },
        { origin: false },
      ),
    )
    for (let i = 0; i < 50; i++) client.ws.send('x')
    await until(() => client.closed() !== undefined && closeListenerRan)
    expect(client.closed()).toBe(1011)
    // One line per connection: the volume of the log is not the client's to choose.
    expect(reported()).toHaveLength(1)
  })

  it('keeps on/once/off/listeners/listenerCount behaving like an EventEmitter', async () => {
    const seen: string[] = []
    let server!: ServerSocket
    const kept = (data: unknown): void => void seen.push(`kept:${String(data)}`)
    const removed = (): void => void seen.push('removed')
    const removedOnce = (): void => void seen.push('removedOnce')
    const first = (data: unknown): void => void seen.push(`once:${String(data)}`)
    let self: unknown
    const client = await serve((app) =>
      app.ws(
        '/w',
        (sock) => {
          server = sock
          sock.on('message', kept)
          sock.on('message', removed)
          sock.once('message', removedOnce)
          sock.once('message', first)
          sock.once('message', function (this: unknown) {
            self = this
          })
          sock.off('message', removed)
          sock.removeListener('message', removedOnce)
        },
        { origin: false },
      ),
    )
    expect(server.listeners('message')).toEqual([kept, first, expect.any(Function)])
    expect(server.listenerCount('message')).toBe(3)

    client.ws.send('a')
    client.ws.send('b')
    await until(() => seen.length >= 3)
    expect(seen).toEqual(['kept:a', 'once:a', 'kept:b'])
    expect(self).toBe(server)
    expect(server.listeners('message')).toEqual([kept])

    // The EventTarget flavour of the API is built on the same listeners.
    const viaTarget = (): void => {}
    server.addEventListener('message', viaTarget)
    expect(server.listenerCount('message')).toBe(2)
    server.removeEventListener('message', viaTarget)
    expect(server.listenerCount('message')).toBe(1)
    server.onmessage = viaTarget
    expect(server.onmessage).toBe(viaTarget)
    server.onmessage = null
    expect(server.listenerCount('message')).toBe(1)

    // Same errors as an unwrapped emitter for a listener that is not a function.
    expect(() => server.on('message', 'nope' as unknown as () => void)).toThrow(TypeError)
    expect(client.closed()).toBeUndefined()
  })

  it('does not change sockets of other WebSocket servers in the process', async () => {
    let patched: ServerSocket | undefined
    const client = await serve((app) => app.ws('/w', (sock) => void (patched = sock), { origin: false }))
    await until(() => patched !== undefined)
    expect(Object.hasOwn(client.ws, 'on')).toBe(false)
    expect(Object.hasOwn(WebSocket.prototype, 'on')).toBe(false)
    expect(client.ws.on).toBe(WebSocket.prototype.on)
  })
})
