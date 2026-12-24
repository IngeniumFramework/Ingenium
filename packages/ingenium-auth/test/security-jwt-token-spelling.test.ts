/**
 * How many strings verify as "the same token", and what `raw` says afterwards.
 */
import { describe, expect, it } from 'vitest'
import { createHmac, generateKeyPairSync, sign } from 'node:crypto'
import { verifyJwt } from '../src/index.ts'

const SECRET = 'x'.repeat(32)
const exp = Math.floor(Date.now() / 1000) + 600
const b64 = (o: unknown): string => Buffer.from(JSON.stringify(o)).toString('base64url')
/** base64url WITH padding, as AWS ALB writes every segment. */
const padded = (s: string): string => s + '='.repeat((4 - (s.length % 4)) % 4)

type Hs = 'HS256' | 'HS384' | 'HS512'
function hmacToken(alg: Hs, signingInput = `${b64({ alg, typ: 'JWT' })}.${b64({ sub: 'u1', exp })}`): string {
  const sig = createHmac(`sha${alg.slice(2)}`, SECRET).update(signingInput).digest('base64url')
  return `${signingInput}.${sig}`
}
const check = (token: string, alg: Hs = 'HS256') => verifyJwt(token, [SECRET], { algorithms: [alg] })
const rawOf = (token: string, alg: Hs = 'HS256'): string | null => {
  const r = check(token, alg)
  return 'error' in r ? null : r.raw
}

describe('padding on the signature', () => {
  // Signature lengths: 43 characters (one `=` completes it), 64 (none), 86 (two).
  it.each([
    ['HS256', '=', ['', '=']],
    ['HS384', '', ['']],
    ['HS512', '==', ['', '==']],
  ] as const)('%s takes no padding or exactly "%s"', (alg, _exact, allowed) => {
    const tok = hmacToken(alg)
    const accepted = ['', '=', '==', '==='].filter((pad) => rawOf(tok + pad, alg) !== null)
    expect(accepted).toEqual(allowed)
  })

  it('reports padding of the wrong amount as malformed', () => {
    expect(check(`${hmacToken('HS256')}==`)).toEqual({ error: 'malformed' })
    expect(check(`${hmacToken('HS384')}=`, 'HS384')).toEqual({ error: 'malformed' })
  })

  it('returns the same `raw` for every accepted spelling, so a list keyed on it cannot be sidestepped', () => {
    const tok = hmacToken('HS256')
    const revoked = new Set([rawOf(tok)])
    expect(rawOf(tok)).toBe(tok)
    expect(rawOf(`${tok}=`)).toBe(tok)
    expect(revoked.has(rawOf(`${tok}=`))).toBe(true)

    const tok512 = hmacToken('HS512')
    expect(rawOf(`${tok512}==`, 'HS512')).toBe(tok512)
  })
})

describe('padding on the header and the payload', () => {
  it('is part of what was signed, so an issuer that pads (AWS ALB) verifies', () => {
    const signingInput = `${padded(b64({ alg: 'HS256', typ: 'JWT' }))}.${padded(b64({ sub: 'u1', exp, n: 1 }))}`
    expect(signingInput).toContain('=')
    const tok = hmacToken('HS256', signingInput)
    const sig = tok.slice(tok.lastIndexOf('.') + 1)
    // `raw` keeps the signed part byte for byte: without its padding the
    // signature would no longer match.
    expect(rawOf(`${signingInput}.${padded(sig)}`)).toBe(tok)
    expect(rawOf(tok)).toBe(tok)
  })

  it('cannot be added or removed by anybody else', () => {
    const header = b64({ alg: 'HS256' }) // 27 characters: one `=` would complete it
    const payload = b64({ sub: 'u1', exp, n: 1 })
    const [, , sig] = hmacToken('HS256', `${header}.${payload}`).split('.')
    expect(check(`${header}.${payload}.${sig}`)).not.toHaveProperty('error')
    expect(check(`${header}=.${payload}.${sig}`)).toEqual({ error: 'bad_signature' })
    expect(check(`${header}.${payload}=.${sig}`)).not.toHaveProperty('raw')
  })
})

describe('ECDSA signatures', () => {
  it('have a second valid form, which is why revocation must key on jti and not on `raw`', () => {
    const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' })
    const signingInput = `${b64({ alg: 'ES256' })}.${b64({ sub: 'u1', exp, jti: 'token-1' })}`
    const sig = sign('sha256', Buffer.from(signingInput), { key: privateKey, dsaEncoding: 'ieee-p1363' })
    // (r, n - s) verifies wherever (r, s) does. Anyone holding the token can compute it.
    const n = BigInt('0xFFFFFFFF00000000FFFFFFFFFFFFFFFFBCE6FAADA7179E84F3B9CAC2FC632551')
    const s = BigInt(`0x${sig.subarray(32).toString('hex')}`)
    const twin = Buffer.concat([sig.subarray(0, 32), Buffer.from((n - s).toString(16).padStart(64, '0'), 'hex')])

    const verify = (signature: Buffer) =>
      verifyJwt<{ jti: string }>(`${signingInput}.${signature.toString('base64url')}`, [publicKey], { algorithms: ['ES256'] })
    const [a, b] = [verify(sig), verify(twin)]
    // Both must stay valid: signers do not normalize s, so rejecting the "high"
    // half would turn away about every second honest token.
    if ('error' in a || 'error' in b) throw new Error('both forms should verify')
    expect(a.raw).not.toBe(b.raw)
    expect(a.payload.jti).toBe(b.payload.jti)
  })
})
