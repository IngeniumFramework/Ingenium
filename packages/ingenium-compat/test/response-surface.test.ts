import { OutgoingMessage } from 'node:http'
import { createRequire } from 'node:module'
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

const onFinished = createRequire(import.meta.url)('on-finished') as {
  (msg: unknown, listener: () => void): void
  isFinished(msg: unknown): boolean | undefined
}

describe('the connection, as middleware sees it', () => {
  it('req and res share one socket, also under its older name', async () => {
    await expressCompat((req, res, next) => {
      expect(req.socket).toBe(res.socket)
      expect(req.connection).toBe(req.socket)
      expect(res.connection).toBe(res.socket)
      expect(typeof req.socket.on).toBe('function')
      next()
    })(new IngeniumContext(), async () => {})
  })

  it('on-finished takes an unread request for unfinished, and can wait for it', async () => {
    // body-parser 2.x asks `isFinished(req)` first and skips the body on `true`.
    // It then calls `onFinished(req)`, which used to throw on the plain-object
    // socket, outside any try/catch.
    let before: boolean | undefined
    let fired = false
    await expressCompat((req, _res, next) => {
      before = onFinished.isFinished(req)
      onFinished(req, () => (fired = true))
      req.resume()
      req.on('end', () => next())
    })(new IngeniumContext(), async () => {})
    expect(before).toBe(false)
    expect(fired).toBe(true)
  })

  it('Node\'s own setHeader, called on res directly, still reaches the response', async () => {
    // The `cookies` package (cookie-session) does this to get around Express.
    const ctx = await run((r) => OutgoingMessage.prototype.setHeader.call(r, 'Set-Cookie', ['a=1', 'b=2']))
    expect(ctx.getHeader('set-cookie')).toEqual(['a=1', 'b=2'])
    await expect(run((r) => OutgoingMessage.prototype.setHeader.call(r, 'x-a', 'a\r\nb'))).rejects.toThrow()
  })
})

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

  it('redirect hands only the escaped target to the context', async () => {
    // The context refuses every character Node cannot send in a header, so
    // the raw URL must not pass through `ctx.set()` on its way to being escaped.
    const ctx = new IngeniumContext()
    const values: unknown[] = []
    const set = ctx.set.bind(ctx)
    ctx.set = (name: string, value: string | string[]) => {
      if (name.toLowerCase() === 'location') values.push(value)
      return set(name, value)
    }
    await expressCompat((_req, res) => res.redirect('/日本 x\u0001?a=%20'))(ctx, async () => {})
    expect(values).toEqual(['/%E6%97%A5%E6%9C%AC%20x%01?a=%20'])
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

describe('req.hostname when the request names no host', () => {
  /** What a wrapped middleware reads as `req.hostname`, for these request headers. */
  async function hostnameFor(headers: Record<string, string>): Promise<unknown> {
    const ctx = new IngeniumContext()
    ctx.method = 'GET'
    ctx.url = '/'
    ctx.path = '/'
    ctx.headers = headers
    let seen: unknown = 'never read'
    await expressCompat((req, _res, next) => {
      seen = req.hostname
      next()
    })(ctx, async () => {})
    return seen
  }

  it('is undefined, as under Express, and not the localhost that ctx.hostname falls back to', async () => {
    // HTTP/1.0 allows a request with no Host header. A check such as
    // `req.hostname === 'localhost'` must not start passing for it.
    expect(await hostnameFor({})).toBeUndefined()
  })

  it('is still localhost when the client says so', async () => {
    expect(await hostnameFor({ host: 'localhost:3000' })).toBe('localhost')
    expect(await hostnameFor({ host: '[::1]:3000' })).toBe('[::1]')
  })
})
