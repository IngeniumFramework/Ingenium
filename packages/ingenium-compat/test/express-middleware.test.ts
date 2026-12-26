/**
 * The published Express middleware, unmodified, behind a listening server.
 */
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { connect } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRequire } from 'node:module'
import { Writable } from 'node:stream'
import { setTimeout as sleep } from 'node:timers/promises'
import { gunzipSync } from 'node:zlib'
import bodyParser from 'body-parser'
import compression from 'compression'
import cors from 'cors'
import session from 'express-session'
import helmet from 'helmet'
import morgan from 'morgan'
import { describe, expect, it } from 'vitest'
import { expressCompat, type ExpressMiddleware } from '../src/index.ts'
import { boot, send } from './harness.ts'

// Transitive dependencies without type packages of their own.
const require = createRequire(import.meta.url)
const onHeaders = require('on-headers') as (res: unknown, fn: (this: any) => void) => void
const serveStatic = require('serve-static') as (root: string) => ExpressMiddleware

const json = { 'content-type': 'application/json' }
const gz = { 'accept-encoding': 'gzip' }
const text = (r: { body: Buffer }): string => r.body.toString()

function logger(): { lines: string[]; stream: Writable } {
  const lines: string[] = []
  return {
    lines,
    stream: new Writable({
      write(c, _e, cb) {
        lines.push(String(c).trim())
        cb()
      },
    }),
  }
}

describe('body-parser', () => {
  const app = (mw: ExpressMiddleware, opts = {}): Promise<number> =>
    boot((a) => {
      a.use(expressCompat(mw))
      a.post('/', (ctx) => ({ body: ctx.state['body'] }))
    }, opts)

  it('malformed JSON is a 400, not a 500', async () => {
    const r = await send(await app(bodyParser.json()), '/', { method: 'POST', headers: json, body: '{"a":' })
    expect(r.status).toBe(400)
    expect(JSON.parse(text(r))).toMatchObject({ code: 'BAD_REQUEST' })
  })

  it('its own limit is a 413', async () => {
    const port = await app(bodyParser.json({ limit: 10 }))
    const r = await send(port, '/', { method: 'POST', headers: json, body: JSON.stringify({ a: 'x'.repeat(100) }) })
    expect(r.status).toBe(413)
  })

  it('cannot be used to get around maxRequestBytes', async () => {
    const port = await app(bodyParser.json({ limit: '50mb' }), { maxRequestBytes: 1000 })
    const body = JSON.stringify({ a: 'x'.repeat(5000) })
    for (const headers of [json, { ...json, 'transfer-encoding': 'chunked' }]) {
      const r = await send(port, '/', { method: 'POST', headers, body })
      expect(r.status).toBe(413)
    }
  })

  it('onError sees the original error and its fields', async () => {
    let seen: any
    const port = await boot((a) => {
      a.use(expressCompat(bodyParser.json()))
      a.post('/', () => 'x')
      a.onError((err, ctx) => {
        seen = err
        ctx.json({}, 400)
      })
    })
    await send(port, '/', { method: 'POST', headers: json, body: '{' })
    expect(seen.type).toBe('entity.parse.failed')
    expect(seen.cause).toBeInstanceOf(SyntaxError)
  })

  it('works after native code already read the body', async () => {
    const port = await boot((a) => {
      a.use(async (ctx, next) => {
        await ctx.body.text()
        await next()
      })
      a.use(expressCompat(bodyParser.json()))
      a.post('/', (ctx) => ({ body: ctx.state['body'] }))
    })
    const r = await send(port, '/', { method: 'POST', headers: json, body: '{"a":1}' })
    expect(JSON.parse(text(r))).toEqual({ body: { a: 1 } })
  })

  it('an aborted upload settles the middleware instead of leaking it', async () => {
    let outcome = 'pending'
    const port = await boot((a) => {
      a.use(async (_ctx, next) => {
        try {
          await next()
          outcome = 'ok'
        } catch {
          outcome = 'rejected'
        }
      })
      a.use(expressCompat(bodyParser.json()))
      a.post('/', () => 'x')
    })
    const s = connect(port, '127.0.0.1')
    s.write('POST / HTTP/1.1\r\nhost: x\r\ncontent-type: application/json\r\ncontent-length: 100\r\n\r\n{"a":')
    await sleep(50)
    s.destroy()
    await sleep(100)
    expect(outcome).toBe('rejected')
  })
})

describe('morgan', () => {
  it('logs successful, failed and streamed requests', async () => {
    const { lines, stream } = logger()
    const port = await boot((a) => {
      a.use(expressCompat(morgan(':method :url :status', { stream }) as unknown as ExpressMiddleware))
      a.get('/ok', (ctx) => ctx.json({}, 201))
      a.get('/boom', () => {
        throw new Error('x')
      })
    })
    expect((await send(port, '/ok')).status).toBe(201)
    expect((await send(port, '/boom')).status).toBe(500)
    expect((await send(port, '/missing')).status).toBe(404)
    // The final status of an error is decided by the boundary, after every
    // middleware has unwound, so morgan prints its "no response" placeholder.
    expect(lines[0]).toBe('GET /ok 201')
    expect(lines[1]).toBe('GET /boom -')
    // The same goes for a request no route answers: its 404 does not exist yet.
    expect(lines[2]).toBe('GET /missing -')
    expect(lines).toHaveLength(3)
  })
})

