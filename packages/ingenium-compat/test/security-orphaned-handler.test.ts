import { connect } from 'node:net'
import { Readable } from 'node:stream'
import { IngeniumApp, type IngeniumContext } from 'ingenium'
import { describe, expect, it, vi } from 'vitest'
import { expressCompat, type ExpressMiddleware } from '../src/index.ts'
import { boot, send } from './harness.ts'

/**
 * An Express middleware may answer (or fail) after it called `next()`, while
 * the downstream handler still runs. That handler must not reach the next
 * request bound to the same context, nor the response already decided.
 */

interface Gate {
  promise: Promise<void>
  open: () => void
}

function gate(): Gate {
  let open!: () => void
  const promise = new Promise<void>((resolve) => { open = resolve })
  return { promise, open }
}

/** Let everything that is already runnable run, sockets included. */
async function settle(): Promise<void> {
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve))
}

/** `/slow` writes a session cookie once released; `/me` waits in between. */
function scenario() {
  const slowEntered = gate()
  const slowRelease = gate()
  const slowDone = gate()
  const meEntered = gate()
  const meRelease = gate()
  const contexts: IngeniumContext[] = []
  const routes = (app: IngeniumApp): void => {
    const slow = async (ctx: IngeniumContext): Promise<unknown> => {
      contexts.push(ctx)
      slowEntered.open()
      await slowRelease.promise
      try {
        ctx.set('set-cookie', 'sid=ALICE')
        ctx.status(201)
        return { user: 'alice' }
      } finally {
        setImmediate(slowDone.open)
      }
    }
    app.get('/slow', slow)
    app.post('/slow', slow)
    app.get('/me', async (ctx) => {
      contexts.push(ctx)
      meEntered.open()
      await meRelease.promise
      return { user: 'bob' }
    })
  }
  /** Run bob's request with alice's handler finishing in the middle of it. */
  const bobDuringAlice = async (port: number) => {
    const bob = send(port, '/me')
    await meEntered.promise
    slowRelease.open()
    await slowDone.promise
    meRelease.open()
    return bob
  }
  return { slowEntered, slowRelease, slowDone, meRelease, contexts, routes, bobDuringAlice }
}

/** Only `/slow` gets the misbehaving middleware. */
function onSlow(middleware: ExpressMiddleware): ExpressMiddleware {
  return (req, res, next) => {
    if (req.url === '/slow') return middleware(req, res, next)
    next()
  }
}

const settlesEarly: Array<[string, number, ExpressMiddleware]> = [
  ['next(err) from a timer', 500, (_req, _res, next) => {
    next()
    setTimeout(() => next(new Error('Response timeout')), 20)
  }],
  ['res.end() from a timer', 503, (_req, res, next) => {
    next()
    setTimeout(() => {
      res.statusCode = 503
      res.end('timeout')
    }, 20)
  }],
  ['a throw after next()', 500, (_req, _res, next) => {
    next()
    throw new Error('boom')
  }],
  ['a rejection after next()', 500, (async (_req: unknown, _res: unknown, next: () => void) => {
    next()
    await new Promise((resolve) => setTimeout(resolve, 20))
    throw new Error('boom')
  }) as ExpressMiddleware],
  ['a response error event', 500, (_req, res, next) => {
    next()
    setTimeout(() => res.destroy(new Error('boom')), 20)
  }],
  ['a streamed response', 200, (_req, res, next) => {
    next()
    setTimeout(() => res.end(Buffer.alloc(2 * 1024 * 1024, 'x')), 20)
  }],
]

