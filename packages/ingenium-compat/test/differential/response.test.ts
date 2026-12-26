/**
 * Middleware that transforms, observes or times the response.
 */
import { createRequire } from 'node:module'
import { Writable } from 'node:stream'
import { setTimeout as sleep } from 'node:timers/promises'
import { gunzipSync, brotliDecompressSync } from 'node:zlib'
import compression from 'compression'
import morgan from 'morgan'
import { pinoHttp } from 'pino-http'
import { describe, expect, it } from 'vitest'
import type { ExpressMiddleware } from '../../src/index.ts'
import { bootPair, logged, type Route, type Stack } from './pair.ts'

const require = createRequire(import.meta.url)
const timeout = require('connect-timeout') as (time: string | number, opts?: object) => ExpressMiddleware
const errorhandler = require('errorhandler') as (opts?: object) => (...args: unknown[]) => unknown

const mw = (m: unknown): ExpressMiddleware => m as ExpressMiddleware

function sink(): { lines: string[]; stream: Writable } {
  const lines: string[] = []
  const stream = new Writable({
    write(chunk, _enc, cb) {
      lines.push(...String(chunk).split('\n').filter(Boolean))
      cb()
    },
  })
  return { lines, stream }
}

const routes: Route[] = [
  { method: 'get', path: '/json', handler: () => ({ json: { data: 'x'.repeat(4000) } }) },
  { method: 'get', path: '/small', handler: () => ({ text: 'tiny' }) },
  { method: 'get', path: '/small-json', handler: () => ({ json: { a: 1 } }) },
  { method: 'get', path: '/image', handler: () => ({ headers: { 'content-type': 'image/png' }, text: 'x'.repeat(4000) }) },
  { method: 'get', path: '/no-transform', handler: () => ({ headers: { 'cache-control': 'no-transform' }, text: 'x'.repeat(4000) }) },
  { method: 'get', path: '/empty', handler: () => ({ status: 204 }) },
  { method: 'post', path: '/made', handler: () => ({ status: 201, json: { made: true } }) },
  {
    method: 'get',
    path: '/boom',
    handler: () => {
      throw new Error('boom')
    },
  },
]

describe('compression', () => {
  it('compresses what Express compresses and leaves alone what Express leaves alone', async () => {
    const pair = await bootPair(() => ({ use: [mw(compression())], routes }))
    for (const encoding of ['gzip', 'br', 'deflate', 'gzip, br', 'identity']) {
      const r = await pair.same('/json', { headers: { 'accept-encoding': encoding } })
      const expected = encoding === 'identity' ? undefined : encoding === 'gzip, br' ? 'br' : encoding
      expect(r.headers['content-encoding']).toBe(expected)
    }
    const gz = await pair.same('/json', { headers: { 'accept-encoding': 'gzip' } })
    expect(JSON.parse(gunzipSync(gz.body).toString()).data).toHaveLength(4000)
    const br = await pair.same('/json', { headers: { 'accept-encoding': 'br' } })
    expect(JSON.parse(brotliDecompressSync(br.body).toString()).data).toHaveLength(4000)

    // Below the threshold, not compressible, no-transform, no body, and no Accept-Encoding.
    for (const path of ['/small', '/small-json', '/image', '/no-transform', '/empty']) {
      const r = await pair.same(path, { headers: { 'accept-encoding': 'gzip' } })
      expect(r.headers['content-encoding']).toBeUndefined()
    }
    await pair.same('/json')
    await pair.same('/json', { method: 'HEAD', headers: { 'accept-encoding': 'gzip' } })
  })

  it('caveat: error and "not found" replies are written after the middleware has returned, uncompressed', async () => {
    const pair = await bootPair(() => ({ use: [mw(compression({ threshold: 0 }))], routes }))
    for (const [path, status, code] of [
      ['/boom', 500, 'INTERNAL_ERROR'],
      ['/missing', 404, 'NOT_FOUND'],
    ] as const) {
      const both = await pair.send(path, { headers: { 'accept-encoding': 'gzip' } })
      expect([both.express.status, both.ingenium.status]).toEqual([status, status])
      expect([both.express.headers['content-encoding'], both.express.headers.vary]).toEqual(['gzip', 'Accept-Encoding'])
      expect([both.ingenium.headers['content-encoding'], both.ingenium.headers.vary]).toEqual([undefined, undefined])
      expect(JSON.parse(both.ingenium.body.toString()).code).toBe(code)
    }
  })
})

