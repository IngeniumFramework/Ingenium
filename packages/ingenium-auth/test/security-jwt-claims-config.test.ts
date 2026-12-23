import { afterEach, describe, expect, it, vi } from 'vitest'
import { Buffer } from 'node:buffer'
import {
  createHmac,
  createSecretKey,
  createSign,
  generateKeyPairSync,
  type KeyObject,
} from 'node:crypto'
import { IngeniumContext, IngeniumUnauthorizedError } from 'ingenium'
import { jwtMiddleware, verifyJwt, type JwtAlgorithm, type JwtOptions } from '../src/index.ts'

const SECRET = 'a-shared-secret-of-at-least-32-bytes!!'
const NOW = 1_700_000_000
const at = { nowSeconds: () => NOW }

const b64 = (v: unknown): string =>
  Buffer.from(typeof v === 'string' ? v : JSON.stringify(v)).toString('base64url')

function hs256(
  payload: unknown,
  secret: string | Buffer = SECRET,
  header: Record<string, unknown> = {},
): string {
  const input = `${b64({ alg: 'HS256', typ: 'JWT', ...header })}.${b64(payload)}`
  return `${input}.${createHmac('sha256', secret).update(input).digest('base64url')}`
}

const errorOf = (r: ReturnType<typeof verifyJwt>): string | null => ('error' in r ? r.error : null)

function ctxWith(token: string): IngeniumContext {
  const c = new IngeniumContext()
  c.headers = { authorization: `Bearer ${token}` }
  return c
}

const live = (): number => Math.floor(Date.now() / 1000) + 60

afterEach(() => {
  vi.restoreAllMocks()
})

describe('numeric options never fail open', () => {
  const expired = hs256({ exp: NOW - 1_000_000 })

  it.each([NaN, Infinity, -1, '5' as unknown as number])(
    'verifyJwt refuses clockSkewSeconds=%s instead of accepting an expired token',
    (clockSkewSeconds) => {
      expect(() =>
        verifyJwt(expired, [SECRET], { algorithms: ['HS256'], clockSkewSeconds, ...at }),
      ).toThrow(/clockSkewSeconds/)
    },
  )

  it.each([NaN, Infinity, -1, '60' as unknown as number])(
    'verifyJwt refuses maxAgeSeconds=%s instead of skipping the freshness check',
    (maxAgeSeconds) => {
      const stale = hs256({ exp: NOW + 100, iat: NOW - 1_000_000 })
      expect(() =>
        verifyJwt(stale, [SECRET], { algorithms: ['HS256'], maxAgeSeconds, ...at }),
      ).toThrow(/maxAgeSeconds/)
    },
  )

  it.each([
    [{ clockSkewSeconds: NaN }, /clockSkewSeconds/],
    [{ clockSkewSeconds: -5 }, /clockSkewSeconds/],
    [{ maxAgeSeconds: NaN }, /maxAgeSeconds/],
    [{ maxAgeSeconds: '3600' as unknown as number }, /maxAgeSeconds/],
    [{ jwksCacheMs: NaN }, /jwksCacheMs/],
    [{ jwksCacheMs: -1 }, /jwksCacheMs/],
    [{ audience: null as unknown as string }, /audience/],
    [{ audience: [] }, /audience/],
    [{ issuer: '' }, /issuer/],
    [{ issuer: [1 as unknown as string] }, /issuer/],
  ] as Array<[Partial<JwtOptions>, RegExp]>)('jwtMiddleware(%o) throws at construction', (o, re) => {
    expect(() => jwtMiddleware({ secret: SECRET, ...o })).toThrow(re)
  })

  // `audience: process.env.X` with the variable unset used to skip the check.
  it.each(['audience', 'issuer'])('an explicitly undefined `%s` throws', (name) => {
    const unset = { [name]: undefined }
    expect(() => jwtMiddleware({ secret: SECRET, ...unset })).toThrow(/set to undefined/)
    expect(() =>
      verifyJwt(hs256({ exp: NOW + 60 }), [SECRET], { algorithms: ['HS256'], ...at, ...unset }),
    ).toThrow(/set to undefined/)
  })

  it('leaving out `audience` and `issuer` still skips those checks', () => {
    const token = hs256({ exp: NOW + 60, aud: 'other', iss: 'other' })
    expect(errorOf(verifyJwt(token, [SECRET], { algorithms: ['HS256'], ...at }))).toBeNull()
  })

  it('still accepts zero for every numeric option', () => {
    expect(() =>
      jwtMiddleware({ secret: SECRET, clockSkewSeconds: 0, maxAgeSeconds: 0, jwksCacheMs: 0 }),
    ).not.toThrow()
  })
})

