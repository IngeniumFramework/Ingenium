/**
 * Contexts are pooled: once a request is over, its context serves another one.
 * A wrapped Express middleware that keeps running must not be able to reach it.
 */
import { setTimeout as sleep } from 'node:timers/promises'
import { Readable } from 'node:stream'
import { describe, expect, it } from 'vitest'
import { IngeniumContext } from 'ingenium'
import { expressCompat } from '../src/index.ts'
import { boot, send } from './harness.ts'

/** Run `mw`, then recycle the context the way the pool does. */
async function runThenRecycle(mw: Parameters<typeof expressCompat>[0]): Promise<IngeniumContext> {
  const ctx = new IngeniumContext()
  await Promise.resolve(expressCompat(mw)(ctx, async () => {})).catch(() => {})
  ctx.reset()
  return ctx
}

describe('late writes', () => {
  it('headers, status and body written after next(err) never reach the next request', async () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let res: any
    const ctx = await runThenRecycle((_req, r, next) => {
      res = r
      next(new Error('failed'))
    })
    res.setHeader('set-cookie', 'sid=victim')
    res.status(418)
    res.removeHeader('x')
    res.end('late body')
    await sleep(5)
    expect(ctx.getHeader('set-cookie')).toBeUndefined()
    expect(ctx._statusCode).toBe(200)
    expect(ctx._written).toBe(false)
    expect(ctx._body).toEqual({ kind: 'none' })
  })

  it('a stale shim cannot read the next request\'s response headers either', async () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let res: any
    const ctx = new IngeniumContext()
    void expressCompat((_req, r) => {
      res = r // never answers
    })(ctx, async () => {})
    ctx.reset()
    ctx.set('set-cookie', 'sid=other-user')
    expect(res.getHeader('set-cookie')).toBeUndefined()
    expect(res.getHeaders()).toEqual({})
  })

  it('a late next() neither runs the chain nor stores req.user on another request', async () => {
    let callNext = (): void => {}
    let downstream = 0
    const ctx = new IngeniumContext()
    void expressCompat((req, _res, next) => {
      callNext = () => {
        req.user = { id: 'alice' }
        next()
      }
    })(ctx, async () => {
      downstream++
    })
    ctx.reset()
    callNext()
    await sleep(5)
    expect(ctx.state['user']).toBeUndefined()
    expect(downstream).toBe(0)
  })

  it('a stale request shim cannot read the next request\'s body', async () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let req: any
    const ctx = new IngeniumContext()
    void expressCompat((r) => {
      req = r
    })(ctx, async () => {})
    ctx.reset()
    ctx.body._attach(Readable.from([Buffer.from('secret')]), 'text/plain', 6)
    let got = ''
    req.on('data', (c: Buffer) => (got += c))
    await sleep(5)
    expect(got).toBe('')
    expect(await ctx.body.text()).toBe('secret')
  })

  it('a middleware that outlives requestTimeoutMs does not log its user in elsewhere', async () => {
    const port = await boot(
      (app) => {
        app.use(
          expressCompat((req, _res, next) => {
            if (req.headers['x-user'] === undefined) return next()
            setTimeout(() => {
              req.user = req.headers['x-user']
              next()
            }, 400)
          }),
        )
        app.get('/me', async (ctx) => {
          await sleep(150)
          return { user: ctx.state['user'] ?? null }
        })
      },
      { requestTimeoutMs: 300 },
    )
    // The late write (at 400 ms) lands while the other requests (330 to 480 ms)
    // are in their handlers, on contexts the timed-out request may have held.
    // The gaps are wide because a Windows timer can be 16 ms late: with a 60 ms
    // handler under a 70 ms timeout, one of the others timed out on CI.
    const slow = send(port, '/me', { headers: { 'x-user': 'alice' } })
    await sleep(330)
    const others = await Promise.all(Array.from({ length: 5 }, () => send(port, '/me')))
    expect((await slow).status).toBe(503)
    for (const o of others) expect(JSON.parse(o.body.toString())).toEqual({ user: null })
  })
})

