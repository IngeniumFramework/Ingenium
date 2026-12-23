import { Buffer } from 'node:buffer'
import type { KeyObject } from 'node:crypto'
import { IngeniumError, IngeniumUnauthorizedError } from 'ingenium'
import type { IngeniumMiddleware, IngeniumContext } from 'ingenium'
import type {
  JwtAlgorithm,
  JwtHeader,
  JwtKey,
  JwtOptions,
  JwtSecret,
  JwtSecretResolver,
  JwtTokenReader,
  JwtVerified,
} from './types.ts'
import {
  MAX_TOKEN_LENGTH,
  assertDuration,
  assertExpectedClaim,
  isSymmetricKey,
  symmetricKeyLength,
  verifyJwt,
  type KidTaggedKey,
  type VerifyKeyMaterial,
} from './verify.ts'
import { declaredAlgOf, getJwks, getJwksForKid, isInsecureLocalUrl } from './jwks.ts'

const DEFAULT_ALGORITHMS: readonly JwtAlgorithm[] = ['HS256']
// When the caller wires up JWKS (always asymmetric) but doesn't pin an
// algorithm, defaulting to the HMAC `HS256` would be a footgun — fall back to
// the most common asymmetric default instead.
const DEFAULT_ASYMMETRIC_ALGORITHMS: readonly JwtAlgorithm[] = ['RS256']
const DEFAULT_JWKS_TTL_MS = 10 * 60 * 1000
/** RFC 7518 section 3.2: an HMAC key should be at least as long as the hash output. */
const MIN_HMAC_SECRET_BYTES = 32
const SUPPORTED: ReadonlySet<JwtAlgorithm> = new Set([
  'HS256', 'HS384', 'HS512',
  'RS256', 'RS384', 'RS512',
  'PS256', 'PS384', 'PS512',
  'ES256', 'ES384', 'ES512',
])

/**
 * 500 — the configured algorithm allowlist and the supplied key material are
 * from different families (an HMAC alg paired with an asymmetric PEM / public
 * key, or vice versa). Allowing this is the canonical algorithm-confusion
 * footgun: an attacker forges `HS256` tokens using the server's *public* key
 * as the HMAC secret. We refuse the configuration at construction time so the
 * mistake surfaces at boot, not as a silent auth bypass.
 */
export class IngeniumJwtKeyAlgMismatchError extends IngeniumError {
  constructor(message: string) {
    super(500, 'JWT_KEY_ALG_MISMATCH', message)
  }
}

/** True for the HMAC (symmetric) algorithm family. */
function isHmacAlg(alg: JwtAlgorithm): boolean {
  return alg === 'HS256' || alg === 'HS384' || alg === 'HS512'
}

/** Default token reader — `Authorization: Bearer <token>`. */
const defaultGetToken: JwtTokenReader = (ctx) => {
  const raw = ctx.headers['authorization']
  if (!raw) return undefined
  const value = Array.isArray(raw) ? raw[0] : raw
  if (!value) return undefined
  // Bearer scheme is case-insensitive per RFC 6750 §2.1.
  const space = value.indexOf(' ')
  if (space < 0) return undefined
  const scheme = value.slice(0, space)
  if (scheme.toLowerCase() !== 'bearer') return undefined
  const token = value.slice(space + 1).trim()
  return token.length > 0 ? token : undefined
}

