import { describe, it, expect, vi } from 'vitest'
import { ingenium } from '../src/index.ts'
import { ipNetworkKey, parseIp } from '../src/util/ip.ts'

// An IPv6-only server behind a NAT64 / SIIT-DC translator sees every IPv4
// client as 64:ff9b::<its IPv4 address> (RFC 6052). Grouping IPv6 by /64 put
// all of them into ONE bucket: the first busy client locked everyone else out.

describe('security: rate limit key for IPv6 addresses that carry an IPv4 address', () => {
  it('NAT64 well-known prefix: keyed on the embedded IPv4 address', () => {
    expect(ipNetworkKey('64:ff9b::101:101', 64)).toBe('1.1.1.1')
    expect(ipNetworkKey('64:ff9b::808:808', 64)).toBe('8.8.8.8')
    expect(ipNetworkKey('64:ff9b::203.0.113.7', 64)).toBe('203.0.113.7')
    expect(ipNetworkKey('0064:FF9B:0:0:0:0:CB00:7107', 64)).toBe('203.0.113.7')
    // Whatever prefix length IPv6 is grouped by: IPv4 hosts are never grouped.
    for (const prefix of [1, 32, 48, 56, 96, 128]) expect(ipNetworkKey('64:ff9b::808:808', prefix)).toBe('8.8.8.8')
  })

  it('only the /96 of the well-known prefix is read that way', () => {
    // 64:ff9b:1::/48 (RFC 8215) has no fixed place for the IPv4 address.
    expect(ipNetworkKey('64:ff9b:1::808:808', 64)).toBe('0064:ff9b:0001:0000:0000:0000:0000:0000/64')
    expect(ipNetworkKey('64:ff9b:0:0:1::808:808', 64)).toBe('0064:ff9b:0000:0000:0000:0000:0000:0000/64')
    expect(ipNetworkKey('64:ff9a::808:808', 64)).toBe('0064:ff9a:0000:0000:0000:0000:0000:0000/64')
  })

  it('6to4: keyed on the IPv4 address that owns the whole /48', () => {
    // 2002:V4ADDR::/48 belongs to one IPv4 host, which could otherwise walk
    // through 65,536 different /64 buckets.
    expect(ipNetworkKey('2002:c000:204::1', 64)).toBe('192.0.2.4')
    expect(ipNetworkKey('2002:c000:204:ffff:1:2:3:4', 64)).toBe('192.0.2.4')
    expect(ipNetworkKey('2002:c000:204:1::1', 128)).toBe('192.0.2.4')
    expect(ipNetworkKey('2002:c000:205::1', 64)).toBe('192.0.2.5')
  })

  it('leaves everything else as it was', () => {
    expect(ipNetworkKey('203.0.113.7', 64)).toBe('203.0.113.7')
    expect(ipNetworkKey('::ffff:203.0.113.7', 64)).toBe('203.0.113.7')
    expect(ipNetworkKey('2001:db8:1:2:3:4:5:6', 64)).toBe('2001:0db8:0001:0002:0000:0000:0000:0000/64')
    expect(ipNetworkKey('2001:db8:1:2:3:4:5:6', 128)).toBe('2001:db8:1:2:3:4:5:6')
    // Teredo is not unpacked: see `ipNetworkKey`.
    expect(ipNetworkKey('2001:0:4136:e378:8000:63bf:3fff:fdd2', 64)).toBe('2001:0000:4136:e378:0000:0000:0000:0000/64')
    expect(ipNetworkKey('not an address', 64)).toBe('not an address')
  })

  it('parseIp still reports these as IPv6, so trustProxy ranges keep matching', () => {
    expect(parseIp('64:ff9b::808:808')?.family).toBe(6)
    expect(parseIp('2002:c000:204::1')?.family).toBe(6)
  })

  it('two IPv4 clients behind one translator do not share a limit', async () => {
    vi.spyOn(process, 'emitWarning').mockImplementation(() => {})
    const app = ingenium()
    app.use(ingenium.rateLimit({ max: 2, windowMs: 60_000 }))
    app.get('/', () => 'ok')
    const hit = async (remoteAddress: string) => (await app.inject({ url: '/', remoteAddress })).status
    expect([await hit('64:ff9b::101:101'), await hit('64:ff9b::101:101'), await hit('64:ff9b::101:101')]).toEqual([200, 200, 429])
    expect(await hit('64:ff9b::808:808')).toBe(200)
    expect(await hit('64:ff9b::cb00:7107')).toBe(200)
    // The same client, spelled differently, is still one client.
    expect(await hit('64:ff9b::1.1.1.1')).toBe(429)
  })
})
