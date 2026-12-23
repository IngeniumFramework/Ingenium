/**
 * Trust-proxy resolution for `X-Forwarded-*` headers.
 *
 * Mirrors Express's `app.set('trust proxy', ...)` semantics:
 * - `false` (default): never trust XFF — `ctx.ip` always reflects the immediate
 *   socket peer.
 * - `true`: trust the entire `X-Forwarded-For` chain — last entry wins.
 * - `number n`: trust `n` upstream hops — return chain entry `n` from the right.
 * - `string` (single CIDR/IP/keyword) or `string[]` (list): trust connections
 *   from these addresses; walk the chain skipping trusted IPs.
 * - `(ip, hopIdx) => boolean`: custom predicate, called per chain entry.
 *
 * Whichever form is used, `X-Forwarded-Proto` and `X-Forwarded-Host` are read
 * only when the immediate peer is itself trusted.
 *
 * Supported keywords: `'loopback'` (127.0.0.0/8, ::1), `'linklocal'`
 * (169.254.0.0/16, fe80::/10), `'uniquelocal'` (10/8, 172.16/12, 192.168/16,
 * fc00::/7). CIDRs accepted in IPv4 dotted (`10.0.0.0/8`) and IPv6
 * (`fc00::/7`) form. Single addresses without `/` match exactly. One string may
 * hold several comma-separated entries. An entry that is none of these throws:
 * a typo in a trust list must not silently widen or empty it.
 */

import { parseIp, samePrefix, type ParsedIp } from '../util/ip.ts'

const IS_DEV = process.env.NODE_ENV !== 'production'

/**
 * `trust: true` fully trusts a client-supplied `X-Forwarded-For` header, so any
 * caller can spoof `ctx.ip`. We warn exactly once (dev only) rather than change
 * the default, because the boolean form is documented Express-compatible behavior
 * and silently altering it would break apps that legitimately sit behind a single
 * trusted reverse proxy.
 */
let warnedTrustTrue = false

export type TrustProxy =
  | boolean
  | number
  | string
  | string[]
  | ((ip: string, hopIdx: number) => boolean)

export interface ForwardedInfo {
  /** The resolved client IP after walking the trusted hop chain. */
  ip: string
  /** Full forwarded chain, left-to-right (closest to client first), plus the immediate peer at the end. */
  ips: readonly string[]
  /** Best-effort protocol: `http` or `https`. */
  protocol: 'http' | 'https'
  /** Best-effort hostname (no port). */
  hostname: string
}

/**
 * Resolve forwarded info from raw headers + the immediate socket peer.
 *
 * @param trust          The `trustProxy` configuration.
 * @param remoteAddress  The socket-level peer address (always present).
 * @param headers        Lowercased request headers (Node convention).
 * @param defaultProtocol The protocol of the underlying transport (`http` for `node:http`,
 *                        `https` for TLS, `http` for h2c, `https` for h2/TLS).
 */
export function resolveForwarded(
  trust: TrustProxy,
  remoteAddress: string,
  headers: Readonly<Record<string, string | string[] | undefined>>,
  defaultProtocol: 'http' | 'https' = 'http',
): ForwardedInfo {
  if (trust === false || trust === 0 || trust === undefined || trust === null) {
    return {
      ip: remoteAddress,
      ips: [remoteAddress],
      protocol: defaultProtocol,
      hostname: parseHost(headers),
    }
  }

  if (IS_DEV && trust === true && !warnedTrustTrue) {
    warnedTrustTrue = true
    try {
      process.emitWarning(
        "trustProxy: true fully trusts the client-supplied X-Forwarded-For header, so ctx.ip can be spoofed by any caller. This bypasses IP rate-limits/allowlists and poisons audit logs. For production, set trustProxy to a hop count (e.g. 1) or a CIDR/subnet trust list (e.g. ['loopback', '10.0.0.0/8']) so only your reverse proxy is trusted.",
        { code: 'INGENIUM_TRUST_PROXY_TRUE' },
      )
    } catch {
      // Worker runtimes can throw on emitWarning; the warning is best-effort.
    }
  }

  const isTrusted = compileTrustProxy(trust)
  // Append the immediate peer at the end so the chain is complete.
  const chain = parseHeaderList(headers['x-forwarded-for']).map(stripAddressPort)
  chain.push(remoteAddress)

  // Walk right to left (nearest hop first) past every hop we trust. The first
  // one we do not trust is the client; if we trust them all, it is the leftmost.
  let hops = 0
  while (hops < chain.length && isTrusted(chain[chain.length - 1 - hops]!, hops)) hops++
  const ip = chain[Math.max(0, chain.length - 1 - hops)]!

  if (hops === 0) {
    // The peer talking to us is not one of our proxies, so everything it says
    // about the original request is hearsay. Believing X-Forwarded-Proto here
    // would let any client flip `ctx.secure`, and X-Forwarded-Host would let it
    // choose the host used in generated links (password-reset poisoning).
    return { ip, ips: chain, protocol: defaultProtocol, hostname: parseHost(headers) }
  }

  // Proxies that append (rather than overwrite) these headers put their own
  // value on the right, so the entry written by our outermost trusted proxy is
  // `hops` from the end. Anything further left came from the client.
  const pick = (name: string): string | undefined => {
    const list = parseHeaderList(headers[name])
    return trust === true ? list[0] : list[Math.max(0, list.length - hops)]
  }
  const proto = pick('x-forwarded-proto')?.toLowerCase()
  const protocol = proto === 'https' || proto === 'http' ? proto : defaultProtocol
  const forwardedHost = pick('x-forwarded-host')
  const hostname = forwardedHost ? stripPort(forwardedHost) : parseHost(headers)

  return { ip, ips: chain, protocol, hostname }
}

