/**
 * When and how often the optional `ws` package is loaded. It used to be loaded
 * by the first upgrade request: if that load failed for a passing reason (no
 * file descriptors left during a flood of connections), Node 20 and 22 kept the
 * failure, WebSockets stayed broken until a restart, and the log said that `ws`
 * was not installed.
 */
import { afterEach, describe, expect, it } from 'vitest'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import * as realWs from 'ws'
import { createWebSocketRegistrar } from '../src/ws/middleware.ts'
import { createWsLoader, type WsModule } from '../src/ws/load.ts'
import { delay, rawConnect, until, upgradeRequest } from './transport-helpers.ts'

const servers: Server[] = []
const warnings: string[] = []
process.on('warning', (warning: Error) => void warnings.push(warning.message))

afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections()
    await new Promise((r) => server.close(r))
  }
  warnings.length = 0
})

const failure = (code: string, message: string): Error => Object.assign(new Error(message), { code })
const wsWarnings = (): string[] => warnings.filter((w) => w.includes('`ws` package'))

async function listening(server: Server): Promise<number> {
  servers.push(server)
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  return (server.address() as AddressInfo).port
}

describe('loading the ws package', () => {
  it('starts when the registrar is attached to a server, before any client connects', async () => {
    let loads = 0
    const registrar = createWebSocketRegistrar({ loadWs: async () => (loads++, realWs) })
    registrar.add('/w', () => {}, { origin: false })
    expect(loads).toBe(0)
    const server = createServer()
    registrar.attach(server)
    // attach() runs before the server is bound.
    expect(loads).toBe(1)
    expect(server.listening).toBe(false)
  })

  it('does not start for a registrar without routes, until one is added', async () => {
    let loads = 0
    const registrar = createWebSocketRegistrar({ loadWs: async () => (loads++, realWs) })
    registrar.attach(createServer())
    await delay(10)
    expect(loads).toBe(0)
    registrar.add('/late', () => {}, { origin: false })
    expect(loads).toBe(1)
  })

  it('is tried again after a failure that may pass, which is not called "not installed"', async () => {
    let loads = 0
    const load = createWsLoader(async () => {
      if (++loads === 1) throw failure('EMFILE', 'EMFILE: too many open files')
      return realWs
    })
    const registrar = createWebSocketRegistrar({ loadWs: load })
    registrar.add('/w', (sock) => sock.send('hi'), { origin: false })
    const server = createServer()
    registrar.attach(server)
    const port = await listening(server)
    await until(() => wsWarnings().length === 1)
    expect(wsWarnings()[0]).toContain('could not be loaded: EMFILE: too many open files')
    expect(wsWarnings()[0]).not.toContain('not installed')

    const client = await rawConnect(port, upgradeRequest('/w'))
    await until(() => client.received.includes('\r\n\r\n'))
    expect(client.received).toMatch(/^HTTP\/1\.1 101 /)
    expect(loads).toBe(2)
    client.socket.destroy()
    await registrar.close()
  })

  it('treats the empty module that Node 22 returns after a failed load as a failure', async () => {
    let loads = 0
    const load = createWsLoader(async () => (++loads === 1 ? ({} as WsModule) : realWs))
    await expect(load()).rejects.toThrow(/incomplete/)
    await expect(load()).resolves.toBe(realWs)
    await until(() => wsWarnings().length > 0)
    expect(wsWarnings()).toHaveLength(1)
    expect(wsWarnings()[0]).not.toContain('not installed')
  })

  it('shares one attempt between concurrent callers and keeps the result', async () => {
    let loads = 0
    const load = createWsLoader(async () => (loads++, await delay(5), realWs))
    const all = await Promise.all([load(), load(), load()])
    expect(all).toEqual([realWs, realWs, realWs])
    await load()
    expect(loads).toBe(1)
  })

  it('reports a missing package as "not installed", once, and does not try again', async () => {
    let loads = 0
    const load = createWsLoader(() => {
      loads++
      // Thrown, not rejected: an importer may fail either way.
      throw failure('ERR_MODULE_NOT_FOUND', "Cannot find package 'ws'")
    })
    const registrar = createWebSocketRegistrar({ loadWs: load })
    registrar.add('/w', () => {}, { origin: false })
    const server = createServer()
    registrar.attach(server)
    const port = await listening(server)
    for (let i = 0; i < 3; i++) {
      const client = await rawConnect(port, upgradeRequest('/w'))
      await client.closed
      expect(client.received).toBe('')
    }
    expect(wsWarnings()).toHaveLength(1)
    expect(wsWarnings()[0]).toContain('not installed')
    expect(loads).toBe(1)
  })
})
