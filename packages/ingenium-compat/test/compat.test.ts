import { describe, it, expect } from 'vitest'
import { Readable, Writable } from 'node:stream'
import { Buffer } from 'node:buffer'
import cors from 'cors'
import helmet from 'helmet'
import { IngeniumContext, IngeniumError, type IngeniumMiddleware } from 'ingenium'
import { expressCompat } from '../src/index.ts'

function makeCtx(
  init?: Partial<{ method: string; url: string; path: string; rawQuery: string; headers: Record<string, string> }>,
): IngeniumContext {
  const ctx = new IngeniumContext()
  if (init?.method) ctx.method = init.method as IngeniumContext['method']
  if (init?.url) ctx.url = init.url
  if (init?.path) ctx.path = init.path
  if (init?.rawQuery) ctx.rawQuery = init.rawQuery
  if (init?.headers) ctx.headers = init.headers
  return ctx
}

const noopNext = (): Promise<void> => Promise.resolve()

describe('expressCompat — header/flow behavior', () => {
  it('cors() sets Access-Control-Allow-Origin header on the ctx', async () => {
    const mw = expressCompat(cors())
    const ctx = makeCtx({ method: 'GET', url: '/x', path: '/x', headers: { origin: 'https://example.com' } })
    await mw(ctx, noopNext)
    expect(ctx.getHeader('access-control-allow-origin')).toBe('*')
  })

  it('helmet() sets standard security headers on the ctx', async () => {
    const mw = expressCompat(helmet())
    const ctx = makeCtx({ method: 'GET', url: '/x', path: '/x' })
    await mw(ctx, noopNext)
    expect(ctx.getHeader('x-content-type-options')).toBe('nosniff')
    expect(ctx.getHeader('x-frame-options')).toBeDefined()
    expect(ctx.getHeader('x-dns-prefetch-control')).toBeDefined()
  })

  it('middleware that calls next() without writing lets the Ingenium chain continue', async () => {
    let downstreamRan = false
    const mw = expressCompat((_req, res, next) => {
      res.setHeader('x-from-express', 'yes')
      next()
    })
    const downstream: IngeniumMiddleware = async (ctx: IngeniumContext) => {
      downstreamRan = true
      ctx.setHeader('x-from-ingenium', 'yes')
    }
    const ctx = makeCtx({ method: 'GET', url: '/x', path: '/x' })
    await mw(ctx, () => downstream(ctx, noopNext) as Promise<void>)
    expect(downstreamRan).toBe(true)
    expect(ctx.getHeader('x-from-express')).toBe('yes')
    expect(ctx.getHeader('x-from-ingenium')).toBe('yes')
  })

  it('middleware that writes via res.json() blocks subsequent Ingenium middleware', async () => {
    let downstreamRan = false
    const mw = expressCompat((_req, res, _next) => {
      res.json({ ok: true })
    })
    const downstream: IngeniumMiddleware = async () => {
      downstreamRan = true
    }
    const ctx = makeCtx({ method: 'GET', url: '/x', path: '/x' })
    await mw(ctx, () => downstream(ctx, noopNext) as Promise<void>)
    expect(downstreamRan).toBe(false)
    expect(ctx._written).toBe(true)
    expect(ctx.getHeader('content-type')).toMatch(/application\/json/)
  })

  it('middleware that calls next(err) causes the wrapped promise to reject', async () => {
    const mw = expressCompat((_req, _res, next) => {
      next(new Error('bad'))
    })
    const ctx = makeCtx({ method: 'GET', url: '/x', path: '/x' })
    await expect(mw(ctx, noopNext)).rejects.toThrow('bad')
  })

  it('a synchronous throw inside the middleware rejects the wrapped promise', async () => {
    const mw = expressCompat(() => {
      throw new Error('boom')
    })
    const ctx = makeCtx({ method: 'GET', url: '/x', path: '/x' })
    await expect(mw(ctx, noopNext)).rejects.toThrow('boom')
  })

  it('mutations to req are mirrored back into ctx.state', async () => {
    const mw = expressCompat((req, _res, next) => {
      ;(req as { user?: unknown }).user = { id: 7 }
      next()
    })
    const ctx = makeCtx({ method: 'GET', url: '/x', path: '/x' })
    await mw(ctx, noopNext)
    expect(ctx.state['user']).toEqual({ id: 7 })
  })

  it('res.redirect sets Location + status and blocks the chain', async () => {
    let downstreamRan = false
    const mw = expressCompat((_req, res) => res.redirect('/login'))
    const ctx = makeCtx({ method: 'GET', url: '/x', path: '/x' })
    await mw(ctx, async () => {
      downstreamRan = true
    })
    expect(downstreamRan).toBe(false)
    expect(ctx._statusCode).toBe(302)
    expect(ctx.getHeader('location')).toBe('/login')
    expect(ctx._written).toBe(true)
  })
})

