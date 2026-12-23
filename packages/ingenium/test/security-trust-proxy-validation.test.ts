import { describe, it, expect } from 'vitest'
import { compileTrustProxy, resolveForwarded, type TrustProxy } from '../src/proxy/trust.ts'

const SPOOF = {
  host: 'real.example.com',
  'x-forwarded-for': '6.6.6.6',
  'x-forwarded-proto': 'https',
  'x-forwarded-host': 'evil.example.net',
}

describe('security: forwarded headers from an untrusted peer', () => {
  const policies: Array<[string, TrustProxy]> = [
    ['CIDR list', ['10.0.0.0/8']],
    ['keyword', 'loopback'],
    ['predicate', (ip) => ip === '10.0.0.1'],
  ]
  it.each(policies)('%s: X-Forwarded-Proto and -Host are ignored', (_name, trust) => {
    const r = resolveForwarded(trust, '203.0.113.9', SPOOF)
    expect(r).toMatchObject({ ip: '203.0.113.9', protocol: 'http', hostname: 'real.example.com' })
  })

  it('still honors them when the peer is trusted', () => {
    const r = resolveForwarded(['10.0.0.0/8'], '10.0.0.1', SPOOF)
    expect(r).toMatchObject({ ip: '6.6.6.6', protocol: 'https', hostname: 'evil.example.net' })
  })

  it('uses the value appended by our proxy, not the one the client sent first', () => {
    const headers = {
      'x-forwarded-for': '6.6.6.6, 198.51.100.7',
      'x-forwarded-proto': 'https, http',
      'x-forwarded-host': 'evil.example.net, app.example.com',
    }
    for (const trust of [1, '10.0.0.0/8'] as TrustProxy[]) {
      const r = resolveForwarded(trust, '10.0.0.1', headers)
      expect(r).toMatchObject({ ip: '198.51.100.7', protocol: 'http', hostname: 'app.example.com' })
    }
  })

  it('an async predicate does not trust every hop', () => {
    const asyncPredicate = (async () => false) as unknown as (ip: string) => boolean
    expect(resolveForwarded(asyncPredicate, '203.0.113.9', SPOOF).ip).toBe('203.0.113.9')
  })
})

describe('security: trustProxy configuration fails closed', () => {
  const bad: unknown[] = [
    '10.0.0.0/', // Number('') is 0, which used to trust all of IPv4
    '10.0.0.0/33',
    '10.0.0.0/-1',
    '10.0.0.0/8x',
    '10.0.0.0/1e1',
    '10.0.0/8',
    '10.0..0/8',
    '010.0.0.1',
    'fc00::/129',
    'fc00::zz/7',
    '::ffff:10.0.0.0/95',
    'loopbak',
    'constructor',
    '1',
    ['10.0.0.0/8', 'nope'],
    [42],
    NaN,
    -1,
    1.5,
    Infinity,
    {},
  ]
  it.each(bad.map((b) => [b]))('rejects %j', (value) => {
    expect(() => compileTrustProxy(value as TrustProxy)).toThrow(TypeError)
    expect(() => resolveForwarded(value as TrustProxy, '8.8.8.8', SPOOF)).toThrow(TypeError)
  })

  it('accepts every documented form', () => {
    const good: TrustProxy[] = [
      true, false, 0, 2, 'loopback', 'loopback, 10.0.0.0/8', '', [], ['::1', 'fe80::1%en0'],
      '0.0.0.0/0', '::/0', '::ffff:10.0.0.0/104', () => true,
    ]
    for (const trust of good) expect(() => compileTrustProxy(trust)).not.toThrow()
  })
})

describe('trustProxy address matching', () => {
  const trusted = (entry: string, ip: string): boolean => compileTrustProxy([entry])(ip, 0)

  it.each([
    ['10.0.0.5', '::ffff:10.0.0.5'],
    ['10.0.0.5', '::ffff:a00:5'],
    ['::ffff:10.0.0.0/104', '10.9.9.9'],
    ['::1', '0:0:0:0:0:0:0:1'],
    ['fe80::1', 'fe80::1%en0'],
    ['linklocal', 'fe80::abcd%eth0'],
    ['uniquelocal', 'fd12::1'],
    ['172.16.0.0/12', '172.31.255.255'],
  ])('%s matches %s', (entry, ip) => expect(trusted(entry, ip)).toBe(true))

  it.each([
    ['172.16.0.0/12', '172.32.0.0'],
    ['10.0.0.5', '10.0.0.50'],
    ['::/0', '8.8.8.8'],
    ['0.0.0.0/0', '2001:db8::1'],
    ['10.0.0.0/8', '10.0.0'],
    ['10.0.0.0/8', '10.0.0.1.evil.com'],
    ['10.0.0.0/8', ''],
    ['fc00::/7', 'fc00::1zz'],
  ])('%s does not match %s', (entry, ip) => expect(trusted(entry, ip)).toBe(false))

  it('drops the port some proxies append to X-Forwarded-For entries', () => {
    const r = resolveForwarded(1, '10.0.0.1', { 'x-forwarded-for': '[2001:db8::1]:443, 198.51.100.7:51234' })
    expect(r.ip).toBe('198.51.100.7')
    expect(r.ips).toEqual(['2001:db8::1', '198.51.100.7', '10.0.0.1'])
  })
})