/** Parse a comma-separated header (or array) into a trimmed list. */
function parseHeaderList(value: string | string[] | undefined): string[] {
  if (!value) return []
  const flat = Array.isArray(value) ? value.join(',') : value
  return flat
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0)
}

function parseHost(headers: Readonly<Record<string, string | string[] | undefined>>): string {
  const host = headers['host']
  const flat = Array.isArray(host) ? host[0] : host
  if (!flat) return 'localhost'
  return stripPort(flat)
}

/**
 * Some proxies (Azure Application Gateway, for one) append `ip:port`. The port
 * changes per connection, so leaving it on would defeat both the trust match
 * and anything keyed on `ctx.ip`, such as a rate limiter.
 */
function stripAddressPort(entry: string): string {
  if (entry[0] === '[') {
    const end = entry.indexOf(']')
    return end > 0 ? entry.slice(1, end) : entry
  }
  const colon = entry.indexOf(':')
  // Exactly one colon: `v4:port`. A bare IPv6 address always has at least two.
  return colon > 0 && colon === entry.lastIndexOf(':') ? entry.slice(0, colon) : entry
}

function stripPort(host: string): string {
  // IPv6 literals are bracketed: [::1]:8080
  if (host[0] === '[') {
    const end = host.indexOf(']')
    return end >= 0 ? host.slice(1, end) : host
  }
  const idx = host.lastIndexOf(':')
  return idx > 0 ? host.slice(0, idx) : host
}

// ───────────────────────────────────────────────────────────────────────────
// Trust policy compilation
// ───────────────────────────────────────────────────────────────────────────

type HopPredicate = (ip: string, hopIdx: number) => boolean
type IpMatcher = (ip: ParsedIp) => boolean

// Null prototype: an entry named `constructor` must be "unknown", not a function.
const KEYWORDS: Readonly<Record<string, readonly string[]>> = Object.assign(
  Object.create(null) as Record<string, readonly string[]>,
  {
    loopback: ['127.0.0.0/8', '::1/128'],
    linklocal: ['169.254.0.0/16', 'fe80::/10'],
    uniquelocal: ['10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', 'fc00::/7'],
  },
)

/** Compiled address lists, keyed by the config value the app holds for its lifetime. */
const compiledArrays = new WeakMap<readonly string[], HopPredicate>()
const compiledStrings = new Map<string, HopPredicate>()

/**
 * Turn a {@link TrustProxy} value into a per-hop predicate, throwing a
 * `TypeError` when it is not a valid policy.
 *
 * Call it once at startup to validate configuration. The checks matter because
 * the malformed values fail OPEN, not closed: `Number('')` made `10.0.0.0/`
 * mean "trust every IPv4 address".
 */
export function compileTrustProxy(trust: TrustProxy): HopPredicate {
  if (trust === false || trust === undefined || trust === null) return () => false
  if (trust === true) return () => true
  if (typeof trust === 'number') {
    if (!Number.isSafeInteger(trust) || trust < 0) {
      throw new TypeError(
        `trustProxy: hop count must be a non-negative integer, got ${String(trust)}`,
      )
    }
    return (_ip, hopIdx) => hopIdx < trust
  }
  if (typeof trust === 'function') {
    // Strictly `true`: an async predicate returns a Promise, which is truthy
    // and would otherwise trust every hop.
    return (ip, hopIdx) => trust(ip, hopIdx) === true
  }
  if (typeof trust === 'string') {
    let compiled = compiledStrings.get(trust)
    if (!compiled) {
      compiled = compileAddressList(trust.split(','))
      // Real apps use one or two values; the bound only stops a caller that
      // builds policies dynamically from growing this forever.
      if (compiledStrings.size >= 64) compiledStrings.clear()
      compiledStrings.set(trust, compiled)
    }
    return compiled
  }
  if (Array.isArray(trust)) {
    let compiled = compiledArrays.get(trust)
    if (!compiled) {
      compiled = compileAddressList(trust)
      compiledArrays.set(trust, compiled)
    }
    return compiled
  }
  throw new TypeError(`trustProxy: unsupported value of type ${typeof trust}`)
}

function compileAddressList(entries: readonly string[]): HopPredicate {
  const matchers: IpMatcher[] = []
  for (const raw of entries) {
    if (typeof raw !== 'string') {
      throw new TypeError(`trustProxy: list entries must be strings, got ${typeof raw}`)
    }
    const entry = raw.trim()
    if (entry === '') continue
    for (const cidr of KEYWORDS[entry] ?? [entry]) matchers.push(compileCidr(cidr))
  }
  return (ip) => {
    const parsed = parseIp(ip)
    return parsed !== null && matchers.some((m) => m(parsed))
  }
}

function compileCidr(entry: string): IpMatcher {
  const slash = entry.indexOf('/')
  const address = slash === -1 ? entry : entry.slice(0, slash)
  const network = parseIp(address)
  const invalid = (): TypeError =>
    new TypeError(
      `trustProxy: ${JSON.stringify(entry)} is not an IP address, a CIDR block, or one of ` +
        `${Object.keys(KEYWORDS).join(', ')}. For a hop count pass a number, not a string.`,
    )
  if (network === null) throw invalid()

  const width = network.family === 4 ? 32 : 128
  let prefix = width
  if (slash !== -1) {
    const text = entry.slice(slash + 1)
    if (!/^\d{1,3}$/.test(text)) throw invalid()
    prefix = Number(text)
    // `::ffff:10.0.0.0/104` is an IPv4 /8 written in mapped notation.
    if (network.family === 4 && address.includes(':')) prefix -= 96
    if (prefix < 0 || prefix > width) throw invalid()
  }
  return (ip) => ip.family === network.family && samePrefix(network.bytes, ip.bytes, prefix)
}