/**
 * Bearer-token JWT verification middleware.
 *
 * Attaches the verified token at `ctx.jwt`. Callers should module-augment
 * `IngeniumContext` for typed access (the framework purposely doesn't ship a
 * baked-in `jwt` field — payload shape is application-specific).
 *
 * @example
 * ```ts
 * declare module 'ingenium' {
 *   interface IngeniumContext {
 *     jwt?: import('ingenium-auth').JwtVerified<{ sub: string; roles: string[] }>
 *   }
 * }
 *
 * import { ingenium } from 'ingenium'
 * import { jwtMiddleware } from 'ingenium-auth'
 * const app = ingenium()
 * // HMAC
 * app.use(jwtMiddleware({ secret: process.env.JWT_SECRET! }))
 * // RSA via JWKS (Auth0, Okta, Cognito, Clerk, Supabase, ...)
 * app.use(jwtMiddleware({
 *   secret: [],
 *   algorithms: ['RS256'],
 *   jwksUrl: 'https://example.auth0.com/.well-known/jwks.json',
 *   issuer: 'https://example.auth0.com/',
 *   audience: 'https://api.example.com',
 * }))
 * ```
 *
 * Security choices:
 * - Default leeway (`clockSkewSeconds`) is **5 seconds** — enough for typical
 *   multi-host clock drift, small enough that an expired token does not stay
 *   usable for long.
 * - HMAC signature comparison uses `crypto.timingSafeEqual` after an explicit
 *   length check inside {@link verifyJwt}; asymmetric verification uses
 *   `crypto.verify` (constant-time within OpenSSL).
 * - The algorithm allowlist is enforced at verify time. Even if an attacker
 *   crafts `alg: 'RS256'` and we have a matching JWKS key, verification fails
 *   unless `RS256` appears in `algorithms`. This is the canonical defence
 *   against algorithm-confusion attacks.
 * - `'none'` is rejected unconditionally, regardless of the allowlist.
 * - The wire-facing error is always `IngeniumUnauthorizedError('Invalid token')`
 *   regardless of which check failed (signature vs exp vs aud) — this avoids
 *   handing attackers an oracle. Detailed reasons go to `opts.logger` (or
 *   `process.emitWarning` if no logger is supplied).
 */
