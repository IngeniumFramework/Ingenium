/**
 * Which keys of a JWKS are trusted, and how the cache behaves under rotation,
 * junk tokens and upstream failure.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { constants, createSign, generateKeyPairSync, type KeyObject } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { IngeniumContext } from 'ingenium'
import { clearJwksCache, fetchJwks, jwtMiddleware } from '../src/index.ts'

const a = generateKeyPairSync('rsa', { modulusLength: 2048 })
const b = generateKeyPairSync('rsa', { modulusLength: 2048 })
const weak = generateKeyPairSync('rsa', { modulusLength: 1024 })

const jwk = (key: KeyObject, kid: string, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  ...key.export({ format: 'jwk' }),
  kid,
  ...extra,
})

function sign(key: KeyObject, header: Record<string, unknown>): string {
  const enc = (v: unknown): string => Buffer.from(JSON.stringify(v)).toString('base64url')
  const input = `${enc(header)}.${enc({ exp: Math.floor(Date.now() / 1000) + 3600 })}`
  const s = createSign('sha256').update(input)
  const sig = String(header.alg).startsWith('PS')
    ? s.sign({ key, padding: constants.RSA_PKCS1_PSS_PADDING, saltLength: 32 })
    : s.sign(key)
  return `${input}.${sig.toString('base64url')}`
}

let keys: Array<Record<string, unknown>> = []
let hits = 0
let status = 200
let gate: Promise<void> | null = null
let server: Server
let url = ''

beforeEach(async () => {
  clearJwksCache()
  keys = []
  hits = 0
  status = 200
  gate = null
  server = createServer(async (_req, res) => {
    hits++
    await gate
    res.writeHead(status).end(JSON.stringify({ keys }))
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/jwks.json`
})
afterEach(() => {
  vi.useRealTimers()
  server.closeAllConnections()
  server.close()
})

const reasons: string[] = []
function guard(algorithms: Array<'RS256' | 'PS256'> = ['RS256']): (token: string) => Promise<string> {
  reasons.length = 0
  const mw = jwtMiddleware({ secret: [], jwksUrl: url, algorithms, logger: (e) => reasons.push(e.reason) })
  return async (token) => {
    const c = new IngeniumContext()
    c.headers = { authorization: `Bearer ${token}` }
    try {
      await mw(c, async () => {})
      return 'ok'
    } catch (err) {
      return (err as Error).message
    }
  }
}

describe('key selection', () => {
  it('ignores keys that are not published for verifying signatures', async () => {
    keys = [
      jwk(a.publicKey, 'enc', { use: 'enc' }),
      jwk(a.publicKey, 'ops', { key_ops: ['encrypt', 'wrapKey'] }),
      jwk(a.publicKey, 'badops', { key_ops: 'verify' }),
      jwk(weak.publicKey, 'weak', { use: 'sig' }),
      jwk(a.publicKey, 'sig', { use: 'sig', key_ops: ['verify'] }),
      jwk(a.publicKey, 'bare'),
    ]
    expect([...(await fetchJwks(url, 1000)).keys()]).toEqual(['sig', 'bare'])
    const check = guard()
    expect(await check(sign(a.privateKey, { alg: 'RS256', kid: 'enc' }))).toBe('Invalid token')
    expect(await check(sign(a.privateKey, { alg: 'RS256', kid: 'sig' }))).toBe('ok')
  })

  it('binds a key to the alg it was published with', async () => {
    keys = [jwk(a.publicKey, 'rs', { alg: 'RS256' })]
    const check = guard(['RS256', 'PS256'])
    expect(await check(sign(a.privateKey, { alg: 'RS256', kid: 'rs' }))).toBe('ok')
    expect(await check(sign(a.privateKey, { alg: 'PS256', kid: 'rs' }))).toBe('Invalid token')
    expect(await check(sign(a.privateKey, { alg: 'PS256' }))).toBe('Invalid token')
  })

  it('a caller cannot poison the shared cache through the returned Map', async () => {
    keys = [jwk(a.publicKey, 'k')]
    const mine = await fetchJwks(url, 60_000)
    mine.set('k', b.publicKey)
    mine.set('evil', b.publicKey)
    const check = guard()
    expect(await check(sign(b.privateKey, { alg: 'RS256', kid: 'k' }))).toBe('Invalid token')
    expect(await check(sign(a.privateKey, { alg: 'RS256', kid: 'k' }))).toBe('ok')
    expect(hits).toBe(1)
  })
})

describe('rotation and cache', () => {
  let offset = 0
  beforeEach(() => {
    offset = 0
  })
  /** Move the clock forward without touching real timers (sockets need them). */
  const later = (ms: number): void => {
    offset += ms
    vi.useRealTimers()
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + offset })
  }

  it('picks up a rotated key before the TTL expires', async () => {
    keys = [jwk(a.publicKey, 'old')]
    const check = guard()
    expect(await check(sign(a.privateKey, { alg: 'RS256', kid: 'old' }))).toBe('ok')
    keys = [jwk(a.publicKey, 'old'), jwk(b.publicKey, 'new')]
    later(31_000)
    expect(await check(sign(b.privateKey, { alg: 'RS256', kid: 'new' }))).toBe('ok')
    expect(hits).toBe(2)
  })

  it('junk kids cost at most one upstream request per cooldown', async () => {
    keys = [jwk(a.publicKey, 'k')]
    const check = guard()
    expect(await check(sign(a.privateKey, { alg: 'RS256', kid: 'k' }))).toBe('ok')
    later(31_000)
    await Promise.all(
      Array.from({ length: 50 }, (_, i) => check(sign(a.privateKey, { alg: 'RS256', kid: `junk${i}` }))),
    )
    for (let i = 0; i < 20; i++) await check(sign(a.privateKey, { alg: 'RS256', kid: `more${i}` }))
    expect(hits).toBe(2)
  })

  it('a slow refresh does not hold up requests whose key is cached', async () => {
    keys = [jwk(a.publicKey, 'k')]
    const check = guard()
    const good = sign(a.privateKey, { alg: 'RS256', kid: 'k' })
    await check(good)
    later(31_000)
    let release = (): void => {}
    gate = new Promise((r) => (release = r))
    const slow = check(sign(a.privateKey, { alg: 'RS256', kid: 'unknown' }))
    await vi.waitFor(() => expect(hits).toBe(2))
    expect(await check(good)).toBe('ok')
    release()
    expect(await slow).toBe('Invalid token')
  })

  it('a failed refresh keeps the keys that are still within their TTL', async () => {
    keys = [jwk(a.publicKey, 'k')]
    const check = guard()
    const good = sign(a.privateKey, { alg: 'RS256', kid: 'k' })
    await check(good)
    later(31_000)
    status = 500
    expect(await check(sign(a.privateKey, { alg: 'RS256', kid: 'unknown' }))).toBe('Invalid token')
    expect(await check(good)).toBe('ok')
    // ...but not beyond it: keys the IdP revoked must age out.
    later(11 * 60_000)
    expect(await check(good)).toBe('Invalid token')
  })

  it('does not hammer a failing IdP, and recovers', async () => {
    status = 500
    keys = [jwk(a.publicKey, 'k')]
    const check = guard()
    const good = sign(a.privateKey, { alg: 'RS256', kid: 'k' })
    for (let i = 0; i < 20; i++) expect(await check(good)).toBe('Invalid token')
    expect(hits).toBe(1)
    expect(new Set(reasons)).toEqual(new Set(['jwks_fetch_failed']))
    status = 200
    later(1500)
    expect(await check(good)).toBe('ok')
  })

  it('tokens that could never verify do not reach the IdP', async () => {
    const check = guard()
    for (const t of ['garbage', 'a.b.c', sign(a.privateKey, { alg: 'PS256', kid: 'k' }), sign(a.privateKey, { alg: 'RS256', kid: 5 })]) {
      expect(await check(t)).toBe('Invalid token')
    }
    expect(hits).toBe(0)
  })
})