describe('expressCompat — req is a real Readable', () => {
  it('streams the request body via req.on("data")/req.on("end")', async () => {
    const ctx = makeCtx({ method: 'POST', url: '/x', path: '/x', headers: { 'content-type': 'text/plain' } })
    ctx.body._attach(Readable.from([Buffer.from('hello world')]), 'text/plain', 11)

    let collected = ''
    const mw = expressCompat((req, _res, next) => {
      req.setEncoding('utf8')
      req.on('data', (c: string) => {
        collected += c
      })
      req.on('end', () => next())
    })
    await mw(ctx, noopNext)
    expect(collected).toBe('hello world')
  })

  it('req.pipe() works (the multer pattern)', async () => {
    const ctx = makeCtx({ method: 'POST', url: '/x', path: '/x' })
    ctx.body._attach(Readable.from([Buffer.from('abc'), Buffer.from('def')]), undefined, 6)

    const chunks: Buffer[] = []
    const sink = new Writable({
      write(chunk: Buffer, _enc, cb) {
        chunks.push(Buffer.from(chunk))
        cb()
      },
    })
    await new Promise<void>((resolve, reject) => {
      const mw = expressCompat((req, _res, next) => {
        sink.on('finish', () => next())
        req.on('error', reject)
        req.pipe(sink)
      })
      ;(mw(ctx, noopNext) as Promise<void>).then(resolve, reject)
    })
    expect(Buffer.concat(chunks).toString()).toBe('abcdef')
  })

  it('exposes req.ip / req.query / req.path from the context', async () => {
    const ctx = makeCtx({ method: 'GET', url: '/u?tag=a&tag=b&q=hi', path: '/u', rawQuery: 'tag=a&tag=b&q=hi' })
    let seen: { ip: unknown; query: unknown; path: unknown } | null = null
    const mw = expressCompat((req, _res, next) => {
      seen = { ip: req.ip, query: req.query, path: req.path }
      next()
    })
    await mw(ctx, noopNext)
    expect(seen!.path).toBe('/u')
    expect(seen!.query).toEqual({ tag: ['a', 'b'], q: 'hi' })
    expect(typeof seen!.ip).toBe('string')
  })

  it('exposes the route params as a copy the middleware may write to', async () => {
    const ctx = makeCtx({ method: 'GET', url: '/users/42', path: '/users/42' })
    ctx.params = { id: '42' }
    const bare = makeCtx({ method: 'GET', url: '/', path: '/' }) // the frozen "no params" object
    for (const c of [ctx, bare]) {
      await expressCompat((req, _res, next) => {
        req.params.id = Number(req.params.id ?? 7)
        next()
      })(c, noopNext)
    }
    expect(ctx.params).toEqual({ id: '42' })
    expect(bare.params).toEqual({})
  })
})