export function jwtMiddleware<T = Record<string, unknown>>(
  opts: JwtOptions<T>,
): IngeniumMiddleware {
  // ── Construction-time validation ─────────────────────────────────────────
  if (opts == null) {
    throw new Error('jwtMiddleware: options object is required')
  }
  // `secret` may be an empty array when the caller is leaning entirely on
  // `jwksUrl` for key material — treat that as a valid configuration.
  const hasJwks = typeof opts.jwksUrl === 'string' && opts.jwksUrl.length > 0
  if ((opts.secret as unknown) === undefined || opts.secret === null) {
    if (!hasJwks) {
      throw new Error('jwtMiddleware: `secret` (or `jwksUrl`) is required')
    }
  }
  if (Array.isArray(opts.secret) && opts.secret.length === 0 && !hasJwks) {
    throw new Error('jwtMiddleware: `secret` must not be an empty list unless `jwksUrl` is set')
  }

  // Algorithm defaulting is family-aware. The historical `HS256` default is
  // only safe for symmetric (string-secret) setups; when the caller leans on
  // JWKS (always asymmetric) without pinning an algorithm, defaulting to an
  // HMAC alg would silently invite the key-confusion bypass. In that case we
  // default to `RS256` instead so the families can never disagree by accident.
  const defaultAlgorithms = hasJwks ? DEFAULT_ASYMMETRIC_ALGORITHMS : DEFAULT_ALGORITHMS
  const algorithms = (opts.algorithms ?? defaultAlgorithms).slice() as JwtAlgorithm[]
  if (algorithms.length === 0) {
    throw new Error('jwtMiddleware: `algorithms` must contain at least one algorithm')
  }
  for (const alg of algorithms) {
    // 'none' is never permitted, even if a caller adds it to the allowlist.
    if ((alg as unknown as string) === 'none') {
      throw new Error('jwtMiddleware: `alg: "none"` is forbidden')
    }
    if (!SUPPORTED.has(alg)) {
      throw new Error(`jwtMiddleware: unsupported algorithm ${String(alg)}`)
    }
  }

  const required = opts.required ?? true
  const clockSkewSeconds = opts.clockSkewSeconds ?? 5
  const requireExp = opts.requireExp ?? true
  const jwksCacheMs = opts.jwksCacheMs ?? DEFAULT_JWKS_TTL_MS
  const jwksUrl = hasJwks ? opts.jwksUrl! : null
  // Strictly `true`: the string 'false' from an environment variable must not
  // switch this on.
  const allowLocalJwks = opts.allowInsecureLocalJwks === true
  if (jwksUrl !== null && !allowLocalJwks && process.env.NODE_ENV === 'production' && isInsecureLocalUrl(jwksUrl)) {
    // Not an error: the URL may belong to one tenant of many. Without a hint,
    // the operator of a sidecar sees nothing but 401s.
    warn(
      'jwtMiddleware: a plain http `jwksUrl` on localhost is refused in production, so its tokens ' +
        'will be rejected. Set `allowInsecureLocalJwks: true` if this is a sidecar you run.',
      'IngeniumJwksLocalWarning',
    )
  }
  const getToken = opts.getToken ?? defaultGetToken
  const logger = opts.logger ?? ((event) => {
    warn(`jwt verification failed: ${event.reason}`, 'IngeniumJwtWarning')
  })
  // Checked here as well as in verifyJwt so a bad value fails at boot rather
  // than on the first request.
  assertDuration('jwtMiddleware: `clockSkewSeconds`', clockSkewSeconds)
  assertDuration('jwtMiddleware: `jwksCacheMs`', jwksCacheMs)
  if (opts.maxAgeSeconds !== undefined) {
    assertDuration('jwtMiddleware: `maxAgeSeconds`', opts.maxAgeSeconds)
  }
  assertExpectedClaim('jwtMiddleware', opts, 'audience')
  assertExpectedClaim('jwtMiddleware', opts, 'issuer')

  const staticKeys = opts.secret != null && typeof opts.secret !== 'function'
    ? normaliseStaticKeys(opts.secret as JwtKey | JwtKey[])
    : []
  const keyResolver =
    typeof opts.secret === 'function'
      ? (opts.secret as JwtSecretResolver<T>)
      : null

  // ── Key/algorithm family confinement ─────────────────────────────────────
  // If the allowlist contains an HMAC alg, none of the STATIC key material may
  // be asymmetric (a PEM string/Buffer or a public/private KeyObject). Pairing
  // those is the algorithm-confusion bypass: an attacker forges `HS256` tokens
  // using the asymmetric *public* key as the HMAC secret. Refuse at boot.
  // (A function resolver / JWKS is checked per-request by the verifier, which
  // never runs HMAC against an asymmetric key.)
  if (algorithms.some(isHmacAlg)) {
    for (const k of staticKeys) {
      if (!isSymmetricKey(rawKeyOf(k))) {
        throw new IngeniumJwtKeyAlgMismatchError(
          'jwtMiddleware: an HMAC algorithm (HS256/384/512) was paired with an ' +
            'asymmetric key (PEM or public/private KeyObject). This enables an ' +
            'algorithm-confusion forgery — use an asymmetric algorithm (RS*/PS*/ES*) ' +
            'for asymmetric keys, or a raw shared secret for HMAC.',
        )
      }
    }
    if (staticKeys.some((k) => symmetricKeyLength(rawKeyOf(k)) < MIN_HMAC_SECRET_BYTES)) warnWeakSecret()
  }

  return async (ctx, next) => {
    const token: unknown = await getToken(ctx)
    if (!token) {
      if (required) {
        // Missing token IS allowed to leak (no secret material involved).
        throw new IngeniumUnauthorizedError('Missing token')
      }
      await next()
      return
    }

    // A custom reader may hand back whatever the client put in a JSON body.
    if (typeof token !== 'string') {
      logger({ reason: 'malformed' })
      throw new IngeniumUnauthorizedError('Invalid token')
    }

    // Build VerifyOptions without spreading undefined keys (exactOptionalPropertyTypes).
    const verifyOpts: Parameters<typeof verifyJwt>[2] = { algorithms, clockSkewSeconds, requireExp }
    if (opts.audience !== undefined) verifyOpts.audience = opts.audience
    if (opts.issuer !== undefined) verifyOpts.issuer = opts.issuer
    if (opts.maxAgeSeconds !== undefined) verifyOpts.maxAgeSeconds = opts.maxAgeSeconds

    // Peek the header so resolvers / JWKS can route by `kid`. A token that no
    // key could make valid goes straight to the verifier for its canonical
    // error: junk must not cost a resolver call or an IdP request.
    const peeked = peekHeader(token)
    if (
      !peeked ||
      !algorithms.includes(peeked.alg as JwtAlgorithm) ||
      (peeked.kid !== undefined && typeof peeked.kid !== 'string')
    ) {
      const rejected = verifyJwt<T>(token, [], verifyOpts)
      logger({ reason: 'error' in rejected ? rejected.error : 'malformed' })
      throw new IngeniumUnauthorizedError('Invalid token')
    }

    // Build the candidate key list for this request.
    let keys: (VerifyKeyMaterial | KidTaggedKey)[]
    try {
      keys = await collectKeys({
        peeked,
        staticKeys,
        keyResolver,
        jwksUrl,
        jwksCacheMs,
        allowLocalJwks,
      })
    } catch (err) {
      if (err instanceof IngeniumUnauthorizedError) throw err
      const reason = err instanceof Error ? err.message : 'key_resolution_failed'
      logger({ reason })
      throw new IngeniumUnauthorizedError('Invalid token')
    }

    if (keys.length === 0) {
      logger({ reason: 'no_keys_available' })
      throw new IngeniumUnauthorizedError('Invalid token')
    }

    const result = verifyJwt<T>(token, keys, verifyOpts)

    if ('error' in result) {
      logger({ reason: result.error })
      throw new IngeniumUnauthorizedError('Invalid token')
    }

    ;(ctx as IngeniumContext & { jwt?: JwtVerified<T> }).jwt = result
    await next()
  }
}

