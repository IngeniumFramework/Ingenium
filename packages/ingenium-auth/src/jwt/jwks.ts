import { Buffer } from 'node:buffer'
import { createPublicKey, type KeyObject } from 'node:crypto'
import { lookup } from 'node:dns/promises'
import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { isIP } from 'node:net'

type Keyset = Map<string, KeyObject>

interface ResolvedAddress {
  address: string
  family: number
}

/**
 * In-memory JWKS cache, one entry per URL and permission (see `cacheKey`).
 *
 * `pending` lets concurrent callers share a single in-flight fetch, so a burst
 * of requests never stampedes the upstream IdP. `keys` stays readable while a
 * refresh is pending: a slow refresh triggered by one unknown `kid` must not
 * stall requests whose key is already cached. `keys: null` marks a URL whose
 * last fetch failed.
 */
interface CacheEntry {
  keys: Keyset | null
  expiresAt: number
  /** When the last fetch settled. Drives both cooldowns below. */
  lastFetchAt: number
  pending: Promise<Keyset> | null
}

const cache = new Map<string, CacheEntry>()

/**
 * The `alg` each JWK declared. Held off to the side because the public
 * `fetchJwks` return type is `Map<kid, KeyObject>` and a KeyObject has nowhere
 * to carry it.
 */
const declaredAlgs = new WeakMap<KeyObject, string>()

/**
 * Hard cap on distinct JWKS URLs we cache.
 *
 * WHY: the cache is keyed by URL, and the URL can flow from per-app config
 * that is itself driven by attacker-influenced input in some deployments
 * (multi-tenant issuers, dynamic `jwksUrl` resolution). An unbounded Map lets
 * a resolver-abuse attacker pin unlimited distinct entries and OOM the
 * process. We evict the oldest (insertion-order) entry once the cap is hit.
 * 50 is far above any legitimate fan-out of IdPs a single process talks to.
 */
const MAX_JWKS_CACHE_ENTRIES = 50

/**
 * Hard cap on the JWKS response body we will buffer (1 MiB).
 *
 * WHY: the fetch timeout bounds wall-clock but NOT bytes: a malicious or
 * compromised IdP (or a MITM on the `jwksUrl`) can stream a multi-GB body
 * within the timeout and OOM the process. We bound the read explicitly and
 * abort once the cap is crossed. A real JWKS is a few KB.
 */
const MAX_JWKS_BODY_BYTES = 1024 * 1024

/**
 * Hard cap on the number of JWKs we parse from one response.
 *
 * WHY: even under the byte cap, an attacker-controlled `keys` array forces a
 * `createPublicKey` per entry and bloats the cached Map (CPU/memory
 * amplification). No legitimate IdP publishes anywhere near 100 active keys.
 */
const MAX_JWKS_KEYS = 100

/** Deadline for one JWKS fetch, covering DNS, connect, headers AND body. */
const FETCH_TIMEOUT_MS = 5000

/**
 * Minimum gap between refetches caused by a `kid` that is not in the cache.
 *
 * WHY: `kid` is read from an unverified header, so anyone can invent one. The
 * refetch is what picks up a rotated key before the TTL runs out; the gap is
 * what stops junk tokens from turning into a request flood against the IdP.
 */
const UNKNOWN_KID_COOLDOWN_MS = 30_000

/**
 * How long a failed fetch is remembered. Without it, every request (including
 * unauthenticated junk) becomes an upstream request while the IdP is down.
 * Short, so recovery is noticed quickly.
 */
const FAILURE_COOLDOWN_MS = 1000

/** RFC 7518 section 3.3 floor for RS* and PS* keys. */
const MIN_RSA_BITS = 2048

/**
 * Special-purpose IPv4 blocks (IANA registry) that must never be the target of
 * a JWKS fetch.
 */