describe('a handler that outlives its Express middleware', () => {
  it.each(settlesEarly)('does not write into the next request: %s', async (_name, status, middleware) => {
    const s = scenario()
    const port = await boot((app) => {
      app.onError((_err, ctx) => ctx.json({ error: 'failed' }, 500))
      app.use(expressCompat(onSlow(middleware)))
      s.routes(app)
    })

    const alice = await send(port, '/slow')
    expect(alice.status).toBe(status)
    expect(alice.headers['set-cookie']).toBeUndefined()

    const bob = await s.bobDuringAlice(port)
    expect(bob.status).toBe(200)
    expect(bob.headers['set-cookie']).toBeUndefined()
    expect(bob.body.toString()).toBe('{"user":"bob"}')
    expect(s.contexts[1]).not.toBe(s.contexts[0])
  })

  it('does not write into the next request after an aborted upload', async () => {
    const s = scenario()
    const failed = gate()
    const port = await boot((app) => {
      app.onError((_err, ctx) => {
        failed.open()
        return ctx.json({ error: 'failed' }, 500)
      })
      app.use(expressCompat((req, _res, next) => {
        req.on('data', () => {})
        next()
      }))
      s.routes(app)
    })

    const socket = connect(port, '127.0.0.1')
    socket.on('error', () => {})
    socket.write('POST /slow HTTP/1.1\r\nhost: a\r\ncontent-length: 100\r\n\r\npartial')
    await s.slowEntered.promise
    socket.destroy()
    await failed.promise
    await settle()

    const victim = await s.bobDuringAlice(port)
    expect(victim.headers['set-cookie']).toBeUndefined()
    expect(victim.body.toString()).toBe('{"user":"bob"}')
  })

  it('does not write into the next request through inject()', async () => {
    const s = scenario()
    const app = new IngeniumApp()
    app.use(expressCompat(onSlow((_req, res, next) => {
      next()
      setTimeout(() => { res.statusCode = 503; res.end('timeout') }, 20)
    })))
    s.routes(app)

    expect((await app.inject({ method: 'GET', url: '/slow' })).status).toBe(503)
    const bob = app.inject({ method: 'GET', url: '/me' })
    await settle()
    expect(s.contexts).toHaveLength(2)
    expect(s.contexts[1]).not.toBe(s.contexts[0])
    s.slowRelease.open()
    await s.slowDone.promise
    s.meRelease.open()
    const reply = await bob
    expect(reply.headers['set-cookie']).toBeUndefined()
    expect(reply.json()).toEqual({ user: 'bob' })
  })

  it('does not change the error response while onError is still working', async () => {
    const s = scenario()
    const port = await boot((app) => {
      app.onError(async (_err, ctx) => {
        ctx.set('x-boundary', '1')
        s.slowRelease.open()
        await s.slowDone.promise
        return ctx.json({ error: 'timeout' }, 503)
      })
      app.use(expressCompat((_req, _res, next) => {
        next()
        setTimeout(() => next(new Error('Response timeout')), 20)
      }))
      s.routes(app)
    })

    const reply = await send(port, '/slow')
    expect(reply.status).toBe(503)
    expect(reply.headers['x-boundary']).toBe('1')
    expect(reply.headers['set-cookie']).toBeUndefined()
    expect(reply.body.toString()).toBe('{"error":"timeout"}')
  })

  it('does not change a finished response while outer middleware is still working', async () => {
    const s = scenario()
    const port = await boot((app) => {
      app.use(async (ctx, next) => {
        await next()
        s.slowRelease.open()
        await s.slowDone.promise
        ctx.set('x-outer', '1')
      })
      app.use(expressCompat((_req, res, next) => {
        next()
        setTimeout(() => { res.statusCode = 503; res.end('timeout') }, 20)
      }))
      s.routes(app)
    })

    const reply = await send(port, '/slow')
    expect(reply.status).toBe(503)
    expect(reply.headers['x-outer']).toBe('1')
    expect(reply.headers['set-cookie']).toBeUndefined()
    expect(reply.body.toString()).toBe('timeout')
  })

  it('does not let a nested wrapper replay into a finished response', async () => {
    const s = scenario()
    const port = await boot((app) => {
      app.use(async (_ctx, next) => {
        await next()
        s.slowRelease.open()
        await s.slowDone.promise
        await settle()
      })
      app.use(expressCompat((_req, res, next) => {
        next()
        setTimeout(() => { res.statusCode = 503; res.end('timeout') }, 20)
      }))
      app.use(expressCompat((_req, res, next) => {
        const end = res.end.bind(res)
        res.end = ((chunk: unknown) => {
          res.setHeader('x-inner', '1')
          return end(chunk as string)
        }) as typeof res.end
        next()
      }))
      s.routes(app)
    })

    const reply = await send(port, '/slow')
    expect(reply.status).toBe(503)
    expect(reply.headers['x-inner']).toBeUndefined()
    expect(reply.body.toString()).toBe('timeout')
  })

  it('does not start the handler when an inner wrapper continues after an outer one answered', async () => {
    const handler = vi.fn(() => 'late')
    const inner = gate()
    const port = await boot((app) => {
      app.use(expressCompat((_req, res, next) => {
        next()
        setTimeout(() => { res.statusCode = 503; res.end('timeout') }, 20)
      }))
      app.use(expressCompat((_req, _res, next) => {
        void inner.promise.then(() => next())
      }))
      app.post('/charge', handler)
    })

    expect((await send(port, '/charge', { method: 'POST' })).status).toBe(503)
    inner.open()
    await settle()
    expect(handler).not.toHaveBeenCalled()
  })

  it('survives a late rejection, without cutting the response the middleware streams', async () => {
    const unhandled: unknown[] = []
    const onUnhandled = (err: unknown): void => { unhandled.push(err) }
    process.on('unhandledRejection', onUnhandled)
    try {
      const streaming = gate()
      const rejected = gate()
      const port = await boot((app) => {
        app.use(expressCompat((_req, res, next) => {
          next()
          setTimeout(async () => {
            res.write(Buffer.alloc(2 * 1024 * 1024, 'a'))
            streaming.open()
            await rejected.promise
            await settle()
            res.end('tail')
          }, 20)
        }))
        app.get('/slow', async () => {
          await streaming.promise
          setImmediate(rejected.open)
          throw new Error('late failure')
        })
      })

      const reply = await send(port, '/slow')
      expect(reply.complete).toBe(true)
      expect(reply.body.length).toBe(2 * 1024 * 1024 + 4)
      await settle()
      expect(unhandled).toEqual([])
    } finally {
      process.off('unhandledRejection', onUnhandled)
    }
  })

  it('closes a stream the late handler wanted to send', async () => {
    const release = gate()
    const closed = gate()
    const port = await boot((app) => {
      app.use(expressCompat((_req, res, next) => {
        next()
        setTimeout(() => { res.statusCode = 503; res.end('timeout') }, 20)
      }))
      app.get('/slow', async (ctx) => {
        await release.promise
        ctx.stream(new Readable({ read() {} }).once('close', closed.open))
      })
    })
    expect((await send(port, '/slow')).body.toString()).toBe('timeout')
    release.open()
    await closed.promise
  })

  it('still reuses the context when the handler finished first', async () => {
    const seen: IngeniumContext[] = []
    const port = await boot((app) => {
      app.use(expressCompat((_req, res, next) => {
        res.setHeader('x-mw', '1')
        next()
      }))
      app.get('/', async (ctx) => {
        seen.push(ctx)
        await settle()
        return 'ok'
      })
      app.get('/fails', (ctx) => {
        seen.push(ctx)
        throw new Error('boom')
      })
    })
    await send(port, '/')
    await send(port, '/fails')
    await send(port, '/')
    expect(new Set(seen).size).toBe(1)
  })
})