/**
 * Normalise the static `secret` option to a flat array of either raw key
 * material or kid-tagged entries that `verifyJwt` understands.
 *
 * Accepts string / Buffer / KeyObject and the `{ kid, key }` wrapper.
 */
function normaliseStaticKeys(secret: JwtKey | JwtKey[]): (VerifyKeyMaterial | KidTaggedKey)[] {
  const list = Array.isArray(secret) ? secret : [secret]
  if (list.length === 0) {
    // An empty literal array IS allowed when paired with jwksUrl; the
    // top-level construction-time check already validated that constraint.
    return []
  }
  const out: (VerifyKeyMaterial | KidTaggedKey)[] = []
  for (const k of list) {
    out.push(coerceJwtKey(k))
  }
  return out
}

function coerceJwtKey(k: JwtKey): VerifyKeyMaterial | KidTaggedKey {
  if (typeof k === 'string' || Buffer.isBuffer(k) || isKeyObject(k)) {
    assertNotEmpty(k)
    return k
  }
  if (typeof k === 'object' && k !== null && 'kid' in k && 'key' in k) {
    if (typeof k.kid !== 'string' || k.kid.length === 0) {
      throw new Error('jwtMiddleware: keyed entry requires a non-empty `kid`')
    }
    const key = k.key
    if (typeof key === 'string' || Buffer.isBuffer(key) || isKeyObject(key)) {
      assertNotEmpty(key)
      return { kid: k.kid, key }
    }
  }
  throw new Error('jwtMiddleware: invalid `secret` entry, expected string, Buffer, KeyObject, or { kid, key }')
}

/** Unwrap a `{ kid, key }` entry. */
function rawKeyOf(entry: VerifyKeyMaterial | KidTaggedKey): VerifyKeyMaterial {
  return typeof entry === 'object' && !Buffer.isBuffer(entry) && 'key' in entry
    ? (entry as KidTaggedKey).key
    : (entry as VerifyKeyMaterial)
}

/**
 * Refuse an empty secret of any type. An unset env var that ends up as
 * `Buffer.from('')` would otherwise accept tokens anyone can sign with "".
 */
