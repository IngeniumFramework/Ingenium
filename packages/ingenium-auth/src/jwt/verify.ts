import {
  constants as cryptoConstants,
  createHmac,
  createPublicKey,
  verify as cryptoVerify,
  timingSafeEqual,
  type KeyObject,
} from 'node:crypto'
import { Buffer } from 'node:buffer'
import type {
  JwtAlgorithm,
  JwtHeader,
  JwtVerified,
  JwtVerifyError,
} from './types.ts'

/**
 * Per-algorithm wire descriptor.
 *
 * `family` selects the verifier branch; the digest / openssl-name fields are
 * only consulted by the matching family.
 */
interface AlgSpec {
  family: 'hmac' | 'rsa' | 'rsa-pss' | 'ecdsa'
  /** node:crypto digest name (`sha256`, `sha384`, `sha512`). HMAC + asymmetric both use it. */
  digest: string
  /** Expected raw signature length for ECDSA (r||s, two equal-sized halves). */
  ecSigLen?: number
  /** OpenSSL name of the only curve RFC 7518 allows for this alg. */
  curve?: string
}

const ALG_SPEC: Readonly<Record<JwtAlgorithm, AlgSpec>> = {
  HS256: { family: 'hmac', digest: 'sha256' },
  HS384: { family: 'hmac', digest: 'sha384' },
  HS512: { family: 'hmac', digest: 'sha512' },
  RS256: { family: 'rsa', digest: 'sha256' },
  RS384: { family: 'rsa', digest: 'sha384' },
  RS512: { family: 'rsa', digest: 'sha512' },
  PS256: { family: 'rsa-pss', digest: 'sha256' },
  PS384: { family: 'rsa-pss', digest: 'sha384' },
  PS512: { family: 'rsa-pss', digest: 'sha512' },
  // ECDSA: r||s lengths come from the curve order — 32B for P-256,
  // 48B for P-384, 66B for P-521 (the curve is 521 bits, padded to 528 = 66B).
  ES256: { family: 'ecdsa', digest: 'sha256', ecSigLen: 64, curve: 'prime256v1' },
  ES384: { family: 'ecdsa', digest: 'sha384', ecSigLen: 96, curve: 'secp384r1' },
  ES512: { family: 'ecdsa', digest: 'sha512', ecSigLen: 132, curve: 'secp521r1' },
}

/**
 * Longest compact token we will look at. Everything before the signature check
 * (base64, JSON.parse, hashing) runs on attacker-controlled input, and a custom
 * `getToken` can read from a request body, where no header-size limit applies.
 */
export const MAX_TOKEN_LENGTH = 64 * 1024

/**
 * One base64url segment. `Buffer.from` silently skips every other character,
 * so without this many different strings would decode to the same valid token.
 * Trailing padding is tolerated because some issuers (AWS ALB) emit it.
 *
 * On the header and the payload that is all there is to check: both are signed
 * as written, padding included, so nobody but the issuer can respell them. The
 * signature segment is not covered by anything and gets a stricter check, see
 * {@link verifyJwt}.
 */
const SEGMENT_RE = /^[A-Za-z0-9_-]+={0,2}$/

/** RFC 7518 section 3.3 floor for RS* and PS* keys. */
const MIN_RSA_BITS = 2048

/**
 * A verification key as supplied by the caller (post-resolution).
 * - `string` / `Buffer` for HMAC secrets and PEM blobs.
 * - `KeyObject` for pre-built node:crypto keys (and JWKS-derived keys).
 */
export type VerifyKeyMaterial = string | Buffer | KeyObject

/** Optional kid-tagged variant — what middleware passes after kid resolution. */
export interface KidTaggedKey {
  kid?: string
  key: VerifyKeyMaterial
}

/** Options accepted by {@link verifyJwt}. Mirrors the relevant subset of `JwtOptions`. */
export interface VerifyOptions {
  algorithms: readonly JwtAlgorithm[]
  audience?: string | readonly string[]
  issuer?: string | readonly string[]
  maxAgeSeconds?: number
  clockSkewSeconds?: number
  /**
   * Require a finite numeric `exp`. Default `true` — a token without an
   * expiry would otherwise verify forever (see middleware `requireExp`).
   */
  requireExp?: boolean
  /** Override "now" for deterministic tests. Returns seconds since epoch. */
  nowSeconds?: () => number
}