const BLOCKED_V4: ReadonlyArray<readonly [base: number, bits: number]> = (
  [
    ['0.0.0.0', 8], // "this host", reaches localhost on many stacks
    ['10.0.0.0', 8],
    ['100.64.0.0', 10], // carrier-grade NAT, also overlay networks and cloud metadata
    ['127.0.0.0', 8],
    ['169.254.0.0', 16], // link-local, cloud metadata
    ['172.16.0.0', 12],
    ['192.0.0.0', 24],
    ['192.0.2.0', 24],
    ['192.88.99.0', 24],
    ['192.168.0.0', 16],
    ['198.18.0.0', 15],
    ['198.51.100.0', 24],
    ['203.0.113.0', 24],
    ['224.0.0.0', 4], // multicast
    ['240.0.0.0', 4], // reserved and broadcast
  ] as const
).map(([base, bits]) => [v4ToInt(base), bits] as const)

function v4ToInt(ip: string): number {
  return ip.split('.').reduce((n, part) => n * 256 + Number(part), 0)
}

function isBlockedV4(n: number): boolean {
  return BLOCKED_V4.some(([base, bits]) => {
    const size = 2 ** (32 - bits)
    return Math.floor(n / size) === Math.floor(base / size)
  })
}

/** Expand any textual IPv6 form into its eight 16-bit groups. */
function v6Groups(ip: string): number[] {
  // The URL parser canonicalizes every spelling, embedded dotted IPv4 included.
  const [head = '', tail] = new URL(`http://[${ip}]/`).hostname.slice(1, -1).split('::')
  const parse = (s: string): number[] => (s === '' ? [] : s.split(':').map((g) => parseInt(g, 16)))
  const left = parse(head)
  if (tail === undefined) return left
  const right = parse(tail)
  return [...left, ...new Array<number>(8 - left.length - right.length).fill(0), ...right]
}

/**
 * True when `ip` (an address, never a hostname) is not a public unicast
 * destination.
 *
 * IPv6 is an allowlist, 2000::/3 minus its special-purpose blocks, so newly
 * assigned internal ranges are refused by default. Forms that embed an IPv4
 * address (mapped, compatible, NAT64, 6to4) are judged by the IPv4 address the
 * packets would end up at.
 */
function isBlockedAddress(ip: string): boolean {
  const zone = ip.indexOf('%')
  const bare = zone === -1 ? ip : ip.slice(0, zone)
  const family = isIP(bare)
  if (family === 4) return isBlockedV4(v4ToInt(bare))
  if (family !== 6) return true

  const g = v6Groups(bare)
  const [g0, g1, g2, , , g5, g6, g7] = g as [number, number, number, number, number, number, number, number]
  const lowV4 = g6 * 65536 + g7
  if (g.slice(0, 5).every((x) => x === 0) && (g5 === 0 || g5 === 0xffff)) return isBlockedV4(lowV4)
  if (g0 === 0x64 && g1 === 0xff9b && g.slice(2, 6).every((x) => x === 0)) return isBlockedV4(lowV4)
  if (g0 === 0x2002) return isBlockedV4(g1 * 65536 + g2)

  if ((g0 & 0xe000) !== 0x2000) return true // loopback, ULA, link-local, multicast, ...
  if (g0 === 0x2001 && (g1 < 0x200 || g1 === 0xdb8)) return true // Teredo, ORCHID, documentation
  if (g0 === 0x3fff && g1 < 0x1000) return true // documentation
  return false
}

/** URL hosts wrap IPv6 literals in brackets; sockets and resolvers do not. */
function stripBrackets(hostname: string): string {
  return hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname
}

/** Loopback/test hostnames we permit over plain `http:` (local test servers). */
function isLocalhostHost(hostname: string): boolean {
  const h = stripBrackets(hostname)
  return h === 'localhost' || h === '127.0.0.1' || h === '::1'
}

/**
 * Resolve `hostname` and throw if ANY address is internal. Returns the vetted
 * addresses, or `null` when the name does not resolve.
 *
 * WHY (SSRF): `jwksUrl` is frequently influenced by tenant or discovery input.
 * Without this an attacker can aim the fetch at metadata endpoints, admin
 * panels or other pods, either with a literal or with a hostname they point at
 * an internal address. The range check runs on addresses only: applying it to
 * names would refuse public hosts that happen to start with `fc` or `fd`.
 */