function assertNotEmpty(key: VerifyKeyMaterial): void {
  if (isSymmetricKey(key) && symmetricKeyLength(key) === 0) {
    throw new Error('jwtMiddleware: secret must not be empty')
  }
}

/** `process.emitWarning` can throw in worker runtimes; a diagnostic must not change the response. */
function warn(message: string, type: string): void {
  try {
    process.emitWarning(message, type)
  } catch {
    // Nothing useful to do.
  }
}

let weakSecretWarned = false

/**
 * A warning rather than an error: short secrets can be brute-forced offline
 * from a single token, but refusing them would take existing apps down.
 */
function warnWeakSecret(): void {
  if (weakSecretWarned) return
  weakSecretWarned = true
  warn(
    `jwtMiddleware: an HMAC secret is shorter than ${MIN_HMAC_SECRET_BYTES} bytes and can be ` +
      'brute-forced from a captured token. Use at least 32 random bytes.',
    'IngeniumJwtWeakSecretWarning',
  )
}

function isKeyObject(v: unknown): v is KeyObject {
  // Avoid a hard import-time check; KeyObjects from node:crypto carry a
  // distinctive `asymmetricKeyType` getter or `type` property of
  // 'public' | 'private' | 'secret'.
  if (typeof v !== 'object' || v === null) return false
  const t = (v as { type?: unknown }).type
  return t === 'public' || t === 'private' || t === 'secret'
}

interface CollectKeysCtx<T> {
  peeked: JwtHeader
  staticKeys: (VerifyKeyMaterial | KidTaggedKey)[]
  keyResolver: JwtSecretResolver<T> | null
  jwksUrl: string | null
  jwksCacheMs: number
  allowLocalJwks: boolean
}

async function collectKeys<T>(ctx: CollectKeysCtx<T>): Promise<(VerifyKeyMaterial | KidTaggedKey)[]> {
  const out: (VerifyKeyMaterial | KidTaggedKey)[] = ctx.staticKeys.slice()

  if (ctx.keyResolver) {
    const resolved = await ctx.keyResolver(ctx.peeked)
    if (resolved == null) {
      throw new Error('secret_resolver_returned_empty')
    }
    if (typeof resolved === 'string') {
      if (resolved.length === 0) throw new Error('secret_resolver_returned_empty')
      out.push(resolved)
    } else {
      out.push(coerceJwtKey(resolved as JwtKey))
    }
  }

  if (ctx.jwksUrl) {
    const { kid, alg } = ctx.peeked
    // A bare "jwks_fetch_failed" reaches the logger if this throws: enough for
    // ops, with no upstream detail in it.
    const jwks = kid
      ? await getJwksForKid(ctx.jwksUrl, ctx.jwksCacheMs, ctx.allowLocalJwks, kid)
      : await getJwks(ctx.jwksUrl, ctx.jwksCacheMs, ctx.allowLocalJwks)
    // No `kid` on the token: every key in the set is a candidate.
    for (const [id, key] of jwks) {
      if (kid && id !== kid) continue
      // RFC 8725 section 3.1: a key published for one algorithm must not be
      // used with another.
      const declared = declaredAlgOf(key)
      if (declared !== undefined && declared !== alg) continue
      out.push({ kid: id, key })
    }
  }

  return out
}

/** Best-effort header peek for resolver routing. Returns null on malformed tokens. */
function peekHeader(token: string): JwtHeader | null {
  if (token.length > MAX_TOKEN_LENGTH) return null
  const dot = token.indexOf('.')
  if (dot <= 0) return null
  try {
    const buf = Buffer.from(token.slice(0, dot), 'base64url')
    if (buf.length === 0) return null
    const parsed = JSON.parse(buf.toString('utf8')) as unknown
    if (parsed === null || typeof parsed !== 'object') return null
    return parsed as JwtHeader
  } catch {
    return null
  }
}

// Backwards-compat re-exports for downstream code that imported these names.
export type { JwtSecret, JwtSecretResolver }
