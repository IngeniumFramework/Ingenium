/**
 * The Express response helpers that the shim has, called by a middleware that
 * answers the request itself. Under Express they add headers of their own
 * (a charset, a default type, a redirect page), and a client can tell.
 */
import { describe, expect, it } from 'vitest'
import type { ExpressMiddleware } from '../../src/index.ts'
import { bootPair } from './pair.ts'

/** One middleware that answers `/<name>` with the helper of that name. */
function answering(cases: Record<string, (res: any, req: any) => void>): ExpressMiddleware {
  return (req, res, next) => {
    const act = cases[String(req.url).split('?')[0]!.slice(1)]
    if (act) act(res, req)
    else next()
  }
}

describe('Express response helpers', () => {
  it('res.type() and res.set() add the charset Express adds', async () => {
    const pair = await bootPair(() => ({
      use: [
        answering({
          'type-full': (res) => res.type('text/plain').end('x'),
          'type-html': (res) => res.type('html').end('x'),
          'type-json': (res) => res.type('json').end('{}'),
          'type-text': (res) => res.type('text').end('x'),
          'type-txt': (res) => res.type('txt').end('x'),
          'type-css': (res) => res.type('css').end('x'),
          'type-xml': (res) => res.type('xml').end('x'),
          'type-binary': (res) => res.type('application/pdf').end('x'),
          'set-text': (res) => res.set('Content-Type', 'text/html').end('x'),
          'set-json': (res) => res.set({ 'content-type': 'application/json' }).end('{}'),
          'set-charset': (res) => res.set('Content-Type', 'text/plain; charset=latin1').end('x'),
          'set-image': (res) => res.header('Content-Type', 'image/png').end('x'),
          // Node's own method adds nothing, under either.
          'setheader-text': (res) => {
            res.setHeader('Content-Type', 'text/plain')
            res.end('x')
          },
        }),
      ],
    }))
    const types: Record<string, string> = {}
    for (const name of ['type-full', 'type-html', 'type-json', 'type-text', 'type-txt', 'type-css', 'type-xml', 'type-binary', 'set-text', 'set-json', 'set-charset', 'set-image', 'setheader-text']) {
      types[name] = String((await pair.same(`/${name}`)).headers['content-type'])
    }
    expect(types).toMatchObject({
      'type-full': 'text/plain; charset=utf-8',
      'set-text': 'text/html; charset=utf-8',
      'set-json': 'application/json; charset=utf-8',
      'set-charset': 'text/plain; charset=latin1',
      'set-image': 'image/png',
      'setheader-text': 'text/plain',
    })
  })

  it('res.send(), res.json() and res.sendStatus() choose the same type, and none for a 204 or 304', async () => {
    const pair = await bootPair(() => ({
      use: [
        answering({
          'send-string': (res) => res.send('<p>x</p>'),
          'send-buffer': (res) => res.send(Buffer.from([1, 2, 3])),
          'send-object': (res) => res.send({ a: 1 }),
          'send-typed': (res) => res.type('image/svg+xml').send('<svg/>'),
          'send-nothing': (res) => res.send(),
          json: (res) => res.status(201).json({ a: 1 }),
          'status-204': (res) => res.sendStatus(204),
          'status-304': (res) => res.sendStatus(304),
          'status-404': (res) => res.sendStatus(404),
          'json-204': (res) => res.status(204).json({ gone: true }),
          'send-204': (res) => res.status(204).type('html').send('ignored'),
        }),
      ],
    }))
    for (const name of ['send-string', 'send-buffer', 'send-object', 'send-typed', 'send-nothing', 'json', 'status-404']) {
      await pair.same(`/${name}`)
    }
    for (const name of ['status-204', 'status-304', 'json-204', 'send-204']) {
      const r = await pair.same(`/${name}`)
      expect([r.headers['content-type'], r.body.length]).toEqual([undefined, 0])
    }
  })

  it('res.redirect() sends the same short page as Express, by Accept', async () => {
    const pair = await bootPair(() => ({
      use: [
        answering({
          go: (res) => res.redirect('/there?a=1&b=<2>'),
          moved: (res) => res.redirect(301, 'https://example.com/new place'),
        }),
      ],
    }))
    const plain = await pair.same('/go')
    expect([plain.status, plain.headers.location, plain.body.toString(), plain.headers.vary]).toEqual([
      302,
      '/there?a=1&b=%3C2%3E',
      'Found. Redirecting to /there?a=1&b=%3C2%3E',
      'Accept',
    ])
    const html = await pair.same('/go', { headers: { accept: 'text/html,application/xhtml+xml,*/*;q=0.8' } })
    expect(html.body.toString()).toBe('<p>Found. Redirecting to /there?a=1&amp;b=%3C2%3E</p>')
    const neither = await pair.same('/go', { headers: { accept: 'application/json' } })
    expect([neither.body.length, neither.headers['content-type']]).toEqual([0, undefined])
    const moved = await pair.same('/moved')
    expect(moved.body.toString()).toBe('Moved Permanently. Redirecting to https://example.com/new%20place')
    expect((await pair.same('/go', { method: 'HEAD' })).body.length).toBe(0)
  })

  it('a header value that Node cannot send is refused where the middleware sets it, as under Express', async () => {
    const caught: Record<string, string[]> = { express: [], ingenium: [] }
    let side = 'express'
    const pair = await bootPair(() => {
      const mine = caught[side]!
      side = 'ingenium'
      const attempt = (res: any, value: string): void => {
        try {
          res.setHeader('x-name', value)
          mine.push('set')
        } catch {
          mine.push('threw')
        }
        res.end('done')
      }
      return {
        use: [
          answering({
            'beyond-latin1': (res) => attempt(res, '日本'),
            control: (res) => attempt(res, 'a\u0001b'),
            latin1: (res) => attempt(res, 'caf\u00e9'),
            uncaught: (res) => res.setHeader('x-name', '日本'),
          }),
        ],
      }
    })
    await pair.same('/beyond-latin1')
    await pair.same('/control')
    // Latin-1 is accepted by both. How the bytes go out is the transport's
    // business (Node writes them as UTF-8 when the first chunk is a string).
    await pair.send('/latin1')
    expect(caught.ingenium).toEqual(['threw', 'threw', 'set'])
    expect(caught.ingenium).toEqual(caught.express)
    // Not caught by the middleware: a 500 from either framework.
    expect((await pair.same('/uncaught', { compareBody: false })).status).toBe(500)
  })

  it('caveat: res.type() knows a few extensions only, where Express knows them all', async () => {
    const pair = await bootPair(() => ({
      use: [answering({ png: (res) => res.type('png').end('x'), js: (res) => res.type('js').end('x') })],
    }))
    const png = await pair.send('/png')
    expect(png.express.headers['content-type']).toBe('image/png')
    expect(png.ingenium.headers['content-type']).toBe('application/octet-stream')
    const js = await pair.send('/js')
    expect(js.express.headers['content-type']).toBe('application/javascript; charset=utf-8')
    expect(js.ingenium.headers['content-type']).toBe('text/javascript; charset=utf-8')
  })
})

describe('req.hostname', () => {
  it('keeps the brackets on an IPv6 literal, with and without a port, as Express does', async () => {
    const pair = await bootPair(() => ({
      use: [(req: any, res: any) => res.json({ hostname: req.hostname })],
    }))
    const seen: Record<string, unknown> = {}
    for (const host of ['[::1]:3000', '[::1]', '[2001:db8::7]:8443', 'example.com:8080', 'example.com']) {
      seen[host] = JSON.parse(String((await pair.same('/', { headers: { host } })).body)).hostname
    }
    // An allowlist written for Express compares with the bracketed spelling.
    expect(seen).toEqual({
      '[::1]:3000': '[::1]',
      '[::1]': '[::1]',
      '[2001:db8::7]:8443': '[2001:db8::7]',
      'example.com:8080': 'example.com',
      'example.com': 'example.com',
    })
  })
})
