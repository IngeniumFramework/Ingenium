/**
 * Where a JWKS fetch may connect to, exercised over real sockets.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { generateKeyPairSync } from 'node:crypto'
import { lookup } from 'node:dns/promises'
import {
  createServer,
  request as httpRequest,
  type IncomingMessage,
  type RequestListener,
  type RequestOptions,
  type Server,
} from 'node:http'
import { request as httpsRequest } from 'node:https'
import type { AddressInfo } from 'node:net'
import { clearJwksCache, fetchJwks } from '../src/index.ts'

vi.mock('node:dns/promises', () => ({ lookup: vi.fn() }))
vi.mock('node:https', () => ({ request: vi.fn() }))
const dns = vi.mocked(lookup) as unknown as ReturnType<typeof vi.fn>

const jwk = generateKeyPairSync('rsa', { modulusLength: 2048 }).publicKey.export({ format: 'jwk' })
const body = JSON.stringify({ keys: [{ ...jwk, kid: 'k1', use: 'sig', alg: 'RS256' }] })

const open: Server[] = []
async function serve(handler: RequestListener): Promise<number> {
  const s = createServer(handler)
  open.push(s)
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r))
  return (s.address() as AddressInfo).port
}

beforeEach(() => {
  clearJwksCache()
  dns.mockReset()
})
afterEach(() => {
  vi.restoreAllMocks()
  for (const s of open.splice(0)) {
    s.closeAllConnections()
    s.close()
  }
})

const PUBLIC = [{ address: '93.184.216.34', family: 4 }]

describe('hostnames versus addresses', () => {
  it.each(['fcm.googleapis.com', 'fd-idp.example', 'fe80.example', 'feature.example'])(
    'does not mistake the public hostname %s for an IPv6 prefix',
    async (host) => {
      dns.mockResolvedValue(PUBLIC)
      vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(body))
      await expect(fetchJwks(`https://${host}/jwks.json`, 1000)).resolves.toHaveProperty('size', 1)
    },
  )

  const blocked = [
    '0.0.0.0', '0.1.2.3', '10.1.2.3', '100.64.0.1', '100.127.255.255', '127.0.0.2', '169.254.169.254',
    '172.16.0.1', '172.31.255.255', '192.0.0.192', '192.168.1.1', '198.18.0.1', '198.19.255.255',
    '224.0.0.1', '240.0.0.1', '255.255.255.255',
    '::', '::1', '::ffff:10.0.0.1', '::ffff:a9fe:a9fe', '::7f00:1', '::ffff:0:7f00:1',
    '64:ff9b::a00:1', '64:ff9b:1::1', '100::1', '2001::1', '2001:db8::1', '2002:a00:1::', '2002:7f00:1::1',
    'fc00::1', 'fd12:3456::1', 'fe80::1', 'fe80::1%en0', 'febf::1', 'fec0::1', 'ff02::1',
  ]
  it.each(blocked)('refuses a name that resolves to %s', async (address) => {
    dns.mockResolvedValue([...PUBLIC, { address, family: address.includes(':') ? 6 : 4 }])
    const spy = vi.spyOn(globalThis, 'fetch')
    await expect(fetchJwks('https://idp.example/jwks.json', 1000)).rejects.toThrow('jwks_fetch_failed')
    expect(spy).not.toHaveBeenCalled()
  })

  it.each(blocked.filter((a) => !a.includes('%')))('refuses the literal %s', async (address) => {
    const spy = vi.spyOn(globalThis, 'fetch')
    const host = address.includes(':') ? `[${address}]` : address
    await expect(fetchJwks(`https://${host}/jwks.json`, 1000)).rejects.toThrow('jwks_fetch_failed')
    expect(spy).not.toHaveBeenCalled()
  })

  it.each([
    '1.1.1.1', '9.255.255.255', '11.0.0.1', '100.63.255.255', '100.128.0.1', '172.15.0.1', '172.32.0.1',
    '192.0.1.1', '198.17.255.255', '198.20.0.1', '223.255.255.255',
    '2606:4700:4700::1111', '2a00:1450::1', '64:ff9b::101:101', '::ffff:1.1.1.1', '2001:4860:4860::8888',
  ])('allows a name that resolves to the public address %s', async (address) => {
    dns.mockResolvedValue([{ address, family: address.includes(':') ? 6 : 4 }])
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(body))
    await expect(fetchJwks('https://idp.example/jwks.json', 1000)).resolves.toHaveProperty('size', 1)
  })
})

describe('connection pinning', () => {
  it('connects to the addresses it checked, whatever DNS says next', async () => {
    const port = await serve((_req, res) => res.end(body))
    // Public for the check, loopback for whoever asks again (DNS rebinding).
    dns.mockResolvedValueOnce(PUBLIC).mockResolvedValue([{ address: '127.0.0.1', family: 4 }])
    const dialled: unknown[] = []
    vi.mocked(httpsRequest).mockImplementationOnce(((opts: RequestOptions, cb: (r: IncomingMessage) => void) => {
      expect(opts.hostname).toBe('rebind.localhost') // what TLS verifies
      opts.lookup!(opts.hostname!, { all: true }, (_e, a) => dialled.push(a))
      opts.lookup!(opts.hostname!, {}, (_e, a, family) => dialled.push([a, family]))
      // Stand in for the TLS connection with a local plain one.
      return httpRequest({ ...opts, hostname: '127.0.0.1', port }, cb)
    }) as typeof httpsRequest)
    await expect(fetchJwks('https://rebind.localhost/jwks.json', 1000)).resolves.toHaveProperty('size', 1)
    expect(dialled).toEqual([PUBLIC, ['93.184.216.34', 4]])
    expect(dns).toHaveBeenCalledTimes(1)
  })

  it('refuses names that do not resolve and URLs with credentials', async () => {
    dns.mockRejectedValue(new Error('ENOTFOUND'))
    await expect(fetchJwks('https://nope.invalid/jwks.json', 1000)).rejects.toThrow('jwks_fetch_failed')
    await expect(fetchJwks('http://u:p@localhost/jwks.json', 1000)).rejects.toThrow('jwks_fetch_failed')
  })
})

describe('responses over a real socket', () => {
  it('fetches from a local http server', async () => {
    let seen = ''
    const port = await serve((req, res) => {
      seen = `${req.method} ${req.url} ${req.headers.host}`
      res.end(body)
    })
    const keys = await fetchJwks(`http://localhost:${port}/a/jwks.json?x=1`, 1000)
    expect([...keys.keys()]).toEqual(['k1'])
    expect(seen).toBe(`GET /a/jwks.json?x=1 localhost:${port}`)
  })

  it('never follows a redirect', async () => {
    let followed = 0
    const target = await serve((_req, res) => {
      followed++
      res.end(body)
    })
    for (const status of [301, 302, 303, 307, 308]) {
      const port = await serve((_req, res) => {
        res.writeHead(status, { location: `http://127.0.0.1:${target}/` }).end(body)
      })
      await expect(fetchJwks(`http://127.0.0.1:${port}/`, 1000)).rejects.toThrow('jwks_fetch_failed')
    }
    expect(followed).toBe(0)
  })

  it('caps the body with and without a content-length', async () => {
    let written = 0
    const chunk = Buffer.alloc(256 * 1024, 0x20)
    const endless = await serve((req, res) => {
      const pump = (): void => {
        if (res.destroyed || req.socket.destroyed) return
        written += chunk.length
        res.write(chunk, () => setImmediate(pump))
      }
      pump()
    })
    await expect(fetchJwks(`http://127.0.0.1:${endless}/`, 1000)).rejects.toThrow('jwks_fetch_failed')
    expect(written).toBeLessThan(32 * 1024 * 1024)

    const honest = await serve((_req, res) => {
      res.writeHead(200, { 'content-length': 2 * 1024 * 1024 }).write('{')
    })
    await expect(fetchJwks(`http://127.0.0.1:${honest}/`, 1000)).rejects.toThrow('jwks_fetch_failed')
  })

  it('treats a cut-off body as a failure', async () => {
    const port = await serve((_req, res) => {
      res.writeHead(200, { 'content-length': body.length })
      res.write(body.slice(0, 50), () => res.destroy())
    })
    await expect(fetchJwks(`http://127.0.0.1:${port}/`, 1000)).rejects.toThrow('jwks_fetch_failed')
  })

  it('gives up after five seconds on a stalled body or a stalled resolver', async () => {
    const port = await serve((_req, res) => {
      res.writeHead(200).write('{')
    })
    dns.mockReturnValue(new Promise(() => {}))
    const started = Date.now()
    await Promise.all([
      expect(fetchJwks(`http://127.0.0.1:${port}/`, 1000)).rejects.toThrow('jwks_fetch_failed'),
      expect(fetchJwks('https://hang.example/', 1000)).rejects.toThrow('jwks_fetch_failed'),
    ])
    expect(Date.now() - started).toBeLessThan(7000)
  }, 10_000)
})
