import { describe, it, expect } from 'vitest'
import { createHmac } from 'node:crypto'
import { IngeniumContext } from '../src/context/context.ts'
import type { CookieSetOptions } from '../src/context/cookies.ts'
import { IngeniumHeaderInjectionError } from '../src/errors.ts'
import { serializeCookie, sessionMiddleware } from '../src/session/middleware.ts'
import { csrfMiddleware } from '../src/csrf/middleware.ts'

const setCookie = (name: string, value: string, opts?: CookieSetOptions): string => {
  const c = new IngeniumContext()
  c._cookieSecrets = ['k']
  c.cookies.set(name, value, opts)
  return c.getHeader('set-cookie') as string
}
const valueOf = (header: string): string => header.slice(header.indexOf('=') + 1, header.indexOf(';'))
const read = (cookie: string, name: string, secrets = ['k']): string | null => {
  const c = new IngeniumContext()
  c._cookieSecrets = secrets
  c.headers = { cookie }
  return c.cookies.get(name, { signed: true })
}

describe('security: cookie attribute injection', () => {
  it.each<[string, () => unknown]>([
    ['name with ;', () => setCookie('a; Domain=evil', 'v')],
    ['name with =', () => setCookie('a=b', 'v')],
    ['empty name', () => setCookie('', 'v')],
    ['path with ;', () => setCookie('a', 'v', { path: '/; Domain=evil.com' })],
    ['path with a control character', () => setCookie('a', 'v', { path: '/\x00' })],
    ['domain with ;', () => setCookie('a', 'v', { domain: 'x.com; Path=/admin' })],
    ['sameSite', () => setCookie('a', 'v', { sameSite: 'lax; Domain=evil' as 'lax' })],
    ['priority', () => setCookie('a', 'v', { priority: 'low; Domain=evil' as 'low' })],
    ['maxAge NaN', () => setCookie('a', 'v', { maxAge: NaN })],
    ['maxAge Infinity', () => setCookie('a', 'v', { maxAge: Infinity })],
    ['invalid expires', () => setCookie('a', 'v', { expires: new Date('nope') })],
    ['serializeCookie path', () => serializeCookie('a', 'v', { path: '/; Secure' })],
  ])('%s is rejected', (_label, run) => {
    expect(run).toThrow(expect.objectContaining({ code: 'INVALID_COOKIE', statusCode: 500 }))
  })

  it('CR/LF keeps its own error class', () => {
    expect(() => setCookie('a', 'v', { path: '/\r\nX: y' })).toThrow(IngeniumHeaderInjectionError)
  })

  it('ordinary names, paths and domains still work', () => {
    expect(setCookie('user[id]', 'v', { path: '/a b', domain: '.example.co.uk' })).toBe(
      'user[id]=v; Domain=.example.co.uk; Path=/a b',
    )
    expect(setCookie('a', 'v', { domain: 'localhost', sameSite: 'Lax' as 'lax' })).toContain('SameSite=Lax')
  })

  it('session and csrf middleware reject bad attributes at construction', () => {
    for (const cookie of [{ path: '/;x' }, { domain: 'a;b' }, { sameSite: 'odd' as 'lax' }]) {
      expect(() => sessionMiddleware({ secret: 's', cookie })).toThrow()
      expect(() => csrfMiddleware({ secret: 's', cookie })).toThrow()
    }
    expect(() => sessionMiddleware({ secret: 's', cookieName: 'a;b' })).toThrow()
  })
})

describe('security: signed cookies are bound to their name', () => {
  it('a value signed for one cookie is refused for another', () => {
    const wire = valueOf(setCookie('theme', 'admin', { signed: true }))
    expect(read(`theme=${wire}`, 'theme')).toBe('admin')
    expect(read(`role=${wire}`, 'role')).toBeNull()
  })

  it('the boundary between name and value cannot be shifted', () => {
    const wire = valueOf(setCookie('a', 'b:c', { signed: true }))
    expect(read(`x=${wire}`, 'x')).toBeNull()
    expect(read(`a:b=${wire}`, 'a:b')).toBeNull()
  })

  it('signatures from before name binding no longer verify', () => {
    const legacy = `v.${createHmac('sha256', 'k').update('v').digest('base64url')}`
    expect(read(`s=${legacy}`, 's')).toBeNull()
  })

  it('only the exact signature string verifies', () => {
    const wire = valueOf(setCookie('s', 'v', { signed: true }))
    // Lenient base64 decoding used to ignore all of these.
    for (const forged of [`${wire}=`, `${wire}!`, `${wire}é`]) expect(read(`s=${forged}`, 's')).toBeNull()
  })

  it('an empty secret counts as missing', () => {
    const c = new IngeniumContext()
    c._cookieSecrets = ['']
    expect(() => c.cookies.set('s', 'v', { signed: true })).toThrow(
      expect.objectContaining({ code: 'COOKIE_SECRET_MISSING' }),
    )
  })

  it('round-trips an empty value and dots', () => {
    for (const v of ['', 'a.b.c']) expect(read(`s=${valueOf(setCookie('s', v, { signed: true }))}`, 's')).toBe(v)
  })
})

describe('cookies.clear', () => {
  it('adds Secure for prefixed names, which browsers otherwise ignore', () => {
    const c = new IngeniumContext()
    c.cookies.clear('__Host-sid')
    expect(c.getHeader('set-cookie')).toMatch(/^__Host-sid=; .*Max-Age=0.*; Secure$/)
  })
  it('can clear a partitioned cookie', () => {
    const c = new IngeniumContext()
    c.cookies.clear('p', { partitioned: true, secure: true })
    expect(c.getHeader('set-cookie')).toMatch(/Secure; Partitioned$/)
  })
})