async function resolvePublic(hostname: string, signal: AbortSignal): Promise<ResolvedAddress[] | null> {
  const host = stripBrackets(hostname)
  const literal = isIP(host)
  if (literal !== 0) {
    if (isBlockedAddress(host)) throw new Error('jwks_fetch_failed')
    return [{ address: host, family: literal }]
  }
  let addrs: ResolvedAddress[]
  try {
    // getaddrinfo cannot be cancelled and may hang far past our deadline.
    addrs = await abortable(lookup(host, { all: true }), signal)
  } catch {
    return null
  }
  if (addrs.some((a) => isBlockedAddress(a.address))) throw new Error('jwks_fetch_failed')
  return addrs.length > 0 ? addrs : null
}

function abortable<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(new Error('jwks_fetch_failed'))
    if (signal.aborted) onAbort()
    signal.addEventListener('abort', onAbort, { once: true })
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort))
  })
}

/**
 * GET over a connection pinned to addresses that were already vetted.
 *
 * WHY not `fetch`: it resolves the hostname a second time when it connects, so
 * a hostile resolver can answer "public" to our check and "127.0.0.1" to the
 * connection (DNS rebinding). Here the socket can only go where we looked. The
 * URL's hostname is still what TLS verifies. Redirects are never followed: any
 * status outside 2xx is a failure.
 */
function pinnedGet(url: URL, addresses: ResolvedAddress[] | null, signal: AbortSignal): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const fail = (): void => reject(new Error('jwks_fetch_failed'))
    const options = {
      hostname: stripBrackets(url.hostname),
      port: url.port,
      path: url.pathname + url.search,
      // `identity` rules out decompression bombs along with the decoder.
      headers: { accept: 'application/json, */*;q=0.5', 'accept-encoding': 'identity', 'user-agent': 'ingenium-auth' },
      agent: false as const,
      signal,
      ...(addresses && {
        lookup: (
          _host: string,
          opts: { all?: boolean | undefined },
          cb: (err: Error | null, address: string | ResolvedAddress[], family?: number) => void,
        ): void => {
          if (opts.all) cb(null, addresses)
          else cb(null, addresses[0]!.address, addresses[0]!.family)
        },
      }),
    }
    const req = (url.protocol === 'https:' ? httpsRequest : httpRequest)(options, (res) => {
      const status = res.statusCode ?? 0
      const encoding = res.headers['content-encoding'] ?? 'identity'
      if (
        status < 200 ||
        status > 299 ||
        encoding !== 'identity' ||
        Number(res.headers['content-length'] ?? 0) > MAX_JWKS_BODY_BYTES
      ) {
        res.destroy()
        fail()
        return
      }
      const chunks: Buffer[] = []
      let total = 0
      res.on('data', (chunk: Buffer) => {
        total += chunk.length
        if (total > MAX_JWKS_BODY_BYTES) {
          res.destroy()
          fail()
          return
        }
        chunks.push(chunk)
      })
      res.on('end', () => (res.complete ? resolve(Buffer.concat(chunks).toString('utf8')) : fail()))
      res.on('error', fail)
      res.on('close', fail) // no-op once settled; catches a cut-off body
    })
    req.on('error', fail)
    req.end()
  })
}

const nativeFetch = globalThis.fetch

/**
 * Has the application taken over outbound HTTP, by replacing `fetch` or by
 * installing a proxying undici dispatcher (`NODE_USE_ENV_PROXY`,
 * `setGlobalDispatcher(new ProxyAgent())`)?
 *
 * WHY: connecting straight to the resolved address would bypass a mandatory
 * egress proxy and turn into an auth outage. In that setup the proxy does the
 * resolving, so there is no connection of ours to pin. The price is that a
 * wrapped `fetch` without a proxy (an APM agent, a test mock) loses the pinning
 * too; see {@link warnUnpinned}.
 */
function appOwnsTransport(): boolean {
  if (globalThis.fetch !== nativeFetch) return true
  const slots = globalThis as unknown as Record<symbol, { constructor?: { name?: string } } | undefined>
  return ['undici.globalDispatcher.1', 'undici.globalDispatcher.2'].some((key) => {
    const name = slots[Symbol.for(key)]?.constructor?.name
    return name !== undefined && name !== 'Agent' && name !== 'Dispatcher1Wrapper'
  })
}