describe('morgan', () => {
  it('writes the same log lines as under Express', async () => {
    const logs = { express: sink(), ingenium: sink() }
    let side: 'express' | 'ingenium' = 'express'
    const pair = await bootPair(() => {
      const { stream } = logs[side]
      side = 'ingenium'
      return {
        use: [mw(morgan(':method :url :status :res[content-length] :res[content-type] :req[x-id] HTTP/:http-version', { stream }))],
        routes,
      }
    })
    await pair.send('/small', { headers: { 'x-id': 'a1' } })
    await pair.send('/made?x=1', { method: 'POST' })
    await pair.send('/empty')
    await Promise.all([logged(logs.express.lines, 3), logged(logs.ingenium.lines, 3)])
    expect(logs.express.lines).toEqual([
      'GET /small 200 4 text/plain; charset=utf-8 a1 HTTP/1.1',
      'POST /made?x=1 201 13 application/json; charset=utf-8 - HTTP/1.1',
      'GET /empty 204 - - - HTTP/1.1',
    ])
    expect(logs.ingenium.lines).toEqual(logs.express.lines)
  })

  it('around compression it prints no content length, as under Express', async () => {
    const logs = { express: sink(), ingenium: sink() }
    let side: 'express' | 'ingenium' = 'express'
    const pair = await bootPair(() => {
      const { stream } = logs[side]
      side = 'ingenium'
      return { use: [mw(morgan(':url :res[content-length] :res[content-encoding]', { stream })), mw(compression())], routes }
    })
    await pair.same('/json', { headers: { 'accept-encoding': 'gzip' } })
    await pair.same('/small', { headers: { 'accept-encoding': 'gzip' } })
    await Promise.all([logged(logs.express.lines, 2), logged(logs.ingenium.lines, 2)])
    expect(logs.express.lines).toEqual(['/json - gzip', '/small 4 -'])
    expect(logs.ingenium.lines).toEqual(logs.express.lines)
  })

  it('caveat: mounted inside compression, it logs the length before compression', async () => {
    const logs = { express: sink(), ingenium: sink() }
    let side: 'express' | 'ingenium' = 'express'
    const pair = await bootPair(() => {
      const { stream } = logs[side]
      side = 'ingenium'
      return { use: [mw(compression()), mw(morgan(':url :res[content-length]', { stream }))], routes }
    })
    const r = await pair.same('/json', { headers: { 'accept-encoding': 'gzip' } })
    expect(r.headers['content-encoding']).toBe('gzip')
    await Promise.all([logged(logs.express.lines, 1), logged(logs.ingenium.lines, 1)])
    expect(logs.express.lines).toEqual(['/json -'])
    // The logger's turn ends before the compressor's begins.
    expect(logs.ingenium.lines).toEqual(['/json 4011'])
  })

  it('caveat: a request that fails, or that no route answers, is logged without a status', async () => {
    const logs = { express: sink(), ingenium: sink() }
    let side: 'express' | 'ingenium' = 'express'
    const pair = await bootPair(() => {
      const { stream } = logs[side]
      side = 'ingenium'
      return { use: [mw(morgan(':method :url :status', { stream }))], routes }
    })
    await pair.same('/boom', { compareBody: false })
    await pair.same('/missing', { compareBody: false })
    await Promise.all([logged(logs.express.lines, 2), logged(logs.ingenium.lines, 2)])
    expect(logs.express.lines).toEqual(['GET /boom 500', 'GET /missing 404'])
    // The status is chosen by the error boundary, after every middleware has
    // returned. morgan prints its placeholder instead of a status that is wrong.
    expect(logs.ingenium.lines).toEqual(['GET /boom -', 'GET /missing -'])
  })
})