/**
 * Decode a base64url-encoded JSON segment. Returns `null` on malformed input
 * (so callers can fold it into the generic `'malformed'` failure mode).
 */
function decodeJsonSegment<T = unknown>(segment: string): T | null {
  if (!segment) return null
  try {
    const buf = Buffer.from(segment, 'base64url')
    if (buf.length === 0) return null
    const parsed = JSON.parse(buf.toString('utf8')) as unknown
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    return parsed as T
  } catch {
    return null
  }
}

/**
 * Does this key material belong to the symmetric (HMAC) family?
 *
 * This is the load-bearing guard against the classic algorithm-confusion
 * attack: a server configured for an asymmetric alg but tricked into running
 * HMAC verifies the forgery with the PUBLIC key as the shared secret. A PEM
 * (or any asymmetric `KeyObject`) is therefore NEVER eligible as an HMAC key.
 * Only a raw string/Buffer secret, or a `secret`-type `KeyObject`, qualifies.
 */
export function isSymmetricKey(key: VerifyKeyMaterial): boolean {
  if (typeof key === 'string') return !looksLikePem(key)
  if (Buffer.isBuffer(key)) return !looksLikePem(key.toString('latin1')) && !isDerPublicKey(key)
  // KeyObject: only the 'secret' type is HMAC-eligible; 'public'/'private' are not.
  return (key as KeyObject).type === 'secret'
}

/**
 * A PEM-armored blob is asymmetric key material, never an HMAC secret. The
 * armor line may sit anywhere: OpenSSL tools print text above it and its parser
 * skips that text, so anchoring to the start would miss real public keys.
 */
function looksLikePem(s: string): boolean {
  return s.includes('-----BEGIN ')
}

/** Binary (DER) public keys carry no armor line; the only way to tell is to parse. */
function isDerPublicKey(key: Buffer): boolean {
  if (key[0] !== 0x30) return false // every DER key starts with a SEQUENCE tag
  try {
    createPublicKey({ key, format: 'der', type: 'spki' })
    return true
  } catch {
    return false
  }
}

/** Byte length of an HMAC-eligible key. Zero means "no secret at all". */
export function symmetricKeyLength(key: VerifyKeyMaterial): number {
  if (typeof key === 'string') return Buffer.byteLength(key)
  return Buffer.isBuffer(key) ? key.length : (key.symmetricKeySize ?? 0)
}

/**
 * Constant-time HMAC verification.
 *
 * `timingSafeEqual` requires equal-length buffers — feeding mismatched lengths
 * would itself leak length info via the throw. So we compare `signingInput`'s
 * computed signature against the supplied one only after the explicit length
 * check; both branches return `false` in O(constant) time relative to the
 * caller's view (the throw path never executes).
 *
 * The caller MUST have already established via {@link isSymmetricKey} that
 * `secret` is HMAC-eligible — a public/private `KeyObject` would throw inside
 * `export({format:'buffer'})`, and a PEM string would be silently (and
 * dangerously) used as a shared secret. This function additionally try/catches
 * so a mis-typed key degrades to `false` (bad_signature) rather than a 500.
 */
function hmacVerifies(
  digest: string,
  secret: VerifyKeyMaterial,
  signingInput: string,
  sig: Buffer,
): boolean {
  try {
    // An empty secret verifies anything an attacker signs with "".
    if (symmetricKeyLength(secret) === 0) return false
    // HMAC accepts string or Buffer; a 'secret' KeyObject exports to a buffer.
    const secretInput: string | Buffer =
      typeof secret === 'string' || Buffer.isBuffer(secret)
        ? secret
        : secret.export({ format: 'buffer' } as never)
    const expected = createHmac(digest, secretInput).update(signingInput).digest()
    if (sig.length !== expected.length) return false
    return timingSafeEqual(sig, expected)
  } catch {
    return false
  }
}