let warnedUnpinned = false

/**
 * Say, once per process, that JWKS requests are not pinned in this setup.
 *
 * WHY a warning and no fix: with `fetch` the name is resolved a second time by
 * whoever connects, and only a dispatcher of our own could prevent that. Using
 * one would send the request past the app's proxy or mock, which is the very
 * thing this path exists to respect. The address check above still runs, so a
 * static internal address is refused; what is lost is the defence against a
 * resolver that answers "public" to the check and "internal" to the connection.
 */
function warnUnpinned(): void {
  if (warnedUnpinned) return
  warnedUnpinned = true
  try {
    process.emitWarning(
      'ingenium-auth: global `fetch` was replaced or a proxy dispatcher is installed, so JWKS ' +
        'requests go through it and are not pinned to the address that passed the private-network ' +
        'check. A resolver that changes its answer in between (DNS rebinding) can then point the ' +
        'request at an internal address. This is expected behind an egress proxy that does its own ' +
        'filtering, and with a test mock. If a tenant or a request can influence `jwksUrl`, load ' +
        'the keys with a `secret` function instead.',
      'IngeniumJwksUnpinnedWarning',
    )
  } catch {
    /* worker runtimes can throw on emitWarning; a diagnostic must not fail the fetch */
  }
}

/**
 * Read a `fetch` Response body as text, aborting once `maxBytes` is exceeded.
 *
 * `res.text()`/`res.json()` buffer the WHOLE body with no size bound, so a
 * chunked response with no (or a lying) `Content-Length` defeats a header
 * check. We stream-read and stop early. The cheap `Content-Length` check still
 * runs first to reject honest-but-oversized bodies without reading a byte.
 */
async function readBoundedText(res: Response, maxBytes: number): Promise<string> {
  const declared = res.headers.get('content-length')
  if (declared !== null) {
    const n = Number(declared)
    if (Number.isFinite(n) && n > maxBytes) throw new Error('jwks_fetch_failed')
  }
  const stream = res.body
  if (!stream) {
    const text = await res.text()
    if (Buffer.byteLength(text) > maxBytes) throw new Error('jwks_fetch_failed')
    return text
  }
  const reader = stream.getReader()
  const chunks: Buffer[] = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.byteLength
    if (total > maxBytes) {
      try { await reader.cancel() } catch { /* already closing */ }
      throw new Error('jwks_fetch_failed')
    }
    chunks.push(Buffer.from(value))
  }
  return Buffer.concat(chunks).toString('utf8')
}

/**
 * Insert a cache entry, evicting the oldest if we're at capacity.
 *
 * Only evicts when inserting a genuinely NEW id. Re-`set`ting an existing
 * key (refresh, in-flight parking) updates in place and never trips the cap,
 * so the in-flight coalescing logic is untouched.
 */
function setCacheEntry(id: string, entry: CacheEntry): void {
  if (cache.size >= MAX_JWKS_CACHE_ENTRIES && !cache.has(id)) {
    const oldest = cache.keys().next().value
    if (oldest !== undefined) cache.delete(oldest)
  }
  cache.set(id, entry)
}

/** JWK shape we accept. We tolerate extra fields and ignore unsupported `kty`. */
interface Jwk {
  kty?: string
  kid?: string
  use?: string
  key_ops?: unknown
  alg?: string
  crv?: string
  // RSA private parts / EC `d` are intentionally ignored (verifier only).
  [k: string]: unknown
}

/**
 * Fetch + cache a JWKS. Returns a `Map<kid, KeyObject>`.
 *
 * Failure mode: any error (network, JSON parse, malformed JWK, empty keyset)
 * bubbles as a generic `Error('jwks_fetch_failed')`; the caller is responsible
 * for translating to a wire-safe `IngeniumUnauthorizedError`. Once the TTL has
 * passed we deliberately do NOT serve the old keys on failure: stale public
 * keys can mean accepting tokens that the IdP has rotated away from.
 *
 * The Map is a copy, so a caller editing it cannot change which keys other
 * requests trust.
 */