describe('pino-http', () => {
  const run = async (): Promise<{ express: Array<Record<string, any>>; ingenium: Array<Record<string, any>> }> => {
    const logs = { express: sink(), ingenium: sink() }
    let side: 'express' | 'ingenium' = 'express'
    const pair = await bootPair(() => {
      const { stream } = logs[side]
      side = 'ingenium'
      return {
        use: [mw(pinoHttp({ genReqId: (req) => req.headers['x-request-id'] ?? 'none' }, stream))],
        routes: [
          ...routes,
          {
            method: 'get',
            path: '/log',
            handler: ({ bag }) => {
              bag.log.info({ step: 'route' }, 'from the route')
              return { json: { id: bag.id } }
            },
          },
        ],
      }
    })
    await pair.same('/log?x=1', { headers: { 'x-request-id': 'r-1', 'user-agent': 'test' } })
    await pair.same('/made', { method: 'POST' })
    await pair.same('/empty')
    await pair.same('/missing', { compareBody: false })
    await pair.same('/boom', { compareBody: false })
    await Promise.all([logged(logs.express.lines, 6), logged(logs.ingenium.lines, 6)])
    const parse = (lines: string[]): Array<Record<string, any>> => lines.map((l) => JSON.parse(l))
    return { express: parse(logs.express.lines), ingenium: parse(logs.ingenium.lines) }
  }
  /** What a log line says, without the fields that are new on every run. */
  const gist = (line: Record<string, any>): unknown => ({
    level: line.level,
    msg: line.msg,
    step: line.step,
    reqId: line.req?.id,
    method: line.req?.method,
    url: line.req?.url,
    query: line.req?.query,
    userAgent: line.req?.headers?.['user-agent'],
    status: line.res?.statusCode,
    contentType: line.res?.headers?.['content-type'],
  })

  it('req.log, req.id and the completion lines match Express', async () => {
    const logs = await run()
    const json = 'application/json; charset=utf-8'
    const first = { reqId: 'r-1', method: 'GET', url: '/log?x=1', query: { x: '1' }, userAgent: 'test' }
    expect(logs.express.slice(0, 4).map(gist)).toEqual([
      { level: 30, msg: 'from the route', step: 'route', ...first },
      { level: 30, msg: 'request completed', ...first, status: 200, contentType: json },
      { level: 30, msg: 'request completed', reqId: 'none', method: 'POST', url: '/made', query: {}, status: 201, contentType: json },
      { level: 30, msg: 'request completed', reqId: 'none', method: 'GET', url: '/empty', query: {}, status: 204 },
    ])
    expect(logs.ingenium.slice(0, 4).map(gist)).toEqual(logs.express.slice(0, 4).map(gist))
    for (const line of logs.ingenium.slice(1, 4)) expect(typeof line.responseTime).toBe('number')
  })

  it('caveat: a request that fails, or that no route answers, is logged with no status', async () => {
    const logs = await run()
    expect(logs.express.slice(4).map(gist)).toMatchObject([
      { msg: 'request completed', url: '/missing', status: 404 },
      { msg: 'request errored', url: '/boom', status: 500 },
    ])
    expect(logs.ingenium.slice(4).map(gist)).toMatchObject([
      { msg: 'request aborted', url: '/missing', status: null },
      { msg: 'request errored', url: '/boom', status: null },
    ])
  })
})

describe('connect-timeout', () => {
  const stack = (): Stack => ({
    use: [timeout(60)],
    routes: [
      { method: 'get', path: '/fast', handler: ({ bag }) => ({ json: { timedout: bag.timedout } }) },
      {
        method: 'get',
        path: '/slow',
        handler: async ({ bag }) => {
          await sleep(200)
          return { headers: { 'x-late': '1' }, json: { timedout: bag.timedout } }
        },
      },
    ],
  })

  it('answers 503 when the route is too slow, and the late answer is dropped', async () => {
    const pair = await bootPair(stack)
    const fast = await pair.same('/fast')
    expect(JSON.parse(fast.body.toString())).toEqual({ timedout: false })
    const slow = await pair.same('/slow', { compareBody: false })
    expect(slow.status).toBe(503)
    expect(slow.headers['x-late']).toBeUndefined()
    // The late route must not leak into the next request on the same server.
    await sleep(250)
    const next = await pair.same('/fast')
    expect(next.headers['x-late']).toBeUndefined()
  })
})

describe('errorhandler', () => {
  it('not supported: an (err, req, res, next) middleware is refused when it is wrapped', async () => {
    const { expressCompat } = await import('../../src/index.ts')
    expect(() => expressCompat(errorhandler() as ExpressMiddleware)).toThrow(/error-handling middleware/)
  })
})
