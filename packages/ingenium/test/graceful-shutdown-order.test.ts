import { afterEach, describe, expect, it, vi } from 'vitest'
import { gracefulShutdown, ingenium } from '../src/index.ts'
import type { ListeningServer } from '../src/transport/types.ts'
import { delay, rawConnect, until } from './transport-helpers.ts'

afterEach(() => vi.restoreAllMocks())

/** Send the signal and resolve with the exit code. */
async function shutdown(server: ListeningServer, onShutdown: () => void | Promise<void>): Promise<unknown> {
  const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never)
  const off = gracefulShutdown(server, { signals: ['SIGUSR2'], onShutdown, logger: () => {} })
  process.emit('SIGUSR2')
  await vi.waitFor(() => expect(exit).toHaveBeenCalled())
  off()
  return exit.mock.calls[0]?.[0]
}

describe('gracefulShutdown order', () => {
  it('runs onShutdown only after in-flight requests have finished', async () => {
    let dbOpen = true
    let started = false
    const app = ingenium()
    app.get('/', async () => {
      started = true
      await delay(100)
      return { dbOpen }
    })
    const server = await app.listen(0)
    const response = fetch(`http://127.0.0.1:${server.port}/`).then((r) => r.json())
    await until(() => started)
    const code = await shutdown(server, () => {
      dbOpen = false
    })
    expect(await response).toEqual({ dbOpen: true })
    expect(dbOpen).toBe(false)
    expect(code).toBe(0)
  })

  it('does not wait for keep-alive connections, or for clients that keep using them', async () => {
    const app = ingenium()
    let started = false
    app.get('/', async () => {
      started = true
      await delay(50)
      return 'ok'
    })
    const server = await app.listen(0)
    const request = 'GET / HTTP/1.1\r\nHost: x\r\n\r\n'
    const client = await rawConnect(server.port, request)
    // Behaves like a busy proxy: sends the next request as soon as it gets an answer.
    client.socket.on('data', () => client.socket.write(request))
    await until(() => started)
    const start = Date.now()
    await server.close({ gracefulTimeoutMs: 5_000 })
    expect(Date.now() - start).toBeLessThan(1_000)
    // The server is done before the client has necessarily read the answer.
    await client.closed
    expect(client.received).toContain('ok')
  })

  it('still runs onShutdown when closing the server fails, and exits with 1', async () => {
    const onShutdown = vi.fn()
    const server: ListeningServer = {
      port: 0,
      host: '',
      close: () => Promise.reject(new Error('close failed')),
    }
    expect(await shutdown(server, onShutdown)).toBe(1)
    expect(onShutdown).toHaveBeenCalledTimes(1)
  })
})