export async function fetchJwks(
  url: string,
  ttlMs: number,
  options: FetchJwksOptions = {},
): Promise<Map<string, KeyObject>> {
  return new Map(await getJwks(url, ttlMs, options.allowInsecureLocalJwks === true))
}

/** Options for {@link fetchJwks}. */
export interface FetchJwksOptions {
  /** Same meaning and same risk as `allowInsecureLocalJwks` in `JwtOptions`. */
  allowInsecureLocalJwks?: boolean
}

/**
 * Entries are kept apart by permission. Otherwise a middleware that may use a
 * local sidecar would fill the cache for one that may not. The marker comes
 * first so that no `url` can spell the key of a permitted entry.
 */
function cacheKey(url: string, allowLocal: boolean): string {
  return (allowLocal ? '1 ' : '0 ') + url
}

/** @internal `fetchJwks` without the defensive copy, for the per-request path. */
export async function getJwks(
  url: string,
  ttlMs: number,
  allowLocal: boolean,
): Promise<ReadonlyMap<string, KeyObject>> {
  const now = Date.now()
  const entry = cache.get(cacheKey(url, allowLocal))
  if (entry) {
    if (entry.keys && entry.expiresAt > now) return entry.keys
    if (entry.pending) return entry.pending
    if (!entry.keys && now - entry.lastFetchAt < FAILURE_COOLDOWN_MS) throw new Error('jwks_fetch_failed')
  }
  return startFetch(url, ttlMs, allowLocal)
}

/**
 * @internal Like {@link getJwks}, but refetches (rate limited) when `kid` is
 * not in the cached set, so a key the IdP just rotated in works right away
 * instead of after the TTL. A failed refetch keeps the still-valid keys:
 * otherwise one junk token during an IdP hiccup would log everyone out.
 */
export async function getJwksForKid(
  url: string,
  ttlMs: number,
  allowLocal: boolean,
  kid: string,
): Promise<ReadonlyMap<string, KeyObject>> {
  const keys = await getJwks(url, ttlMs, allowLocal)
  if (keys.has(kid)) return keys
  const entry = cache.get(cacheKey(url, allowLocal))
  if (!entry) return keys
  if (!entry.pending && Date.now() - entry.lastFetchAt < UNKNOWN_KID_COOLDOWN_MS) return keys
  try {
    return await (entry.pending ?? startFetch(url, ttlMs, allowLocal))
  } catch {
    return keys
  }
}

/** @internal The `alg` the JWK behind `key` was published with, if any. */
export function declaredAlgOf(key: KeyObject): string | undefined {
  return declaredAlgs.get(key)
}

function startFetch(url: string, ttlMs: number, allowLocal: boolean): Promise<Keyset> {
  const id = cacheKey(url, allowLocal)
  const previous = cache.get(id)
  // Only the fetch that is still parked may write its result: one that was
  // cleared or evicted in the meantime must not resurrect old keys.
  const store = (entry: CacheEntry): void => {
    if (cache.get(id)?.pending === pending) setCacheEntry(id, entry)
  }
  const pending: Promise<Keyset> = doFetch(url, allowLocal).then(
    (keys) => {
      const now = Date.now()
      store({ keys, expiresAt: now + ttlMs, lastFetchAt: now, pending: null })
      return keys
    },
    (err) => {
      const now = Date.now()
      const keep = previous?.keys && previous.expiresAt > now
      store({
        keys: keep ? previous.keys : null,
        expiresAt: keep ? previous.expiresAt : 0,
        lastFetchAt: now,
        pending: null,
      })
      throw err
    },
  )
  setCacheEntry(id, {
    keys: previous?.keys ?? null,
    expiresAt: previous?.expiresAt ?? 0,
    lastFetchAt: previous?.lastFetchAt ?? 0,
    pending,
  })
  return pending
}

/** Reset the in-process cache. Tests use this; production code shouldn't need it. */
export function clearJwksCache(): void {
  cache.clear()
}

/** @internal Plain http to an explicit loopback host. */
export function isInsecureLocalUrl(url: string): boolean {
  if (!URL.canParse(url)) return false
  const { protocol, hostname } = new URL(url)
  return protocol === 'http:' && isLocalhostHost(hostname)
}

