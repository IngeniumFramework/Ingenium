import type { KeyObject } from 'node:crypto'
import type { Buffer } from 'node:buffer'
import type { IngeniumContext } from 'ingenium'

/**
 * Supported JWT signing algorithms.
 *
 * - `HSxxx` — HMAC with the supplied shared secret.
 * - `RSxxx` — RSASSA-PKCS1-v1_5 with the supplied RSA public key (PEM / JWK / KeyObject).
 * - `PSxxx` — RSASSA-PSS (MGF1, salt length = digest length).
 * - `ESxxx` — ECDSA on P-256 / P-384 / P-521 (raw r||s, NOT DER — per the JWT spec).
 *
 * `alg: 'none'` is intentionally absent from this union and is hard-rejected
 * at the verifier — never accept unsigned tokens, even with an empty allowlist.
 */
export type JwtAlgorithm =
  | 'HS256' | 'HS384' | 'HS512'
  | 'RS256' | 'RS384' | 'RS512'
  | 'ES256' | 'ES384' | 'ES512'
  | 'PS256' | 'PS384' | 'PS512'

/** Decoded JWT header. The `alg` field is required by the spec. */
export interface JwtHeader {
  alg: string
  typ?: string
  kid?: string
  [k: string]: unknown
}

/**
 * A successfully verified JWT. `payload` carries the typed claims object,
 * `header` carries the decoded protected header, and `raw` is the compact
 * serialization (useful for passing the token on).
 *
 * `raw` is the string the client sent, minus padding on the signature. That
 * padding is the one part a client may add or leave out at will, so with it
 * the same token would come back as different strings. Even so, do not key a
 * revocation list on `raw`: an ECDSA token has a second valid signature that
 * any holder can compute. Use `payload.jti`.
 */
export interface JwtVerified<T = Record<string, unknown>> {
  header: JwtHeader
  payload: T
  raw: string
}

/** Internal — verifier failure mode. Public surface only ever sees `'Invalid token'`. */
export type JwtVerifyError =
  | { error: 'malformed' }
  | { error: 'unsupported_alg' }
  | { error: 'bad_signature' }
  | { error: 'expired' }
  | { error: 'missing_exp' }
  | { error: 'not_yet_valid' }
  | { error: 'too_old' }
  | { error: 'aud_mismatch' }
  | { error: 'iss_mismatch' }
  | { error: 'kid_unknown' }
  | { error: 'unsupported_crit' }
  | { error: 'weak_key' }
  | { error: 'jwks_fetch_failed' }

/**
 * A single signing/verification key. For HMAC algorithms (HSxxx) this is the
 * shared secret as a string; for asymmetric algorithms it's the PUBLIC key in
 * PEM (string / Buffer) or as a pre-built `KeyObject`.
 *
 * Wrapping with `{ kid, key }` enables header-based key selection — the
 * verifier picks the entry whose `kid` matches `header.kid`.
 */
export type JwtKey =
  | string
  | Buffer
  | KeyObject
  | { kid: string; key: string | Buffer | KeyObject }

/**
 * Resolve a per-request key. Receives the decoded JWT header so callers can
 * implement `kid`-based JWKS-style routing without parsing the token themselves.
 */
export type JwtSecretResolver<_T = Record<string, unknown>> = (
  header: JwtHeader,
) => JwtKey | Promise<JwtKey>

/** All ways `secret` can be supplied. */
export type JwtSecret<T = Record<string, unknown>> =
  | JwtKey
  | JwtKey[]
  | JwtSecretResolver<T>

/** Signature for pulling the raw compact-serialization out of the request. */
export type JwtTokenReader = (
  ctx: IngeniumContext,
) => string | undefined | Promise<string | undefined>

/** Optional structured logger for redacted verification diagnostics. */
export type JwtLogger = (event: { reason: string; alg?: string }) => void

export interface JwtOptions<T = Record<string, unknown>> {
  /**
   * Verification key material. Accepts:
   * - A single key (string secret, PEM, Buffer, or `KeyObject`).
   * - `{ kid, key }` for explicit key-id tagging.
   * - An array of any of the above (rotation / multi-key — the verifier
   *   picks by `kid` if present, else tries each in order).
   * - A function `(header) => key | Promise<key>` for fully custom routing.
   */
  secret: JwtSecret<T>
  /** Allowed signing algorithms. Default `['HS256']`. */
  algorithms?: readonly JwtAlgorithm[]
  /**
   * Required `aud` claim, never empty. Token's `aud` must match (or include)
   * one of these. Leave the key out to skip the check; an explicit `undefined`
   * throws, because it usually means an environment variable is missing.
   */
  audience?: string | readonly string[]
  /** Required `iss` claim. Same rules as `audience`. */
  issuer?: string | readonly string[]
  /** Reject tokens whose `iat` is older than N seconds. Finite and >= 0. */
  maxAgeSeconds?: number
  /** Leeway for `nbf` / `exp` checks, in seconds. Default `5`. Finite and >= 0. */
  clockSkewSeconds?: number
  /**
   * Require a numeric `exp` claim. Default `true`.
   *
   * Why default-on: a token that omits `exp` (or carries a non-numeric one)
   * would otherwise verify forever — a stolen token never stops working. We
   * refuse those by default and only relax it for callers who deliberately
   * issue non-expiring tokens (set this to `false`). Either way a present
   * `exp`/`nbf`/`iat` that is not a finite number is treated as malformed, not
   * silently skipped.
   */
  requireExp?: boolean
  /**
   * If `true` (default), missing tokens raise `IngeniumUnauthorizedError`.
   * If `false`, missing tokens just call `next()` with no `ctx.jwt`.
   */
  required?: boolean
  /**
   * Custom token reader. Default reads `Authorization: Bearer <token>`.
   * Return `undefined` to indicate "no token in this request".
   */
  getToken?: JwtTokenReader
  /**
   * Optional sink for redacted verification failure reasons. Useful for
   * observability without leaking the failure type to the wire (which would
   * be an oracle for attackers).
   */
  logger?: JwtLogger
  /**
   * Optional JWKS endpoint URL. When set, the middleware fetches the keys
   * from this URL on demand and looks them up by `header.kid`. Cached for
   * `jwksCacheMs` (default 10 minutes) per URL with a single in-flight
   * request coalesced across concurrent callers. A token whose `kid` is not
   * cached triggers a refetch (at most one per 30 seconds per URL), so key
   * rotation does not have to wait for the TTL.
   *
   * Must be `https:` and resolve to public addresses only. For an issuer on a
   * private network, pass a `secret` resolver function that loads the key.
   * Plain `http:` to `localhost`, `127.0.0.1` or `[::1]` also works, but in
   * production only with `allowInsecureLocalJwks`.
   */
  jwksUrl?: string
  /**
   * Accept a plain `http:` `jwksUrl` on localhost when `NODE_ENV` is
   * `'production'`. Default `false`. Meant for a sidecar that serves the keys
   * on the same machine.
   *
   * Risk: never combine this with a `jwksUrl` that a tenant or a request can
   * influence. Whoever picks the URL could then make this process send GET
   * requests to any service bound to localhost (admin endpoints, metrics,
   * databases with an HTTP interface). There is no TLS either, so any local
   * process that gets hold of the port decides which tokens are valid.
   */
  allowInsecureLocalJwks?: boolean
  /** JWKS cache TTL in milliseconds. Default `600_000` (10 minutes). */
  jwksCacheMs?: number
  /** Phantom — narrows `ctx.jwt.payload` for typed handlers. */
  _payload?: T
}
