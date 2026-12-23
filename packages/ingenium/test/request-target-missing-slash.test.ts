import http2 from 'node:http2'
import { describe, expect, it } from 'vitest'
import { Http2cAdapter, ingenium } from '../src/index.ts'
import { IngeniumContext } from '../src/context/context.ts'
import { applyRequestTarget } from '../src/transport/request-target.ts'

/**
 * node:http2 accepts `:path: admin/report` when `:scheme` is neither http nor
 * https. The router ignores a missing first slash, so the request was served as
 * `/admin/report`, while `app.use('/admin', auth)` compared the raw text and
 * stayed out of it.
 */
describe('request targets without a leading slash', () => {
  it.each([
    ['admin/report', '/admin/report', ''],
    ['admin/report?x=1', '/admin/report', 'x=1'],
    ['?x=1', '/', 'x=1'],
    ['', '/', ''],
    ['/ok', '/ok', ''],
    ['http://host/ok', '/ok', ''],
    // The asterisk form of `OPTIONS *` is not a path.
    ['*', '*', ''],
  ])('%j is read as path %j', (target, path, query) => {
    const ctx = new IngeniumContext()
    applyRequestTarget(ctx, target)
    expect(ctx.path).toBe(path)
    expect(ctx.rawQuery).toBe(query)
  })

  it('prefix middleware covers such a request over HTTP/2', async () => {
    const app = ingenium({ transport: new Http2cAdapter() })
    app.use('/admin', (ctx) => ctx.halt(401, 'denied'))
    app.get('/:section/report', () => 'secret')
    const server = await app.listen(0, '127.0.0.1')
    const client = http2.connect(`http://127.0.0.1:${server.port}`)
    try {
      const ask = (headers: Record<string, string>): Promise<string> =>
        new Promise((resolve, reject) => {
          const req = client.request(headers)
          let status = ''
          req.on('response', (h) => { status = String(h[':status']) })
          req.on('error', reject)
          req.on('end', () => resolve(status))
          req.resume()
          req.end()
        })
      expect(await ask({ ':path': '/admin/report' })).toBe('401')
      expect(await ask({ ':path': 'admin/report', ':scheme': 'x' })).toBe('401')
    } finally {
      client.close()
      await server.close({ gracefulTimeoutMs: 50 })
    }
  })
})
