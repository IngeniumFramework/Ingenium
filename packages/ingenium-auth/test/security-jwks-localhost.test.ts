/**
 * Plain http to localhost is for tests and sidecars. In production it needs an
 * explicit opt-in, because a tenant-supplied `jwksUrl` could reach services
 * bound to loopback.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { generateKeyPairSync, sign } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { ingenium } from 'ingenium'
import { clearJwksCache, fetchJwks, jwtMiddleware, type JwtOptions } from '../src/index.ts'

const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
const jwks = JSON.stringify({ keys: [{ ...publicKey.export({ format: 'jwk' }), kid: 'k1', use: 'sig', alg: 'RS256' }] })

const b64 = (v: unknown): string => Buffer.from(JSON.stringify(v)).toString('base64url')
const signed = `${b64({ alg: 'RS256', kid: 'k1' })}.${b64({ sub: 'u', exp: 4_000_000_000 })}`
const token = `${signed}.${sign('sha256', Buffer.from(signed), privateKey).toString('base64url')}`

let server: Server
let port: number
let hits: string[]

beforeEach(async () => {
  clearJwksCache()
  hits = []
  server = createServer((req, res) => {
    hits.push(req.url ?? '')
    res.end(jwks)
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  port = (server.address() as AddressInfo).port
})
afterEach(async () => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
  server.closeAllConnections()
  await new Promise((resolve) => server.close(resolve))
})

const url = (host = '127.0.0.1'): string => `http://${host}:${port}/jwks.json`

async function status(options: Partial<JwtOptions>): Promise<number> {
  const app = ingenium()
  app.use(jwtMiddleware({ secret: [], algorithms: ['RS256'], jwksUrl: url(), logger() {}, ...options }))
  app.get('/', () => 'ok')
  return (await app.inject({ method: 'GET', url: '/', headers: { authorization: `Bearer ${token}` } })).status
}

describe('http JWKS on localhost', () => {
  it('works without an option outside production', async () => {
    expect(await status({})).toBe(200)
  })

  it.each(['localhost', '127.0.0.1', '127.1', '2130706433', '[::1]', 'LOCALHOST'])(
    'never connects to %s in production',
    async (host) => {
      vi.stubEnv('NODE_ENV', 'production')
      vi.spyOn(process, 'emitWarning').mockImplementation(() => {})
      expect(await status({ jwksUrl: url(host) })).toBe(401)
      await expect(fetchJwks(url(host), 1000)).rejects.toThrow('jwks_fetch_failed')
      expect(hits).toEqual([])
    },
  )

  it('is refused in production when the app replaced fetch, too', async () => {
    vi.stubEnv('NODE_ENV', 'production')
    const spy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(jwks))
    await expect(fetchJwks(url(), 1000)).rejects.toThrow('jwks_fetch_failed')
    expect(spy).not.toHaveBeenCalled()
  })

  it('works in production with the opt-in', async () => {
    vi.stubEnv('NODE_ENV', 'production')
    const warning = vi.spyOn(process, 'emitWarning').mockImplementation(() => {})
    expect(await status({ allowInsecureLocalJwks: true })).toBe(200)
    expect(warning).not.toHaveBeenCalled()
    await expect(fetchJwks(url(), 1000, { allowInsecureLocalJwks: true })).resolves.toHaveProperty('size', 1)
  })

  it('takes only a real `true`, not a string from the environment', async () => {
    vi.stubEnv('NODE_ENV', 'production')
    vi.spyOn(process, 'emitWarning').mockImplementation(() => {})
    expect(await status({ allowInsecureLocalJwks: 'false' as never })).toBe(401)
    expect(hits).toEqual([])
  })

  it('tells the operator why tokens are rejected', async () => {
    vi.stubEnv('NODE_ENV', 'production')
    const warning = vi.spyOn(process, 'emitWarning').mockImplementation(() => {})
    await status({})
    expect(warning).toHaveBeenCalledWith(expect.stringContaining('allowInsecureLocalJwks'), 'IngeniumJwksLocalWarning')
  })

  it('does not share cached keys with a caller that did not opt in', async () => {
    vi.stubEnv('NODE_ENV', 'production')
    vi.spyOn(process, 'emitWarning').mockImplementation(() => {})
    expect(await status({ allowInsecureLocalJwks: true })).toBe(200)
    expect(await status({})).toBe(401)
    // Nor through a URL that looks like the internal cache key.
    expect(await status({ jwksUrl: `1 ${url()}` })).toBe(401)
    expect(hits).toHaveLength(1)
  })

  it('does not extend to other loopback or private addresses, or to other schemes', async () => {
    for (const target of ['http://127.0.0.2/', 'http://10.0.0.1/', 'http://idp.example/', 'https://localhost/']) {
      await expect(fetchJwks(target, 1000, { allowInsecureLocalJwks: true })).rejects.toThrow('jwks_fetch_failed')
    }
  })
})
