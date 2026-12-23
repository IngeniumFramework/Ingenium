import { describe, it, expect } from 'vitest'
import { accepts, acceptsEncodings, computeEtag, ingenium, isFresh, selectBest } from '../src/index.ts'

const h = (name: string, value: string) => ({ headers: { [name]: value } })

describe('Accept precedence (RFC 9110 12.5.1)', () => {
  it('the most specific entry decides a type, whatever its quality', () => {
    expect(selectBest('text/html;q=0, */*', ['text/html', 'text/plain'])).toBe('text/plain')
    expect(selectBest('text/*;q=0.3, text/html;q=0.7, */*;q=0.5', ['text/plain', 'image/png'])).toBe('image/png')
    expect(selectBest('text/*;q=0, text/html', ['text/plain', 'text/html'])).toBe('text/html')
  })

  it('parameters we do not evaluate cannot veto the bare type', () => {
    expect(selectBest('text/html;level=9;q=0, text/html', ['text/html'])).toBe('text/html')
  })

  it('identity stays acceptable unless ruled out', () => {
    expect(acceptsEncodings(h('accept-encoding', 'gzip'), 'br', 'identity')).toBe('identity')
    expect(acceptsEncodings(h('accept-encoding', 'gzip, identity;q=0'), 'br', 'identity')).toBe(false)
    expect(acceptsEncodings(h('accept-encoding', 'gzip, *;q=0'), 'br', 'identity')).toBe(false)
  })

  it('accepts() lists types best first and omits refused ones', () => {
    expect(accepts(h('accept', 'a/a;q=0.1, b/b;q=0, c/c'))).toEqual(['c/c', 'a/a'])
  })

  it('a header full of entries is handled quickly', () => {
    const header = Array.from({ length: 4_000 }, (_, i) => `a/${i};q=0.1`).join(',')
    const started = performance.now()
    for (let i = 0; i < 20; i++) selectBest(header, ['json', 'html', 'text'])
    expect((performance.now() - started) / 20).toBeLessThan(50)
  })
})

describe('ctx.format', () => {
  const app = ingenium()
  app.use((ctx, next) => { ctx.set('vary', 'Origin'); return next() })
  app.get('/', (ctx) => ctx.format({ json: () => ({ a: 1 }), html: () => '<p>', csv: () => 'a' }))
  const get = (accept: string) => app.inject({ url: '/', headers: { accept } })

  it('expands shorthand keys into a real content type', async () => {
    expect((await get('application/json')).headers['content-type']).toBe('application/json; charset=utf-8')
    expect((await get('text/html')).headers['content-type']).toBe('text/html; charset=utf-8')
    expect((await get('text/csv')).headers['content-type']).toBe('text/csv; charset=utf-8')
  })

  it('adds Vary: Accept, also to the 406', async () => {
    expect((await get('text/html')).headers.vary).toBe('Origin, Accept')
    const none = await get('image/png')
    expect([none.status, none.headers.vary]).toEqual([406, 'Origin, Accept'])
  })
})

describe('conditional JSON', () => {
  const app = ingenium()
  app.get('/', (ctx) => ctx.jsonWithEtag({ a: 1 }))
  app.get('/missing', (ctx) => ctx.jsonWithEtag({ a: 1 }, { status: 404 }))
  app.post('/', (ctx) => ctx.jsonWithEtag({ a: 1 }))
  const headers = { 'if-none-match': computeEtag('{"a":1}') }

  it('answers 304 only to a successful GET', async () => {
    expect((await app.inject({ url: '/', headers })).status).toBe(304)
    expect((await app.inject({ method: 'POST', url: '/', headers })).status).toBe(200)
    expect((await app.inject({ url: '/missing', headers })).status).toBe(404)
  })

  it('a comma inside a tag does not split it', () => {
    expect(isFresh({ 'if-none-match': '"x", W/"a,b"' }, { etag: '"a,b"' })).toBe(true)
    expect(isFresh({ 'if-none-match': '"a,b"' }, { etag: '"b"' })).toBe(false)
  })
})