describe('HMAC secrets', () => {
  const empties: Array<[string, () => JwtOptions['secret']]> = [
    ['empty Buffer', () => Buffer.alloc(0)],
    ['empty tagged Buffer', () => ({ kid: 'k', key: Buffer.alloc(0) })],
    ['empty secret KeyObject', () => createSecretKey(Buffer.alloc(0))],
    ['empty list without a jwksUrl', () => []],
  ]
  it.each(empties)('rejects an %s at construction', (_n, secret) => {
    expect(() => jwtMiddleware({ secret: secret() })).toThrow(/secret|empty/i)
  })

  it('a resolver that returns an empty Buffer cannot validate a token signed with ""', async () => {
    const mw = jwtMiddleware({ secret: () => Buffer.alloc(0), logger: () => {} })
    const c = ctxWith(hs256({ exp: live() }, Buffer.alloc(0)))
    await expect(mw(c, async () => {})).rejects.toBeInstanceOf(IngeniumUnauthorizedError)
  })

  it('verifyJwt never treats an empty secret as a match', () => {
    const tok = hs256({ exp: NOW + 60 }, Buffer.alloc(0))
    for (const key of [Buffer.alloc(0), '', createSecretKey(Buffer.alloc(0))]) {
      expect(errorOf(verifyJwt(tok, [key], { algorithms: ['HS256'], ...at }))).toBe('bad_signature')
    }
  })

  it('warns once about a secret shorter than the hash output, without breaking it', async () => {
    const spy = vi.spyOn(process, 'emitWarning').mockImplementation(() => {})
    const mw = jwtMiddleware({ secret: 'short' })
    jwtMiddleware({ secret: 'short' })
    const weak = spy.mock.calls.filter((c) => String(c[1]).includes('IngeniumJwtWeakSecretWarning'))
    expect(weak).toHaveLength(1)
    expect(String(weak[0]![0])).not.toContain('short"')
    await expect(mw(ctxWith(hs256({ exp: live() }, 'short')), async () => {})).resolves.toBeUndefined()
  })
})

describe('header handling', () => {
  it('rejects any token carrying `crit` (RFC 7515 section 4.1.11)', () => {
    for (const crit of [['exp'], ['b64'], [], 'exp', null]) {
      const tok = hs256({ exp: NOW + 60 }, SECRET, { crit })
      expect(errorOf(verifyJwt(tok, [SECRET], { algorithms: ['HS256'], ...at }))).toBe('unsupported_crit')
    }
  })

  it('rejects a non-string `kid` instead of falling back to every key', () => {
    const tok = hs256({ exp: NOW + 60 }, SECRET, { kid: 7 })
    expect(
      errorOf(verifyJwt(tok, [{ kid: 'a', key: SECRET }], { algorithms: ['HS256'], ...at })),
    ).toBe('malformed')
  })

  it('never uses keys the token brings along (jwk / jku / x5u / x5c)', async () => {
    const attacker = generateKeyPairSync('rsa', { modulusLength: 2048 })
    const server = generateKeyPairSync('rsa', { modulusLength: 2048 })
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
    const input = `${b64({
      alg: 'RS256',
      jwk: attacker.publicKey.export({ format: 'jwk' }),
      jku: 'https://attacker.example/jwks.json',
      x5u: 'https://attacker.example/cert.pem',
      x5c: ['AAAA'],
    })}.${b64({ exp: live() })}`
    const tok = `${input}.${createSign('sha256').update(input).sign(attacker.privateKey, 'base64url')}`
    const mw = jwtMiddleware({ secret: server.publicKey, algorithms: ['RS256'], logger: () => {} })
    await expect(mw(ctxWith(tok), async () => {})).rejects.toThrow('Invalid token')
    expect(fetchSpy).not.toHaveBeenCalled()
  })
})

describe('segment encoding', () => {
  const good = hs256({ exp: NOW + 60 })
  const check = (t: string): string | null =>
    errorOf(verifyJwt(t, [SECRET], { algorithms: ['HS256'], ...at }))

  it('rejects characters outside the base64url alphabet that Buffer.from would skip', () => {
    expect(check(good)).toBeNull()
    for (const junk of [' ', '\n', '!', '%00', '+/']) expect(check(good + junk)).toBe('malformed')
  })

  it('rejects array payloads', () => {
    const tok = hs256([1, 2])
    expect(errorOf(verifyJwt(tok, [SECRET], { algorithms: ['HS256'], requireExp: false }))).toBe('malformed')
  })

  it('rejects oversized tokens before decoding them', () => {
    const parse = vi.spyOn(JSON, 'parse')
    const huge = hs256({ exp: NOW + 60, pad: 'x'.repeat(100_000) })
    expect(check(huge)).toBe('malformed')
    expect(parse).not.toHaveBeenCalled()
  })
})