/**
 * Validate the destination, then GET it. https only, except plain http to an
 * explicit loopback host: always outside production, so local test servers
 * work, and in production only when the caller opted in. Otherwise a `jwksUrl`
 * chosen by a tenant could send requests to services bound to localhost.
 */
async function fetchText(url: string, allowLocal: boolean): Promise<string> {
  const parsed = new URL(url)
  if (parsed.username !== '' || parsed.password !== '') throw new Error('jwks_fetch_failed')
  const signal = AbortSignal.timeout(FETCH_TIMEOUT_MS)
  const localAllowed = isInsecureLocalUrl(url) && (allowLocal || process.env.NODE_ENV !== 'production')
  if (parsed.protocol !== 'https:' && !localAllowed) throw new Error('jwks_fetch_failed')
  const addresses = localAllowed ? null : await resolvePublic(parsed.hostname, signal)

  if (appOwnsTransport()) {
    // An unresolvable name is fine here: behind a proxy only the proxy may be
    // able to resolve external hosts.
    // Plain http to localhost has no address check, so nothing is lost there.
    if (!localAllowed) warnUnpinned()
    const res = await fetch(url, { redirect: 'error', signal })
    if (!res.ok) throw new Error('jwks_fetch_failed')
    return readBoundedText(res, MAX_JWKS_BODY_BYTES)
  }
  if (!localAllowed && !addresses) throw new Error('jwks_fetch_failed')
  return pinnedGet(parsed, addresses, signal)
}

/**
 * Turn one JWK into a verification key, or `null` if it is not one we may use
 * for checking signatures.
 *
 * WHY the `use` / `key_ops` filter: IdPs publish encryption keys in the same
 * document. Accepting those would let whoever holds a decryption key (often a
 * different, less protected system) mint tokens.
 */
function toVerificationKey(jwk: Jwk): KeyObject | null {
  if (jwk.kty !== 'RSA' && jwk.kty !== 'EC') return null
  if (jwk.use !== undefined && jwk.use !== 'sig') return null
  if (jwk.key_ops !== undefined && !(Array.isArray(jwk.key_ops) && jwk.key_ops.includes('verify'))) return null
  // P-521 (521, not 512) is the curve JOSE uses for ES512.
  if (jwk.kty === 'EC' && jwk.crv !== 'P-256' && jwk.crv !== 'P-384' && jwk.crv !== 'P-521') return null
  let key: KeyObject
  try {
    key = createPublicKey({ key: jwk as never, format: 'jwk' })
  } catch {
    return null
  }
  if (jwk.kty === 'RSA' && (key.asymmetricKeyDetails?.modulusLength ?? 0) < MIN_RSA_BITS) return null
  if (typeof jwk.alg === 'string') declaredAlgs.set(key, jwk.alg)
  return key
}

async function doFetch(url: string, allowLocal: boolean): Promise<Keyset> {
  let body: unknown
  try {
    body = JSON.parse(await fetchText(url, allowLocal))
  } catch {
    throw new Error('jwks_fetch_failed')
  }

  const keys = body && typeof body === 'object' ? (body as { keys?: unknown }).keys : undefined
  // Reject pathological keysets outright rather than parsing the first N: a
  // huge `keys` array is itself the attack (CPU + cache bloat).
  if (!Array.isArray(keys) || keys.length === 0 || keys.length > MAX_JWKS_KEYS) {
    throw new Error('jwks_fetch_failed')
  }

  const out: Keyset = new Map()
  for (const jwk of keys as Array<Jwk | null>) {
    if (!jwk || typeof jwk !== 'object') continue
    if (typeof jwk.kid !== 'string' || jwk.kid.length === 0) continue
    // Skip individual bad keys rather than failing the whole keyset: an IdP
    // rolling a new (broken) key shouldn't blow up verification of tokens
    // signed with the still-valid old keys.
    const key = toVerificationKey(jwk)
    if (key) out.set(jwk.kid, key)
  }
  if (out.size === 0) throw new Error('jwks_fetch_failed')
  return out
}