/**
 * Asymmetric verification via OpenSSL. The key may be a PEM (string/Buffer)
 * or a pre-built `KeyObject`; we normalise via `createPublicKey` once. RSA
 * algorithms (RSxxx) use PKCS1-v1_5; PS* uses PSS (with MGF1 + salt = digest);
 * ECDSA decodes from raw r||s (per JOSE) rather than DER.
 *
 * `crypto.verify` from OpenSSL is constant-time relative to the key — we
 * don't add an extra timing shield ourselves.
 */
function asymmetricVerifies(
  spec: AlgSpec,
  keyMaterial: VerifyKeyMaterial,
  signingInput: string,
  sig: Buffer,
): boolean | 'weak_key' {
  let key: KeyObject
  try {
    key =
      typeof keyMaterial === 'string' || Buffer.isBuffer(keyMaterial)
        ? createPublicKey(keyMaterial)
        : keyMaterial
  } catch {
    return false
  }

  // Bind the alg to the key TYPE. OpenSSL picks the scheme from the key, so
  // without this an `RS256` header checked against an EC key is verified as
  // ECDSA, i.e. under an algorithm the allowlist never named.
  const type = key.asymmetricKeyType
  const details = key.asymmetricKeyDetails
  if (spec.family === 'ecdsa') {
    if (type !== 'ec' || details?.namedCurve !== spec.curve) return false
  } else {
    if (type !== 'rsa' && !(type === 'rsa-pss' && spec.family === 'rsa-pss')) return false
    if ((details?.modulusLength ?? 0) < MIN_RSA_BITS) return 'weak_key'
  }

  // ECDSA: spec mandates raw r||s (concatenation of two fixed-length integers).
  // node:crypto's default DSA encoding is DER; we have to set 'ieee-p1363' to
  // get the JOSE wire format. Length-check up front so a malformed sig never
  // hits openssl with garbage.
  if (spec.family === 'ecdsa') {
    if (typeof spec.ecSigLen === 'number' && sig.length !== spec.ecSigLen) return false
    try {
      return cryptoVerify(spec.digest, Buffer.from(signingInput, 'utf8'), {
        key,
        dsaEncoding: 'ieee-p1363',
      }, sig)
    } catch {
      return false
    }
  }

  if (spec.family === 'rsa-pss') {
    try {
      return cryptoVerify(spec.digest, Buffer.from(signingInput, 'utf8'), {
        key,
        padding: cryptoConstants.RSA_PKCS1_PSS_PADDING,
        // RFC 7518 §3.5: salt length equals the digest output length.
        saltLength: cryptoConstants.RSA_PSS_SALTLEN_DIGEST,
      }, sig)
    } catch {
      return false
    }
  }

  // Plain RSA-PKCS1-v1_5.
  try {
    return cryptoVerify(spec.digest, Buffer.from(signingInput, 'utf8'), key, sig)
  } catch {
    return false
  }
}

/**
 * A JWT temporal claim (`exp`/`nbf`/`iat`) is only meaningful as a finite
 * number of seconds. `NaN`/`Infinity` would defeat the `<=` comparisons, so
 * they're rejected the same as a missing claim.
 */
function isFiniteNumber(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v)
}

/**
 * An expected claim that is present but unusable (null, empty, wrong type)
 * would either crash or reject every token.
 *
 * An explicit `undefined` counts as unusable too: `audience: process.env.X`
 * with the variable unset would otherwise turn the check off without a trace,
 * and tokens the issuer minted for other services would be accepted. Leaving
 * the key out is how a caller says "don't check".
 */
export function assertExpectedClaim(
  caller: string,
  opts: object,
  name: 'audience' | 'issuer',
): void {
  if (!(name in opts)) return
  const value = (opts as Record<string, unknown>)[name]
  if (value === undefined) {
    throw new Error(
      `${caller}: \`${name}\` is set to undefined, which would skip the check. ` +
        'Is an environment variable missing? Omit the option to skip it on purpose.',
    )
  }
  const list: unknown[] = Array.isArray(value) ? value : [value]
  if (list.length === 0 || list.some((v) => typeof v !== 'string' || v.length === 0)) {
    throw new Error(`${caller}: \`${name}\` must be a non-empty string or a list of them`)
  }
}

