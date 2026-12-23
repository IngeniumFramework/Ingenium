import { describe, it, expect } from 'vitest'
import { ingenium, IngeniumError } from '../src/index.ts'
import type { IngeniumContext } from '../src/context/context.ts'

const run = async (handler: (ctx: IngeniumContext) => unknown) => {
  const app = ingenium()
  app.use(ingenium.problemDetails())
  app.get('/', handler)
  return app.inject({ url: '/' })
}

describe('problemDetails: response state left by the handler', () => {
  it('drops headers that described the abandoned response', async () => {
    const res = await run((ctx) => {
      ctx.set('content-length', '5')
      ctx.set('content-encoding', 'gzip')
      ctx.set('etag', '"v1"')
      ctx.set('cache-control', 'public, max-age=3600')
      ctx.set('x-request-id', 'r1')
      ctx.set('www-authenticate', 'Bearer')
      throw new IngeniumError(401, 'UNAUTHORIZED', 'no')
    })
    expect(res.status).toBe(401)
    for (const h of ['content-length', 'content-encoding', 'etag', 'cache-control']) {
      expect(res.headers[h]).toBeUndefined()
    }
    expect(res.headers).toMatchObject({ 'x-request-id': 'r1', 'www-authenticate': 'Bearer' })
    expect(res.headers['content-type']).toBe('application/problem+json; charset=utf-8')
  })

  it.each([0, 99, 200, 1000, NaN])('status %s on an error is reported as 500', async (status) => {
    const res = await run(() => { throw new IngeniumError(status, 'ODD', 'odd') })
    expect(res.status).toBe(500)
    expect(res.json()).toMatchObject({ status: 500, code: 'ODD' })
  })

  it('ctx.halt with a success status is not a problem document', async () => {
    const res = await run((ctx) => ctx.halt(200, 'done'))
    expect([res.status, res.body]).toEqual([200, 'done'])
    expect(res.headers['content-type']).toContain('text/plain')
  })
})