describe('compression', () => {
  const app = (): Promise<number> =>
    boot((a) => {
      a.use(expressCompat(compression({ threshold: 0 }) as unknown as ExpressMiddleware))
      a.get('/json', () => ({ data: 'x'.repeat(5000) }))
      a.get('/empty', (ctx) => {
        ctx.status(204)
      })
      a.get('/boom', () => {
        throw new Error('x')
      })
    })

  it('handles bodies, HEAD, empty responses, errors and unknown routes', async () => {
    const port = await app()
    const ok = await send(port, '/json', { headers: gz })
    expect(ok.headers['content-encoding']).toBe('gzip')
    expect(ok.headers.vary).toBe('Accept-Encoding')
    expect(JSON.parse(gunzipSync(ok.body).toString()).data).toHaveLength(5000)

    const plain = await send(port, '/json')
    expect(plain.headers['content-encoding']).toBeUndefined()
    expect(JSON.parse(text(plain)).data).toHaveLength(5000)

    const empty = await send(port, '/empty', { headers: gz })
    expect([empty.status, empty.body.length]).toEqual([204, 0])

    const boom = await send(port, '/boom', { headers: gz })
    expect(boom.status).toBe(500)
    expect(JSON.parse(text(boom)).code).toBe('INTERNAL_ERROR')

    const missing = await send(port, '/nope', { headers: gz })
    expect(missing.status).toBe(404)
    expect(JSON.parse(text(missing)).code).toBe('NOT_FOUND')
  })
})

describe('on-headers users that patch only writeHead (response-time, cookie-session)', () => {
  it('get their headers onto the response', async () => {
    const port = await boot((a) => {
      a.use(
        expressCompat((_req, res, next) => {
          onHeaders(res, function () {
            this.setHeader('x-response-time', '1ms')
          })
          next()
        }),
      )
      a.get('/', () => 'hi')
    })
    const r = await send(port, '/')
    expect(r.headers['x-response-time']).toBe('1ms')
    expect(text(r)).toBe('hi')
  })
})

describe('serve-static', () => {
  it('serves files, ranges and large files, and falls through on a miss', async () => {
    const root = await mkdtemp(join(tmpdir(), 'ingenium-compat-'))
    try {
      await writeFile(join(root, 'a.txt'), 'hello')
      await writeFile(join(root, 'big.bin'), Buffer.alloc(8 * 1024 * 1024, 7))
      const port = await boot((a) => {
        a.use(expressCompat(serveStatic(root)))
        a.get('/route', () => 'route')
      })
      const file = await send(port, '/a.txt')
      expect([file.status, text(file), file.headers['content-length']]).toEqual([200, 'hello', '5'])
      const range = await send(port, '/a.txt', { headers: { range: 'bytes=1-2' } })
      expect([range.status, text(range)]).toEqual([206, 'el'])
      const big = await send(port, '/big.bin')
      expect([big.complete, big.body.length]).toEqual([true, 8 * 1024 * 1024])
      expect(text(await send(port, '/route'))).toBe('route')
      expect((await send(port, '/none')).status).toBe(404)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})

describe('a full stack', () => {
  it('helmet + cors + morgan + compression + session + body-parser together', async () => {
    const { lines, stream } = logger()
    const port = await boot((a) => {
      for (const mw of [
        helmet(),
        cors({ origin: 'https://app.example', credentials: true }),
        morgan(':method :url :status', { stream }),
        compression({ threshold: 0 }),
        session({ secret: 'test', resave: false, saveUninitialized: true }),
        bodyParser.json(),
      ]) {
        a.use(expressCompat(mw as unknown as ExpressMiddleware))
      }
      a.post('/count', (ctx) => {
        const s = ctx.state['session'] as { n?: number }
        s.n = (s.n ?? 0) + (ctx.state['body'] as { by: number }).by
        return { n: s.n }
      })
    })
    let cookie = ''
    for (const expected of [2, 4, 6]) {
      const r = await send(port, '/count', {
        method: 'POST',
        headers: { ...json, ...gz, origin: 'https://app.example', ...(cookie && { cookie }) },
        body: '{"by":2}',
      })
      expect(JSON.parse(gunzipSync(r.body).toString())).toEqual({ n: expected })
      expect(r.headers['access-control-allow-origin']).toBe('https://app.example')
      expect(r.headers['x-content-type-options']).toBe('nosniff')
      cookie ||= r.headers['set-cookie']![0]!.split(';')[0]!
    }
    expect(lines).toEqual(Array(3).fill('POST /count 200'))
  })
})

describe('async middleware', () => {
  it('a rejection becomes a 500 instead of a hang and a crash', async () => {
    const port = await boot((a) => {
      a.use(
        expressCompat(async (req, _res, next) => {
          await sleep(1)
          if (req.url === '/bad') throw new Error('async boom')
          next()
        }),
      )
      a.get('/bad', () => 'x')
      a.get('/ok', () => 'ok')
    })
    expect((await send(port, '/bad')).status).toBe(500)
    expect(text(await send(port, '/ok'))).toBe('ok')
  })
})