describe('claims of the wrong type', () => {
  const base = { exp: NOW + 60, aud: 'api', iss: 'idp' }
  const check = (claims: Record<string, unknown>): string | null =>
    errorOf(
      verifyJwt(hs256({ ...base, ...claims }), [SECRET], {
        algorithms: ['HS256'],
        audience: 'api',
        issuer: 'idp',
        ...at,
      }),
    )

  it.each([
    [{}, null],
    [{ aud: ['other', 'api'] }, null],
    [{ aud: [['api']] }, 'aud_mismatch'],
    [{ aud: { 0: 'api', length: 1 } }, 'aud_mismatch'],
    [{ aud: null }, 'aud_mismatch'],
    [{ aud: 'xapix' }, 'aud_mismatch'],
    [{ iss: ['idp'] }, 'iss_mismatch'],
    [{ iss: { toString: 'idp' } }, 'iss_mismatch'],
    [{ exp: String(NOW + 60) }, 'malformed'],
    [{ exp: null }, 'malformed'],
    [{ exp: true }, 'malformed'],
    [{ exp: [NOW + 60] }, 'malformed'],
    [{ nbf: '0' }, 'malformed'],
    [{ iat: {} }, 'malformed'],
  ])('%o gives %s', (claims, expected) => {
    expect(check(claims)).toBe(expected)
  })
})

describe('algorithm is bound to the key type', () => {
  function signWith(alg: JwtAlgorithm, digest: string, key: KeyObject, p1363: boolean): string {
    const input = `${b64({ alg })}.${b64({ exp: NOW + 60 })}`
    const s = createSign(digest).update(input)
    const sig = p1363 ? s.sign({ key, dsaEncoding: 'ieee-p1363' }) : s.sign(key)
    return `${input}.${sig.toString('base64url')}`
  }

  it('an RS256 header cannot be satisfied by an EC key', () => {
    const ec = generateKeyPairSync('ec', { namedCurve: 'P-256' })
    const tok = signWith('RS256', 'sha256', ec.privateKey, false)
    expect(errorOf(verifyJwt(tok, [ec.publicKey], { algorithms: ['RS256'], ...at }))).toBe('bad_signature')
  })

  it('ES256 requires P-256, not another 256-bit curve', () => {
    const k1 = generateKeyPairSync('ec', { namedCurve: 'secp256k1' })
    const tok = signWith('ES256', 'sha256', k1.privateKey, true)
    expect(errorOf(verifyJwt(tok, [k1.publicKey], { algorithms: ['ES256'], ...at }))).toBe('bad_signature')
  })

  it('refuses RSA keys below 2048 bits (RFC 7518 section 3.3)', () => {
    const small = generateKeyPairSync('rsa', { modulusLength: 1024 })
    const tok = signWith('RS256', 'sha256', small.privateKey, false)
    expect(errorOf(verifyJwt(tok, [small.publicKey], { algorithms: ['RS256'], ...at }))).toBe('weak_key')
  })

  it('a DER-encoded signature is not accepted for ES256', () => {
    const ec = generateKeyPairSync('ec', { namedCurve: 'P-256' })
    const tok = signWith('ES256', 'sha256', ec.privateKey, false)
    expect(errorOf(verifyJwt(tok, [ec.publicKey], { algorithms: ['ES256'], ...at }))).toBe('bad_signature')
  })

  it('public key material in disguise is never usable as an HMAC secret', () => {
    const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 })
    const pem = rsa.publicKey.export({ format: 'pem', type: 'spki' }) as string
    const der = rsa.publicKey.export({ format: 'der', type: 'spki' }) as Buffer
    // OpenSSL tools print text before the armor line, and .der files are binary.
    for (const disguised of [`# issuer key\n${pem}`, Buffer.from(`Bag Attributes\n${pem}`), der]) {
      const forged = hs256({ exp: NOW + 60, admin: true }, disguised)
      expect(errorOf(verifyJwt(forged, [disguised], { algorithms: ['HS256'], ...at }))).toBe('bad_signature')
      expect(() => jwtMiddleware({ secret: disguised, algorithms: ['HS256'] })).toThrow(/asymmetric/)
    }
  })
})

describe('middleware edges', () => {
  it('a token reader that yields a non-string gives 401, not a TypeError', async () => {
    const mw = jwtMiddleware({ secret: SECRET, getToken: () => 123 as unknown as string, logger: () => {} })
    await expect(mw(new IngeniumContext(), async () => {})).rejects.toThrow('Invalid token')
  })

  it('does not consult the resolver for a token whose alg is not allowed', async () => {
    const resolver = vi.fn(() => SECRET)
    const reasons: string[] = []
    const mw = jwtMiddleware({ secret: resolver, algorithms: ['HS512'], logger: (e) => reasons.push(e.reason) })
    await expect(mw(ctxWith(hs256({ exp: live() })), async () => {})).rejects.toThrow('Invalid token')
    expect(resolver).not.toHaveBeenCalled()
    expect(reasons).toEqual(['unsupported_alg'])
  })

  it('a throwing process.emitWarning does not turn the 401 into a 500', async () => {
    vi.spyOn(process, 'emitWarning').mockImplementation(() => {
      throw new Error('worker')
    })
    const mw = jwtMiddleware({ secret: SECRET })
    await expect(mw(ctxWith('a.b.c'), async () => {})).rejects.toBeInstanceOf(IngeniumUnauthorizedError)
  })
})
