import { isIP } from 'node:net'

/** A parsed address. IPv4-mapped IPv6 (`::ffff:a.b.c.d`) is reported as IPv4. */
export interface ParsedIp {
  family: 4 | 6
  /** Network-order bytes: 4 for IPv4, 16 for IPv6. */
  bytes: readonly number[]
}

/**
 * Strictly parse an IP literal, or return `null`.
 *
 * Syntax checking is delegated to `net.isIP` rather than hand-rolled because
 * lenient parsing is how trust lists get bypassed: `Number('')` is 0 and
 * `parseInt('1zz', 16)` is 1, so garbage would otherwise parse as an address.
 *
 * IPv4-mapped addresses collapse to IPv4 because a dual-stack listener reports
 * every IPv4 peer in that form; without this `10.0.0.5` in a config would not
 * match the peer `::ffff:10.0.0.5`. Zone ids (`fe80::1%en0`) are ignored: they
 * name a local interface and are not part of the address.
 */
export function parseIp(input: string): ParsedIp | null {
  const zone = input.indexOf('%')
  const ip = zone === -1 ? input : input.slice(0, zone)
  const kind = isIP(ip)
  if (kind === 0) return null
  if (kind === 4) {
    if (zone !== -1) return null
    return { family: 4, bytes: ip.split('.').map(Number) }
  }

  let text = ip
  // A dotted tail (`::ffff:1.2.3.4`) is two groups written in decimal.
  if (text.includes('.')) {
    const cut = text.lastIndexOf(':') + 1
    const v4 = text.slice(cut).split('.').map(Number)
    const hi = ((v4[0]! << 8) | v4[1]!).toString(16)
    const lo = ((v4[2]! << 8) | v4[3]!).toString(16)
    text = `${text.slice(0, cut)}${hi}:${lo}`
  }
  const gap = text.indexOf('::')
  const split = (s: string): string[] => (s === '' ? [] : s.split(':'))
  const head = split(gap === -1 ? text : text.slice(0, gap))
  const tail = gap === -1 ? [] : split(text.slice(gap + 2))
  const groups = [
    ...head,
    ...new Array<string>(8 - head.length - tail.length).fill('0'),
    ...tail,
  ]
  const bytes: number[] = []
  for (const group of groups) {
    const v = parseInt(group, 16)
    bytes.push(v >> 8, v & 0xff)
  }

  const mapped =
    bytes[10] === 0xff && bytes[11] === 0xff && bytes.slice(0, 10).every((b) => b === 0)
  return mapped ? { family: 4, bytes: bytes.slice(12) } : { family: 6, bytes }
}

/** Do `a` and `b` agree on their first `prefix` bits? Lengths must match. */
export function samePrefix(a: readonly number[], b: readonly number[], prefix: number): boolean {
  const full = prefix >>> 3
  for (let i = 0; i < full; i++) if (a[i] !== b[i]) return false
  const rem = prefix & 7
  if (rem === 0) return true
  const shift = 8 - rem
  return a[full]! >> shift === b[full]! >> shift
}

/**
 * Collapse a client address to the unit one subscriber controls.
 *
 * An IPv6 customer is normally handed a whole /64 (or more), so keying a
 * limiter on the full address lets a single host pick a fresh key for every
 * request. IPv4, including the mapped form, is returned as the plain dotted
 * address so both spellings share one key. Unparsable input is returned as is.
 */
export function ipNetworkKey(ip: string, ipv6Prefix: number): string {
  // Plain IPv4 is the common case and needs no parsing.
  if (!ip.includes(':')) return ip
  const parsed = parseIp(ip)
  if (parsed === null) return ip
  if (parsed.family === 4) return parsed.bytes.join('.')
  if (ipv6Prefix >= 128) return ip
  let hex = ''
  for (let i = 0; i < 16; i++) {
    const bits = Math.min(8, Math.max(0, ipv6Prefix - i * 8))
    const masked = parsed.bytes[i]! & (0xff << (8 - bits)) & 0xff
    hex += masked.toString(16).padStart(2, '0')
    if (i % 2 === 1 && i < 15) hex += ':'
  }
  return `${hex}/${ipv6Prefix}`
}