/**
 * Throw unless `value` is a finite, non-negative number.
 *
 * WHY throw instead of coercing: comparisons with NaN are always false, so a
 * NaN leeway (say, from `Number(process.env.SKEW)`) would accept every expired
 * token. A string would concatenate in `now + skew` and disable `nbf`.
 */
export function assertDuration(name: string, value: unknown): void {
  if (!isFiniteNumber(value) || value < 0) {
    throw new RangeError(`${name} must be a finite number >= 0`)
  }
}

/** Allowed claim resolution — both single value and array forms are common in spec. */
function audienceMatches(claim: unknown, expected: string | readonly string[]): boolean {
  const wanted = typeof expected === 'string' ? [expected] : expected
  if (typeof claim === 'string') return wanted.includes(claim)
  if (Array.isArray(claim)) {
    for (const c of claim) {
      if (typeof c === 'string' && wanted.includes(c)) return true
    }
  }
  return false
}

function issuerMatches(claim: unknown, expected: string | readonly string[]): boolean {
  if (typeof claim !== 'string') return false
  return typeof expected === 'string' ? expected === claim : expected.includes(claim)
}

/**
 * Pure JWT verifier. No I/O, no logging — returns either a `JwtVerified` or
 * a tagged failure object. The middleware layer is responsible for collapsing
 * every failure into the same `IngeniumUnauthorizedError('Invalid token')` so
 * the wire never reveals which check tripped.
 *
 * `keys` is a flat array because key-resolution (rotation, kid-lookup, JWKS)
 * is the caller's responsibility; this function just tries them in order.
 * Each entry may carry an optional `kid` — when present AND `header.kid` is
 * set, only matching entries are considered. Without a `header.kid`, every
 * entry is tried.
 *
 * `alg: 'none'` is rejected unconditionally, even if for some reason the
 * allowlist were extended to include it. Defence in depth.
 *
 * Do not use `raw` as the key of a revocation list. For HMAC and RSA tokens it
 * is unique per token: padding is the only freedom in the spelling, and `raw`
 * comes back without it. An ECDSA signature `(r, s)` however has a twin
 * `(r, n - s)` that anyone holding the token can compute and that verifies just
 * as well. Rejecting one of the two is not an option, because signers do not
 * normalize `s` and half of all honest tokens would fail. Key on the `jti`
 * claim, or on a hash of everything before the last dot.
 */