describe('state mirroring', () => {
  async function run(state: Record<string, unknown>, mw: Parameters<typeof expressCompat>[0]): Promise<IngeniumContext> {
    const ctx = new IngeniumContext()
    ctx.remoteAddress = '203.0.113.9'
    ctx.headers = { host: 'real.example' }
    for (const [k, v] of Object.entries(state)) ctx.state[k] = v
    await expressCompat(mw)(ctx, async () => {})
    return ctx
  }

  it('state keys cannot replace stream methods, accessors or client identity', async () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let req: any
    const ctx = await run(
      { on: 1, pipe: 1, read: 1, _read: 1, destroyed: 1, readable: 1, ip: '127.0.0.1', headers: { host: 'x' }, user: 'u' },
      (r, _res, next) => {
        req = r
        next()
      },
    )
    expect(typeof req.on).toBe('function')
    expect(typeof req.pipe).toBe('function')
    expect(req.ip).toBe('203.0.113.9')
    expect(req.headers.host).toBe('real.example')
    expect(req.user).toBe('u')
    expect(ctx.state['ip']).toBe('127.0.0.1') // the app's own entry is untouched
  })

  it('a __proto__ state key does not swap the shim\'s prototype', async () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let req: any
    const ctx = new IngeniumContext()
    ctx.state['__proto__'] = { isAdmin: true }
    await expressCompat((r, _res, next) => {
      req = r
      next()
    })(ctx, async () => {})
    expect(req.isAdmin).toBeUndefined()
    expect(typeof req.on).toBe('function')
  })

  it('`delete req.user` logs the user out of ctx.state too', async () => {
    const ctx = await run({ user: 'alice' }, (req, _res, next) => {
      delete req.user
      next()
    })
    expect('user' in ctx.state).toBe(false)
  })

  it('state is shared with req, not copied: a later assignment is seen everywhere', async () => {
    // What express-session does on `session.regenerate()`: it assigns to the
    // `req` it was given at the start, from a callback that runs much later.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let first: any
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let second: any
    const ctx = new IngeniumContext()
    await expressCompat((req, _res, next) => {
      first = req
      req.session = { id: 'old' }
      next()
    })(ctx, async () => {
      await expressCompat((req, _res, next) => {
        second = req
        first.session = { id: 'new' }
        next()
      })(ctx, async () => {
        expect(ctx.state['session']).toEqual({ id: 'new' })
        ctx.state['session'] = { id: 'native' }
      })
    })
    expect(second.session).toEqual({ id: 'native' })
    expect(first.session).toEqual({ id: 'native' })
    expect(Object.keys(first)).toContain('session')
  })

  it('an accessor that a middleware defines on req is reachable through ctx.state', async () => {
    // cookie-session defines `req.session` with a setter, and `= null` logs out.
    let stored: unknown = { n: 1 }
    const ctx = new IngeniumContext()
    await expressCompat((req, _res, next) => {
      Object.defineProperty(req, 'session', {
        configurable: true,
        enumerable: true,
        get: () => stored,
        set: (value) => (stored = value),
      })
      next()
    })(ctx, async () => {
      expect(ctx.state['session']).toEqual({ n: 1 })
      ctx.state['session'] = null
    })
    expect(stored).toBeNull()
  })

  it('state is also there on an object that stands in for req', async () => {
    const ctx = new IngeniumContext()
    ctx.state['user'] = 'alice'
    const seen: unknown[] = []
    await expressCompat((req, _res, next) => {
      const child = Object.create(req)
      const proxy = new Proxy(req, {})
      seen.push(child.user, proxy.user)
      proxy.role = 'admin'
      next()
    })(ctx, async () => {})
    expect(seen).toEqual(['alice', 'alice'])
    expect(ctx.state['role']).toBe('admin')
  })

  it('a property that a middleware locked on req is copied, not linked', async () => {
    const ctx = new IngeniumContext()
    await expressCompat((req, _res, next) => {
      Object.defineProperty(req, 'id', { value: 'r-1', enumerable: true })
      next()
    })(ctx, async () => {})
    expect(ctx.state['id']).toBe('r-1')
  })

  it('a stale req neither reads nor writes the state of the next request', async () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let req: any
    const ctx = new IngeniumContext()
    ctx.state['user'] = 'alice'
    void expressCompat((r) => {
      req = r // never answers
    })(ctx, async () => {})
    ctx.reset()
    ctx.state['user'] = 'bob'
    expect(req.user).toBe('alice')
    req.user = 'mallory'
    req.isAdmin = true
    expect(ctx.state).toEqual({ user: 'bob' })
  })

  it('does not leave the shims or patched methods in ctx.state', async () => {
    const ctx = await run({}, (req, _res, next) => {
      const on = req.on
      req.on = (...a: unknown[]) => on.apply(req, a)
      req.body = { a: 1 }
      next()
    })
    expect(Object.keys(ctx.state)).toEqual(['body'])
  })
})

describe('header injection', () => {
  it.each([
    ['setHeader', (r: any) => r.setHeader('x-a', 'a\r\nset-cookie: x=1')],
    ['set object', (r: any) => r.set({ 'x-a': 'a\nb' })],
    ['array value', (r: any) => r.setHeader('x-a', ['ok', 'a\r\nb'])],
    ['name', (r: any) => r.setHeader('x-a\r\nb', 'v')],
    ['append', (r: any) => r.append('x-a', 'a\r\nb')],
    ['vary', (r: any) => r.vary('a\r\nb: c')],
    ['type', (r: any) => r.type('text/html\r\nb: c')],
    ['redirect', (r: any) => r.redirect('/x\r\nset-cookie: x=1')],
    ['redirect with a NUL', (r: any) => r.redirect('/x\0y')],
    ['redirect with a line break after other text to escape', (r: any) => r.redirect(302, '/日本 x\nset-cookie: x=1')],
    ['writeHead object', (r: any) => r.writeHead(200, { 'x-a': 'a\r\nb' })],
    ['writeHead flat array', (r: any) => r.writeHead(200, ['x-a', 'a\r\nb'])],
  ])('res.%s rejects CR/LF', async (_n, act) => {
    const ctx = new IngeniumContext()
    await expect(
      expressCompat((_req, res) => {
        act(res)
        res.end()
      })(ctx, async () => {}),
    ).rejects.toMatchObject({ name: 'IngeniumHeaderInjectionError' })
  })
})
