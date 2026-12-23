import { describe, expect, it } from 'vitest'
import { IngeniumContext } from 'ingenium'
import { expressCompat } from '../src/index.ts'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function run(act: (res: any) => void): Promise<IngeniumContext> {
  const ctx = new IngeniumContext()
  await expressCompat((_req, res) => {
    act(res)
    if (!res.writableEnded) res.end()
  })(ctx, async () => {})
  return ctx
}

describe('response helpers behave like Express', () => {
  it('vary merges without duplicates', async () => {
    const ctx = await run((r) => r.vary('Origin').vary('origin').vary(['Accept', 'Origin']))
    expect(ctx.getHeader('vary')).toBe('Origin, Accept')
    expect((await run((r) => r.vary('Origin').vary('*'))).getHeader('vary')).toBe('*')
    expect((await run((r) => r.append('Vary', 'A, B').vary('b'))).getHeader('vary')).toBe('A, B')
  })

  it('type() expands shorthands', async () => {
    expect((await run((r) => r.type('json'))).getHeader('content-type')).toBe('application/json; charset=utf-8')
    expect((await run((r) => r.type('image/png'))).getHeader('content-type')).toBe('image/png')
  })

  it('writeHead accepts the flat array form and rejects bad codes', async () => {
    const ctx = await run((r) => r.writeHead(201, ['x-a', '1', 'x-b', '2']))
    expect([ctx._statusCode, ctx.getHeader('x-a'), ctx.getHeader('x-b')]).toEqual([201, '1', '2'])
    await expect(run((r) => r.writeHead(NaN))).rejects.toThrow(RangeError)
  })

  it('setHeader(undefined) fails in the middleware, not in the adapter', async () => {
    await expect(run((r) => r.setHeader('x-a', undefined))).rejects.toThrow(/x-a/)
  })

  it('redirect escapes characters Node refuses to send', async () => {
    const ctx = await run((r) => r.redirect(303, '/日本 x?a=%20'))
    expect(ctx._statusCode).toBe(303)
    expect(ctx.getHeader('location')).toBe('/%E6%97%A5%E6%9C%AC%20x?a=%20')
  })

  it('sendStatus sends the reason phrase', async () => {
    const ctx = await run((r) => r.sendStatus(404))
    expect(String((ctx._body as { data: Buffer }).data)).toBe('Not Found')
  })

  it.each([undefined, null, 0, '', false])('next(%s) continues, as in Express', async (arg) => {
    let ran = false
    await expressCompat((_req, _res, next) => next(arg))(new IngeniumContext(), async () => {
      ran = true
    })
    expect(ran).toBe(true)
  })
})
