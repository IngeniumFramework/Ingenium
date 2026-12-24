/**
 * When the app owns `fetch`, the JWKS request cannot be pinned to the address
 * that passed the private-network check. That trade is deliberate (an egress
 * proxy must not be bypassed), so it has to be visible.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { generateKeyPairSync } from 'node:crypto'
import { lookup } from 'node:dns/promises'
import { createServer, request as httpRequest, type IncomingMessage, type RequestOptions, type Server } from 'node:http'
import { request as httpsRequest } from 'node:https'
import type { AddressInfo } from 'node:net'

vi.mock('node:dns/promises', () => ({ lookup: vi.fn() }))
vi.mock('node:https', () => ({ request: vi.fn() }))
const dns = vi.mocked(lookup) as unknown as ReturnType<typeof vi.fn>

const jwk = generateKeyPairSync('rsa', { modulusLength: 2048 }).publicKey.export({ format: 'jwk' })
const body = JSON.stringify({ keys: [{ ...jwk, kid: 'k1', use: 'sig', alg: 'RS256' }] })
const PUBLIC = [{ address: '93.184.216.34', family: 4 }]
const TYPE = 'IngeniumJwksUnpinnedWarning'

let emitted: [message: string, type: string][]
let server: Server | undefined
const nativeFetch = globalThis.fetch

/** The warning fires once per process, so every test starts from a fresh module. */
async function load(): Promise<typeof import('../src/index.ts')> {
  vi.resetModules()
  return import('../src/index.ts')
}

/** What an APM agent, a polyfill or a test mock does. */
function wrapFetch(): ReturnType<typeof vi.fn> {
  const wrapped = vi.fn(async () => new Response(body))
  globalThis.fetch = wrapped as unknown as typeof fetch
  return wrapped
}

beforeEach(() => {
  emitted = []
  dns.mockReset()
  dns.mockResolvedValue(PUBLIC)
  vi.spyOn(process, 'emitWarning').mockImplementation(((message: string, type: string) => {
    emitted.push([message, type])
  }) as typeof process.emitWarning)
})
afterEach(() => {
  globalThis.fetch = nativeFetch
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
  server?.closeAllConnections()
  server?.close()
  server = undefined
})

const ofOurType = (): string[] => emitted.filter(([, type]) => type === TYPE).map(([m]) => m)

describe('a JWKS fetch through a replaced fetch', () => {
  it('says once that the connection is not pinned', async () => {
    const { fetchJwks } = await load()
    const wrapped = wrapFetch()
    await fetchJwks('https://idp.example/jwks.json', 1000)
    expect(wrapped).toHaveBeenCalledTimes(1)
    expect(ofOurType()).toHaveLength(1)
    expect(ofOurType()[0]).toMatch(/not pinned/)
    expect(ofOurType()[0]).toMatch(/DNS rebinding/)

    await fetchJwks('https://other-idp.example/jwks.json', 1000)
    expect(wrapped).toHaveBeenCalledTimes(2)
    expect(ofOurType()).toHaveLength(1)
  })

  it('still works where warnings cannot be emitted', async () => {
    const { fetchJwks } = await load()
    wrapFetch()
    vi.mocked(process.emitWarning).mockImplementation(() => {
      throw new Error('no warnings in this runtime')
    })
    await expect(fetchJwks('https://idp.example/jwks.json', 1000)).resolves.toHaveProperty('size', 1)
  })

  it('still refuses an internal address before it gets that far', async () => {
    const { fetchJwks } = await load()
    const wrapped = wrapFetch()
    dns.mockResolvedValue([{ address: '10.0.0.7', family: 4 }])
    await expect(fetchJwks('https://idp.example/jwks.json', 1000)).rejects.toThrow('jwks_fetch_failed')
    expect(wrapped).not.toHaveBeenCalled()
    expect(ofOurType()).toEqual([])
  })

  it('says nothing for http on localhost, where there is no address check to lose', async () => {
    const { fetchJwks } = await load()
    wrapFetch()
    await fetchJwks('http://localhost:8080/jwks.json', 1000)
    expect(ofOurType()).toEqual([])
  })
})

describe('a JWKS fetch on the built-in transport', () => {
  it('is pinned and says nothing', async () => {
    const { fetchJwks } = await load()
    server = createServer((_req, res) => res.end(body))
    await new Promise<void>((r) => server!.listen(0, '127.0.0.1', r))
    const port = (server.address() as AddressInfo).port
    // Stand in for the TLS connection with a local plain one.
    vi.mocked(httpsRequest).mockImplementationOnce(((opts: RequestOptions, cb: (r: IncomingMessage) => void) =>
      httpRequest({ ...opts, hostname: '127.0.0.1', port, lookup: undefined }, cb)) as typeof httpsRequest)
    await expect(fetchJwks('https://idp.example/jwks.json', 1000)).resolves.toHaveProperty('size', 1)
    expect(ofOurType()).toEqual([])
  })
})