export function verifyJwt<T = Record<string, unknown>>(
  token: string,
  keys: readonly (VerifyKeyMaterial | KidTaggedKey)[],
  opts: VerifyOptions,
): JwtVerified<T> | JwtVerifyError {
  // Misconfiguration, not a bad token: surface it instead of failing open.
  const skew = opts.clockSkewSeconds ?? 5
  assertDuration('clockSkewSeconds', skew)
  if (opts.maxAgeSeconds !== undefined) assertDuration('maxAgeSeconds', opts.maxAgeSeconds)
  assertExpectedClaim('verifyJwt', opts, 'audience')
  assertExpectedClaim('verifyJwt', opts, 'issuer')

  if (typeof token !== 'string' || token.length === 0 || token.length > MAX_TOKEN_LENGTH) {
    return { error: 'malformed' }
  }

  // Compact serialization: header.payload.signature
  const firstDot = token.indexOf('.')
  if (firstDot <= 0) return { error: 'malformed' }
  const secondDot = token.indexOf('.', firstDot + 1)
  if (secondDot <= firstDot + 1) return { error: 'malformed' }
  if (token.indexOf('.', secondDot + 1) !== -1) return { error: 'malformed' }
  // The signature segment may legally be empty only for 'alg: none', which
  // we reject anyway. Treat empty as malformed.
  if (secondDot === token.length - 1) return { error: 'malformed' }

  const headerB64 = token.slice(0, firstDot)
  const payloadB64 = token.slice(firstDot + 1, secondDot)
  const sigB64 = token.slice(secondDot + 1)

  if (!SEGMENT_RE.test(headerB64) || !SEGMENT_RE.test(payloadB64) || !SEGMENT_RE.test(sigB64)) {
    return { error: 'malformed' }
  }

  const header = decodeJsonSegment<JwtHeader>(headerB64)
  if (!header || typeof header.alg !== 'string') return { error: 'malformed' }
  // A `kid` of another type must not quietly become "no kid, try every key".
  if (header.kid !== undefined && typeof header.kid !== 'string') return { error: 'malformed' }

  // Hard-reject 'none' BEFORE the allowlist check — even if a buggy caller
  // somehow lets it through. This is the canonical JWT-library footgun.
  if (header.alg === 'none' || header.alg.toLowerCase() === 'none') {
    return { error: 'unsupported_alg' }
  }

  const alg = header.alg as JwtAlgorithm
  if (!opts.algorithms.includes(alg)) return { error: 'unsupported_alg' }
  const spec = ALG_SPEC[alg]
  if (!spec) return { error: 'unsupported_alg' }

  // RFC 7515 section 4.1.11: `crit` lists extensions the recipient MUST
  // understand. We implement none, so its presence alone means "reject".
  if ('crit' in header) return { error: 'unsupported_crit' }

  const payload = decodeJsonSegment<T & Record<string, unknown>>(payloadB64)
  if (!payload) return { error: 'malformed' }

  const signingInput = `${headerB64}.${payloadB64}`

  // Decode signature once.
  let sig: Buffer
  try {
    sig = Buffer.from(sigB64, 'base64url')
  } catch {
    return { error: 'malformed' }
  }
  if (sig.length === 0) return { error: 'malformed' }
  // Nothing signs the spelling of the signature itself, so pin it down here or
  // one token verifies under several strings and a list of seen or revoked
  // tokens misses the respelled ones. Two freedoms exist. Padding: accepted
  // (see SEGMENT_RE) but only in the one amount that completes the length, and
  // left out of `raw` below. And the last character, whose spare bits decoding
  // ignores: up to 16 spellings, of which only the canonical one passes.
  let sigCanonical = sigB64
  while (sigCanonical.endsWith('=')) sigCanonical = sigCanonical.slice(0, -1)
  const padding = sigB64.length - sigCanonical.length
  if (padding !== 0 && padding !== (4 - (sigCanonical.length % 4)) % 4) return { error: 'malformed' }
  if (sig.toString('base64url') !== sigCanonical) return { error: 'malformed' }

  // Filter keys by kid when both sides advertise one. This both narrows the
  // candidate set (perf) and is required for JWKS — the resolver may have
  // returned the entire keyset.
  const headerKid = header.kid ?? null
  const candidates = selectCandidates(keys, headerKid)
  if (candidates.length === 0) {
    // If the caller supplied kid-tagged keys but none matched, we know
    // nothing will verify — surface this as a distinct (internal) reason
    // so the logger can be precise. The wire still gets 'Invalid token'.
    return { error: headerKid ? 'kid_unknown' : 'bad_signature' }
  }

  let signatureOk = false
  let sawWeakKey = false
  for (const candidate of candidates) {
    // Bind the algorithm family to the key family. An HMAC alg must never be
    // attempted against an asymmetric key (the algorithm-confusion / key-as-
    // secret forgery), and an asymmetric alg must never run against a raw
    // symmetric secret. A mismatched candidate is simply skipped — if NONE of
    // the supplied keys are family-compatible we fall through to bad_signature.
    const candidateIsSymmetric = isSymmetricKey(candidate)
    if (spec.family === 'hmac') {
      if (!candidateIsSymmetric) continue
      if (hmacVerifies(spec.digest, candidate, signingInput, sig)) {
        signatureOk = true
        break
      }
    } else {
      if (candidateIsSymmetric) continue
      const verdict = asymmetricVerifies(spec, candidate, signingInput, sig)
      if (verdict === true) {
        signatureOk = true
        break
      }
      if (verdict === 'weak_key') sawWeakKey = true
    }
  }
  if (!signatureOk) return { error: sawWeakKey ? 'weak_key' : 'bad_signature' }

  // Temporal claims.
  const now = (opts.nowSeconds ?? (() => Math.floor(Date.now() / 1000)))()
  const claims = payload as Record<string, unknown>

  // A present-but-non-numeric temporal claim is an attempt to slip past the
  // numeric checks below (e.g. `exp: "9999999999"` as a string). Treat any
  // such claim as malformed rather than silently skipping the comparison.
  if ('exp' in claims && !isFiniteNumber(claims.exp)) return { error: 'malformed' }
  if ('nbf' in claims && !isFiniteNumber(claims.nbf)) return { error: 'malformed' }
  if ('iat' in claims && !isFiniteNumber(claims.iat)) return { error: 'malformed' }

  const requireExp = opts.requireExp ?? true
  if (isFiniteNumber(claims.exp)) {
    if (claims.exp <= now - skew) return { error: 'expired' }
  } else if (requireExp) {
    // No usable expiry — refuse rather than accept a non-expiring token.
    return { error: 'missing_exp' }
  }
  if (isFiniteNumber(claims.nbf)) {
    if (claims.nbf > now + skew) return { error: 'not_yet_valid' }
  }
  if (typeof opts.maxAgeSeconds === 'number') {
    if (!isFiniteNumber(claims.iat)) return { error: 'too_old' }
    // A future-dated `iat` would otherwise sail past the freshness ceiling
    // (`iat + maxAge` stays far above `now`), making the max-age window
    // effectively unbounded. Reject `iat` beyond the clock-skew tolerance.
    if (claims.iat > now + skew) return { error: 'too_old' }
    if (claims.iat + opts.maxAgeSeconds <= now - skew) return { error: 'too_old' }
  }
  if (opts.audience !== undefined) {
    if (!audienceMatches(claims.aud, opts.audience)) return { error: 'aud_mismatch' }
  }
  if (opts.issuer !== undefined) {
    if (!issuerMatches(claims.iss, opts.issuer)) return { error: 'iss_mismatch' }
  }

  return { header, payload, raw: padding === 0 ? token : `${signingInput}.${sigCanonical}` }
}