describe('expressCompat — res is a real Writable/EventEmitter', () => {
  it('emits "finish" when the middleware ends the response', async () => {
    let finishFired = false
    const mw = expressCompat((_req, res) => {
      res.on('finish', () => {
        finishFired = true
      })
      res.end('done')
    })
    const ctx = makeCtx({ method: 'GET', url: '/x', path: '/x' })
    await mw(ctx, noopNext)
    expect(finishFired).toBe(true)
    expect(ctx._written).toBe(true)
    expect(ctx._body).toEqual({ kind: 'buffer', data: Buffer.from('done') })
  })

  it('lets a response-transformer patch res.write/res.end and replays downstream through it', async () => {
    // The compression pattern: reassign res.write/res.end (no longer trapped),
    // then let the downstream handler write — its bytes flow through the patch.
    const mw = expressCompat((_req, res, next) => {
      const origWrite = res.write.bind(res)
      const origEnd = res.end.bind(res)
      res.write = (chunk: Buffer, ...rest: unknown[]): boolean =>
        origWrite(Buffer.from(String(chunk).toUpperCase()), ...(rest as [])) as boolean
      res.end = (chunk?: Buffer, ...rest: unknown[]): unknown =>
        chunk === undefined
          ? origEnd(...(rest as []))
          : origEnd(Buffer.from(String(chunk).toUpperCase()), ...(rest as []))
      next()
    })
    const downstream: IngeniumMiddleware = async (ctx: IngeniumContext) => {
      ctx.text('hi there')
    }
    const ctx = makeCtx({ method: 'GET', url: '/x', path: '/x' })
    await mw(ctx, () => downstream(ctx, noopNext) as Promise<void>)
    expect(ctx._written).toBe(true)
    expect((ctx._body as { kind: 'buffer'; data: Buffer }).data.toString()).toBe('HI THERE')
  })

  it('a transformer is told the length of the replayed body, and the context is not', async () => {
    // compression reads Content-Length when the headers are committed, to
    // apply its threshold. Express sets it in res.send(); the context has none.
    let seenAtCommit: unknown
    const mw = expressCompat((_req, res, next) => {
      const writeHead = res.writeHead
      res.writeHead = function (this: unknown, ...args: unknown[]) {
        seenAtCommit = res.getHeader('content-length')
        return writeHead.apply(this, args)
      }
      const end = res.end
      res.end = (...args: unknown[]) => end.apply(res, args) // marks it as a transformer
      next()
    })
    const ctx = makeCtx({ method: 'GET', url: '/x', path: '/x' })
    await mw(ctx, async () => ctx.text('héllo'))
    expect(seenAtCommit).toBe('6')
    expect(ctx.getHeader('content-length')).toBeUndefined()
    expect((ctx._body as { data: Buffer }).data.toString()).toBe('héllo')
  })

  it('a transformer still gets its end when the handler throws, and the error goes on', async () => {
    // express-session saves and sets its cookie in a patched res.end. Under
    // Express the error page goes through it; here the error passes it by.
    const calls: string[] = []
    const mw = expressCompat((_req, res, next) => {
      const end = res.end
      res.end = (...args: unknown[]) => {
        calls.push('end')
        res.setHeader('set-cookie', 'sid=1')
        return end.apply(res, args)
      }
      next()
    })
    const ctx = makeCtx({ method: 'GET', url: '/x', path: '/x' })
    const boom = new Error('boom')
    const started = Readable.from(['partial'])
    const run = mw(ctx, async () => {
      ctx.stream(started)
      throw boom
    })
    await expect(run).rejects.toBe(boom)
    expect(calls).toEqual(['end'])
    expect(ctx.getHeader('set-cookie')).toBe('sid=1')
    // The failed response is still there for the error boundary to discard.
    expect(ctx._body).toEqual({ kind: 'stream', data: started })
  })

  it('header listeners still run when the handler throws (response-time, cookie-session)', async () => {
    const mw = expressCompat((_req, res, next) => {
      const writeHead = res.writeHead
      res.writeHead = function (this: unknown, ...args: unknown[]) {
        res.setHeader('x-response-time', '1ms')
        return writeHead.apply(this, args)
      }
      next()
    })
    const ctx = makeCtx({ method: 'GET', url: '/x', path: '/x' })
    const boom = new Error('boom')
    await expect(mw(ctx, () => Promise.reject(boom))).rejects.toBe(boom)
    expect(ctx.getHeader('x-response-time')).toBe('1ms')
    expect(ctx._written).toBe(false)
  })

  it('on a failed request the middleware reads the status of the error, and the context keeps its own', async () => {
    // An end-patching status counter must not count a 403 as a 200.
    const seen: number[] = []
    const mw = expressCompat((_req, res, next) => {
      const end = res.end
      res.end = (...args: unknown[]) => {
        seen.push(res.statusCode)
        return end.apply(res, args)
      }
      next()
    })
    const ctx = makeCtx({ method: 'GET', url: '/x', path: '/x' })
    const denied = new IngeniumError(403, 'FORBIDDEN', 'no')
    await expect(mw(ctx, () => Promise.reject(denied))).rejects.toBe(denied)
    await expect(mw(ctx, () => Promise.reject(new Error('boom')))).rejects.toThrow('boom')
    expect(seen).toEqual([403, 500])
    // A native middleware that catches the error answers with its own status.
    expect(ctx._statusCode).toBe(200)
  })

  it.each([
    ['an observer', (res: any) => res.on('close', () => {})],
    [
      'a transformer',
      (res: any) => {
        const end = res.end
        res.end = (...args: unknown[]) => end.apply(res, args)
      },
    ],
  ])('%s that destroys res and goes on does not leave the request unanswered', async (_kind, hook) => {
    // A destroyed stream never emits 'finish', which is what the wrapper waits for.
    const mw = expressCompat((_req, res, next) => {
      hook(res)
      res.destroy()
      next()
    })
    const ctx = makeCtx({ method: 'GET', url: '/x', path: '/x' })
    await mw(ctx, async () => ctx.text('native'))
    expect(ctx._body).toEqual({ kind: 'string', data: 'native' })
    const boom = new Error('boom')
    await expect(mw(makeCtx({ method: 'GET', url: '/x', path: '/x' }), () => Promise.reject(boom))).rejects.toBe(boom)
  })

  it('a middleware that destroys res while the handler is still running is settled when it returns', async () => {
    const mw = expressCompat((_req, res, next) => {
      res.on('close', () => {})
      setTimeout(() => res.destroy(), 5)
      next()
    })
    const ctx = makeCtx({ method: 'GET', url: '/x', path: '/x' })
    await mw(ctx, async () => {
      await new Promise((resolve) => setTimeout(resolve, 30))
      ctx.text('late but whole')
    })
    expect(ctx._body).toEqual({ kind: 'string', data: 'late but whole' })
  })

  it('an observer of a natively written response sees it end like a real one', async () => {
    // pino-http decides between "completed" and "aborted" by res.writableEnded,
    // and morgan prints res.getHeader('content-length').
    const seen: unknown[] = []
    const mw = expressCompat((_req, res, next) => {
      res.on('finish', () => seen.push('finish', res.writableEnded, res.headersSent, res.statusCode, res.getHeader('content-length')))
      res.on('close', () => seen.push('close'))
      next()
    })
    const ctx = makeCtx({ method: 'GET', url: '/x', path: '/x' })
    await mw(ctx, async () => ctx.json({ ok: true }, 201))
    await new Promise((resolve) => setImmediate(resolve))
    expect(seen).toEqual(['finish', true, true, 201, '11', 'close'])
    // The response itself is untouched: the adapter adds the length on the way out.
    expect(ctx.getHeader('content-length')).toBeUndefined()
    expect(ctx._body).toEqual({ kind: 'string', data: '{"ok":true}' })
  })

  it('an observer of a response nobody has written yet is told it closed, not that it was a 200', async () => {
    const seen: unknown[] = []
    const mw = expressCompat((_req, res, next) => {
      res.on('finish', () => seen.push('finish'))
      res.on('close', () => seen.push('close', res.writableEnded, res.headersSent))
      next()
    })
    const ctx = makeCtx({ method: 'GET', url: '/nope', path: '/nope' })
    await mw(ctx, noopNext) // no route matched: the 404 is written after the chain
    await new Promise((resolve) => setImmediate(resolve))
    expect(seen).toEqual(['close', false, false])
    expect(ctx._written).toBe(false)
  })

  it('setHeader/removeHeader proxy live to the context', async () => {
    const mw = expressCompat((_req, res, next) => {
      res.setHeader('x-keep', '1')
      res.setHeader('x-drop', '2')
      res.removeHeader('x-drop')
      next()
    })
    const ctx = makeCtx({ method: 'GET', url: '/x', path: '/x' })
    await mw(ctx, noopNext)
    expect(ctx.getHeader('x-keep')).toBe('1')
    expect(ctx.getHeader('x-drop')).toBeUndefined()
  })
})

describe('expressCompat — options back-compat', () => {
  it('still accepts the deprecated allowKnownBroken option (ignored)', async () => {
    const mw = expressCompat((_req, _res, next) => next(), { allowKnownBroken: true })
    const ctx = makeCtx({ method: 'GET', url: '/x', path: '/x' })
    let ran = false
    await mw(ctx, async () => {
      ran = true
    })
    expect(ran).toBe(true)
  })
})