/**
 * Reduce the supplied key array to the set worth trying:
 * - If `header.kid` is set, prefer entries whose `kid` matches. If at least
 *   one tagged key matches, ONLY those are tried (no fallback to untagged
 *   keys — an attacker shouldn't be able to coerce a kid-tagged JWKS into
 *   trying an unrelated rotation key).
 * - If `header.kid` is set but no tagged key matches, AND the array contains
 *   untagged keys, try the untagged ones (legacy / single-key callers).
 * - If `header.kid` is absent, try every entry's `key`.
 */
function selectCandidates(
  keys: readonly (VerifyKeyMaterial | KidTaggedKey)[],
  headerKid: string | null,
): VerifyKeyMaterial[] {
  if (headerKid) {
    const matched: VerifyKeyMaterial[] = []
    let sawAnyTagged = false
    const untagged: VerifyKeyMaterial[] = []
    for (const k of keys) {
      if (isKidTagged(k)) {
        sawAnyTagged = true
        if (k.kid === headerKid) matched.push(k.key)
      } else {
        untagged.push(k)
      }
    }
    if (matched.length > 0) return matched
    // No tag match — fall back to untagged only when nothing was tagged at
    // all (caller didn't intend kid routing). If they tagged some but the
    // header.kid matches none, refuse.
    if (sawAnyTagged) return []
    return untagged
  }

  const out: VerifyKeyMaterial[] = []
  for (const k of keys) {
    if (isKidTagged(k)) out.push(k.key)
    else out.push(k)
  }
  return out
}

function isKidTagged(k: VerifyKeyMaterial | KidTaggedKey): k is KidTaggedKey {
  return (
    typeof k === 'object' &&
    k !== null &&
    !Buffer.isBuffer(k) &&
    'key' in (k as object) &&
    'kid' in (k as object)
  )
}

/** Internal helper — exported for tests that want a stable digest map. */
export function digestFor(alg: JwtAlgorithm): string {
  return ALG_SPEC[alg].digest
}

/** Internal helper — surface the alg family for tests / introspection. */
export function familyFor(alg: JwtAlgorithm): AlgSpec['family'] {
  return ALG_SPEC[alg].family
}
