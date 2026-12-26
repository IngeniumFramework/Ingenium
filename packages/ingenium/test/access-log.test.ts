/**
 * `accessLog()`: exactly one record per request, whichever way the request
 * ends, and nothing in it that the app did not ask for.
 */
import { get as httpGet, request as httpRequest, type IncomingMessage } from 'node:http'
import { connect as h2connect } from 'node:http2'
import { PassThrough, Readable } from 'node:stream'
import { afterEach, describe, expect, expectTypeOf, it, vi } from 'vitest'
import {
  accessLog,
  Http2cAdapter,
  IngeniumApp,
  IngeniumContext,
  IngeniumError,
  requestId,
  Router,
  sse,
  type AccessLogger,
  type AccessLogOptions,
  type AccessLogRecord,
  type IngeniumAppOptions,
  type SseStream,
} from '../src/index.ts'
import type { ListeningServer } from '../src/transport/types.ts'
import { delay, rawConnect, until } from './transport-helpers.ts'

type Logged = AccessLogRecord & { level: 'info' | 'warn' | 'error'; message: string }

/** The test double the interface promises is enough. */
function recorder(): { records: Logged[]; logger: AccessLogger } {
  const records: Logged[] = []
  const at = (level: Logged['level']) => (record: AccessLogRecord, message: string) =>
    void records.push({ ...record, level, message })
  return { records, logger: { info: at('info'), warn: at('warn'), error: at('error') } }
}

async function logged(
  appOptions: IngeniumAppOptions = {},
  logOptions: AccessLogOptions = {},
): Promise<{ app: IngeniumApp; records: Logged[] }> {
  const { records, logger } = recorder()
  const app = new IngeniumApp(appOptions)
  await app.register(accessLog({ logger, ...logOptions }))
  return { app, records }
}

const servers: ListeningServer[] = []
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => s.close({ gracefulTimeoutMs: 20 })))
})
async function listen(app: IngeniumApp): Promise<number> {
  const server = await app.listen(0)
  servers.push(server)
  return server.port
}

/** GET that resolves as soon as the response headers are in. */
function open(port: number, path: string): Promise<IncomingMessage> {
  return new Promise((resolve, reject) => {
    httpGet({ port, path, host: '127.0.0.1', agent: false }, resolve).on('error', reject)
  })
}

async function drain(res: IncomingMessage): Promise<string> {
  let body = ''
  for await (const chunk of res) body += String(chunk)
  return body
}

/** Long enough for a second record to show up if one were coming. */
const SETTLE_MS = 60

/**
 * Resolves once the server has noticed that the client of `ctx` is gone, so
 * that the abort tests do not race a fixed sleep against the socket teardown.
 */
function clientLeft(ctx: IngeniumContext): Promise<void> {
  const source = ctx.body._source as unknown as {
    destroyed?: boolean
    socket?: { destroyed?: boolean }
  }
  // HTTP/1: the connection. The request object itself also counts as destroyed
  // once its body has been read, client or no client. HTTP/2: the stream.
  const gone = (): boolean =>
    source.socket !== undefined ? source.socket.destroyed === true : source.destroyed === true
  return until(gone)
}

// ───────────────────────────────────────────────────────────────────────────
// Every ending, exactly one record
// ───────────────────────────────────────────────────────────────────────────

describe('accessLog: one record per request, in every ending', () => {
  it('normal response', async () => {
    const { app, records } = await logged()
    app.get('/users/:id', (ctx) => ({ id: ctx.params.id }))
    const res = await app.inject({ url: '/users/42?expand=posts' })
    expect(res.status).toBe(200)
    expect(records).toHaveLength(1)
    expect(records[0]).toEqual({
      level: 'info',
      message: 'request',
      method: 'GET',
      path: '/users/42',
      route: '/users/:id',
      status: 200,
      durationMs: expect.any(Number),
      bytes: Buffer.byteLength(res.body),
      outcome: 'ok',
    })
    expect(records[0]!.durationMs).toBeGreaterThanOrEqual(0)
  })

  it('thrown error: the status the error boundary chose, not 200', async () => {
    const { app, records } = await logged()
    app.get('/boom', () => {
      throw new TypeError('secret detail: postgres://user:hunter2@db/prod')
    })
    const res = await app.inject({ url: '/boom' })
    expect(res.status).toBe(500)
    expect(records).toHaveLength(1)
    expect(records[0]).toMatchObject({
      level: 'error',
      route: '/boom',
      status: 500,
      outcome: 'error',
      error: 'TypeError',
      bytes: Buffer.byteLength(res.body),
    })
    // The message of the error is not for the log.
    expect(JSON.stringify(records[0])).not.toContain('hunter2')
  })

  it('thrown 4xx: logged by code, as a warning, and not as a server error', async () => {
    const { app, records } = await logged()
    app.post('/items', () => {
      throw new IngeniumError(409, 'CONFLICT', 'already exists')
    })
    await app.inject({ method: 'POST', url: '/items' })
    expect(records).toHaveLength(1)
    expect(records[0]).toMatchObject({ level: 'warn', status: 409, outcome: 'ok', error: 'CONFLICT' })
  })

  it('thrown error answered by app.onError: the status that handler chose', async () => {
    const { app, records } = await logged()
    app.onError((_err, ctx) => ctx.json({ sorry: true }, 418))
    app.get('/boom', () => {
      throw new Error('boom')
    })
    const res = await app.inject({ url: '/boom' })
    expect(res.status).toBe(418)
    expect(records).toHaveLength(1)
    expect(records[0]).toMatchObject({ status: 418, outcome: 'ok', error: 'Error' })
  })

  it('ctx.halt() is an answer, not an error', async () => {
    const { app, records } = await logged()
    app.get('/gone', (ctx) => ctx.halt(410, 'gone'))
    await app.inject({ url: '/gone' })
    expect(records).toHaveLength(1)
    expect(records[0]).toMatchObject({ status: 410, outcome: 'ok', level: 'warn' })
    expect(records[0]).not.toHaveProperty('error')
  })

  it('requestTimeoutMs: logged at the timeout, though the handler never returns', async () => {
    const { app, records } = await logged({ requestTimeoutMs: 40 })
    app.get('/hang/:id', () => new Promise(() => {}))
    const res = await app.inject({ url: '/hang/7' })
    expect(res.status).toBe(503)
    expect(records).toHaveLength(1)
    expect(records[0]).toMatchObject({
      level: 'error',
      route: '/hang/:id',
      path: '/hang/7',
      status: 503,
      outcome: 'timeout',
      error: 'REQUEST_TIMEOUT',
    })
    // Measured up to the timeout, with slack for coarse timers.
    expect(records[0]!.durationMs).toBeGreaterThanOrEqual(20)
  })

  it('requestTimeoutMs: the orphaned handler finishing later adds nothing', async () => {
    const warn = vi.spyOn(process, 'emitWarning').mockImplementation(() => {})
    try {
      const { app, records } = await logged({ requestTimeoutMs: 20 })
      let finished = false
      app.get('/slow', async (ctx) => {
        await delay(50)
        finished = true
        ctx.json({ late: true })
      })
      const res = await app.inject({ url: '/slow' })
      expect(res.status).toBe(503)
      await until(() => finished)
      await delay(SETTLE_MS)
      expect(records).toHaveLength(1)
      expect(records[0]).toMatchObject({ status: 503, outcome: 'timeout' })
    } finally {
      warn.mockRestore()
    }
  })

  it('requestTimeoutMs: an error handler that hangs is a timeout as well', async () => {
    const warn = vi.spyOn(process, 'emitWarning').mockImplementation(() => {})
    try {
      const { app, records } = await logged({ requestTimeoutMs: 20 })
      app.onError(() => new Promise(() => {}))
      app.get('/boom', () => {
        throw new Error('boom')
      })
      const res = await app.inject({ url: '/boom' })
      expect(res.status).toBe(500)
      expect(records).toHaveLength(1)
      expect(records[0]).toMatchObject({ status: 500, outcome: 'timeout', error: 'Error' })
    } finally {
      warn.mockRestore()
    }
  })

  it('404: no route matched', async () => {
    const { app, records } = await logged()
    app.get('/', () => 'home')
    const res = await app.inject({ url: '/nope/123' })
    expect(res.status).toBe(404)
    expect(records).toHaveLength(1)
    expect(records[0]).toMatchObject({
      level: 'warn',
      path: '/nope/123',
      route: null,
      status: 404,
      outcome: 'ok',
      error: 'NOT_FOUND',
    })
  })

  it('404 when the app also has middleware (the fallback chain runs)', async () => {
    const { app, records } = await logged()
    app.use((_ctx, next) => next())
    const res = await app.inject({ url: '/nope' })
    expect(res.status).toBe(404)
    expect(records).toHaveLength(1)
    expect(records[0]).toMatchObject({ route: null, status: 404 })
  })

  it('405: the path exists for another method', async () => {
    const { app, records } = await logged()
    app.get('/only-get', () => 'x')
    await app.inject({ method: 'DELETE', url: '/only-get' })
    expect(records).toHaveLength(1)
    expect(records[0]).toMatchObject({ method: 'DELETE', route: null, status: 405, error: 'METHOD_NOT_ALLOWED' })
  })

  it('client abort over HTTP/1: logged as aborted when the handler finishes', async () => {
    const { app, records } = await logged()
    let entered = false
    app.get('/slow', async (ctx) => {
      entered = true
      await clientLeft(ctx)
      return 'too late'
    })
    const client = await rawConnect(await listen(app), 'GET /slow HTTP/1.1\r\nHost: x\r\n\r\n')
    await until(() => entered)
    // Still in flight: nothing is logged while the handler is working.
    expect(records).toHaveLength(0)
    client.socket.destroy()
    await until(() => records.length > 0)
    await delay(SETTLE_MS)
    expect(records).toHaveLength(1)
    expect(records[0]).toMatchObject({ level: 'info', route: '/slow', status: 200, outcome: 'aborted' })
  })

  it('client abort over HTTP/1 after the body was read in full', async () => {
    const { app, records } = await logged()
    let read = false
    app.post('/slow', async (ctx) => {
      const body = await ctx.body.text()
      read = true
      await clientLeft(ctx)
      return body
    })
    const client = await rawConnect(
      await listen(app),
      'POST /slow HTTP/1.1\r\nHost: x\r\nContent-Length: 3\r\n\r\nabc',
    )
    await until(() => read)
    client.socket.destroy()
    await until(() => records.length > 0)
    await delay(SETTLE_MS)
    expect(records).toHaveLength(1)
    expect(records[0]).toMatchObject({ outcome: 'aborted', status: 200 })
  })

  it('client abort over HTTP/2: a reset stream', async () => {
    const { records, logger } = recorder()
    const app = new IngeniumApp({ transport: new Http2cAdapter() })
    await app.register(accessLog({ logger }))
    let entered = false
    app.get('/slow', async (ctx) => {
      entered = true
      await clientLeft(ctx)
      return 'too late'
    })
    const session = h2connect(`http://127.0.0.1:${await listen(app)}`)
    session.on('error', () => {})
    try {
      const stream = session.request({ ':path': '/slow' })
      stream.on('error', () => {})
      await until(() => entered)
      stream.close()
      await until(() => records.length > 0)
      await delay(SETTLE_MS)
      expect(records).toHaveLength(1)
      expect(records[0]).toMatchObject({ route: '/slow', outcome: 'aborted' })
    } finally {
      session.destroy()
    }
  })

  it('a completed request is not mistaken for an aborted one (keep-alive, then close)', async () => {
    const { app, records } = await logged()
    app.get('/', () => 'ok')
    const client = await rawConnect(await listen(app), 'GET / HTTP/1.1\r\nHost: x\r\n\r\n')
    await until(() => client.received.includes('ok'))
    client.socket.destroy()
    await delay(SETTLE_MS)
    expect(records).toHaveLength(1)
    expect(records[0]).toMatchObject({ outcome: 'ok', status: 200 })
  })

  it('streaming response: logged when the stream ends, not when the headers go out', async () => {
    const { app, records } = await logged()
    const body = new PassThrough()
    app.get('/download', (ctx) => ctx.stream(body, 'text/plain'))
    const port = await listen(app)

    body.write('first chunk\n')
    const res = await open(port, '/download')
    expect(res.statusCode).toBe(200)
    await new Promise<void>((resolve) => res.once('data', () => resolve()))
    // Headers and a chunk are with the client, and the request is not over.
    await delay(SETTLE_MS)
    expect(records).toHaveLength(0)

    body.end('last chunk\n')
    expect(await drain(res)).toContain('last chunk')
    await until(() => records.length > 0)
    await delay(SETTLE_MS)
    expect(records).toHaveLength(1)
    expect(records[0]).toMatchObject({ level: 'info', route: '/download', status: 200, outcome: 'ok', bytes: null })
    // Measured to the end of the stream, with slack for coarse timers.
    expect(records[0]!.durationMs).toBeGreaterThanOrEqual(SETTLE_MS / 2)
  })

  it('streaming response with a declared Content-Length reports that size', async () => {
    const { app, records } = await logged()
    app.get('/file', (ctx) => {
      ctx.set('content-length', '5')
      ctx.stream(Readable.from([Buffer.from('hello')]), 'text/plain')
    })
    const res = await app.inject({ url: '/file' })
    expect(res.body).toBe('hello')
    await until(() => records.length > 0)
    expect(records).toHaveLength(1)
    expect(records[0]).toMatchObject({ outcome: 'ok', bytes: 5 })
  })

  it('streaming response returned from the handler, through inject()', async () => {
    const { app, records } = await logged()
    app.get('/gen', () => Readable.from(['a', 'b', 'c']))
    const res = await app.inject({ url: '/gen' })
    expect(res.body).toBe('abc')
    await until(() => records.length > 0)
    await delay(SETTLE_MS)
    expect(records).toHaveLength(1)
    expect(records[0]).toMatchObject({ route: '/gen', outcome: 'ok' })
  })

  it('streaming response: the client disconnects part way', async () => {
    const { app, records } = await logged()
    const body = new PassThrough()
    app.get('/download', (ctx) => ctx.stream(body, 'text/plain'))
    const port = await listen(app)
    body.write('first chunk\n')
    const res = await open(port, '/download')
    await new Promise<void>((resolve) => res.once('data', () => resolve()))
    expect(records).toHaveLength(0)
    res.destroy()
    await until(() => records.length > 0)
    await delay(SETTLE_MS)
    expect(records).toHaveLength(1)
    expect(records[0]).toMatchObject({ level: 'info', status: 200, outcome: 'aborted', bytes: null })
    expect(body.destroyed).toBe(true)
  })

  it('streaming response: the source fails part way', async () => {
    const warn = vi.spyOn(process, 'emitWarning').mockImplementation(() => {})
    try {
      const { app, records } = await logged()
      const body = new PassThrough()
      app.get('/download', (ctx) => ctx.stream(body, 'text/plain'))
      const port = await listen(app)
      body.write('first chunk\n')
      const res = await open(port, '/download')
      res.on('error', () => {})
      await new Promise<void>((resolve) => res.once('data', () => resolve()))
      body.destroy(new RangeError('disk gone'))
      await until(() => records.length > 0)
      await delay(SETTLE_MS)
      expect(records).toHaveLength(1)
      expect(records[0]).toMatchObject({ level: 'error', status: 200, outcome: 'error', error: 'RangeError' })
    } finally {
      warn.mockRestore()
    }
  })

  it('a stream the handler itself destroyed is an error, not a client abort', async () => {
    const warn = vi.spyOn(process, 'emitWarning').mockImplementation(() => {})
    try {
      const { app, records } = await logged()
      app.get('/broken', (ctx) => {
        const body = new PassThrough()
        body.destroy()
        ctx.stream(body, 'text/plain')
      })
      const res = await open(await listen(app), '/broken')
      // The transport had nothing to send and answered for the app.
      expect(res.statusCode).toBe(500)
      await drain(res)
      await until(() => records.length > 0)
      await delay(SETTLE_MS)
      expect(records).toHaveLength(1)
      expect(records[0]).toMatchObject({ level: 'error', route: '/broken', outcome: 'error' })
    } finally {
      warn.mockRestore()
    }
  })

  it('SSE: logged when the server closes the event stream', async () => {
    const { app, records } = await logged()
    let events: SseStream | undefined
    app.get('/events', (ctx) => {
      events = sse(ctx)
      events.send({ event: 'hello', data: { n: 1 } })
    })
    const res = await open(await listen(app), '/events')
    expect(res.headers['content-type']).toContain('text/event-stream')
    await new Promise<void>((resolve) => res.once('data', () => resolve()))
    events!.send('still open')
    await delay(SETTLE_MS)
    expect(records).toHaveLength(0)

    events!.close()
    await drain(res)
    await until(() => records.length > 0)
    await delay(SETTLE_MS)
    expect(records).toHaveLength(1)
    expect(records[0]).toMatchObject({ route: '/events', status: 200, outcome: 'ok' })
  })

  it('SSE: logged as aborted when the client goes away', async () => {
    const { app, records } = await logged()
    let events: SseStream | undefined
    app.get('/events', (ctx) => {
      events = sse(ctx)
      events.send('one')
    })
    const res = await open(await listen(app), '/events')
    await new Promise<void>((resolve) => res.once('data', () => resolve()))
    expect(records).toHaveLength(0)
    res.destroy()
    await until(() => records.length > 0)
    await delay(SETTLE_MS)
    expect(records).toHaveLength(1)
    expect(records[0]).toMatchObject({ level: 'info', route: '/events', outcome: 'aborted' })
    expect(events!.closed).toBe(true)
  })

  it('HEAD of a streaming route: the unsent stream is not an abort', async () => {
    const { app, records } = await logged()
    app.get('/download', (ctx) => ctx.stream(Readable.from(['x']), 'text/plain'))
    const res = await app.inject({ method: 'HEAD', url: '/download' })
    expect(res.status).toBe(200)
    await delay(SETTLE_MS)
    expect(records).toHaveLength(1)
    expect(records[0]).toMatchObject({ method: 'HEAD', route: '/download', outcome: 'ok', bytes: 0 })
  })

  it('a request over a real socket, start to finish', async () => {
    const { app, records } = await logged()
    app.use(requestId())
    app.get('/hello/:name', (ctx) => `hi ${ctx.params.name}`)
    const res = await open(await listen(app), '/hello/ada?x=1')
    expect(await drain(res)).toBe('hi ada')
    await until(() => records.length > 0)
    expect(records).toHaveLength(1)
    expect(records[0]).toMatchObject({
      route: '/hello/:name',
      path: '/hello/ada',
      status: 200,
      bytes: 6,
      outcome: 'ok',
      requestId: res.headers['x-request-id'],
    })
  })

  it('many concurrent requests on pooled contexts: one record each, none mixed up', async () => {
    // Far above the few milliseconds the `ok` handlers take, also on a slow runner.
    const { app, records } = await logged({ requestTimeoutMs: 150 })
    app.use(requestId())
    app.get('/ok/:n', async (ctx) => {
      await delay(Number(ctx.params.n.split('-')[1]) % 7)
      return { n: ctx.params.n }
    })
    app.get('/fail/:n', () => {
      throw new Error('x')
    })
    app.get('/hang/:n', () => new Promise(() => {}))
    const kinds = ['ok', 'fail', 'hang', 'missing'] as const
    const expected = { ok: 200, fail: 500, hang: 503, missing: 404 }
    for (let round = 0; round < 2; round++) {
      await Promise.all(
        Array.from({ length: 40 }, (_, i) => app.inject({ url: `/${kinds[i % 4]}/${round}-${i}` })),
      )
    }
    expect(records).toHaveLength(80)
    for (const record of records) {
      const kind = record.path!.split('/')[1] as (typeof kinds)[number]
      expect([record.path, record.status]).toEqual([record.path, expected[kind]])
      expect(record.route).toBe(kind === 'missing' ? null : `/${kind}/:n`)
    }
    expect(new Set(records.map((r) => r.path)).size).toBe(80)
    expect(new Set(records.map((r) => r.requestId)).size).toBe(80)
  })
})

// ───────────────────────────────────────────────────────────────────────────
// The route pattern
// ───────────────────────────────────────────────────────────────────────────

describe('accessLog: route is the registered pattern', () => {
  it('for params, optional params, wildcards, mounted routers and scopes', async () => {
    const { app, records } = await logged()
    const api = Router()
    api.get('/items/:id', () => 'item')
    app.use('/api', api)
    app.scope('/v2', (s) => {
      s.get('/things/:id', () => 'thing')
    })
    app.get('/users/:id?', () => 'user')
    app.get('/files/*path', () => 'file')
    app.get('/n/:id(\\d+)', () => 'n')

    const routes: Record<string, string> = {
      '/api/items/1': '/api/items/:id',
      '/v2/things/9': '/v2/things/:id',
      '/users/5': '/users/:id?',
      '/users': '/users/:id?',
      '/files/a/b/c.txt': '/files/*path',
      '/n/12': '/n/:id(\\d+)',
    }
    for (const url of Object.keys(routes)) await app.inject({ url })
    expect(Object.fromEntries(records.map((r) => [r.path, r.route]))).toEqual(routes)
  })

  it('HEAD served by a GET route, and middleware that answers before the handler', async () => {
    const { app, records } = await logged()
    app.use('/admin', (ctx) => ctx.json({ error: 'no' }, 401))
    app.get('/admin/users/:id', () => 'never')
    app.get('/page', () => 'page')
    await app.inject({ method: 'HEAD', url: '/page' })
    await app.inject({ url: '/admin/users/3' })
    expect(records.map((r) => [r.method, r.route, r.status])).toEqual([
      ['HEAD', '/page', 200],
      ['GET', '/admin/users/:id', 401],
    ])
  })

  it('does not leak from one request to the next on a pooled context', async () => {
    const { app, records } = await logged()
    app.get('/a/:id', () => 'a')
    await app.inject({ url: '/a/1' })
    await app.inject({ url: '/missing' })
    expect(records.map((r) => r.route)).toEqual(['/a/:id', null])
  })
})

// ───────────────────────────────────────────────────────────────────────────
// What is in a record
// ───────────────────────────────────────────────────────────────────────────

describe('accessLog: safe by default', () => {
  const SECRETS = {
    url: '/login?token=tok-SECRET&next=/home',
    headers: {
      authorization: 'Bearer hdr-SECRET',
      cookie: 'sid=cookie-SECRET',
      'user-agent': 'ua-SECRET',
      'x-forwarded-for': '198.51.100.1',
    },
    body: { password: 'body-SECRET' },
  }

  it('has no query string, headers, address or body', async () => {
    const { app, records } = await logged()
    app.post('/login', async (ctx) => {
      await ctx.body.json()
      ctx.cookies.set('sid', 'set-cookie-SECRET')
      return { session: 'response-SECRET' }
    })
    await app.inject({ method: 'POST', ...SECRETS })
    expect(records).toHaveLength(1)
    expect(Object.keys(records[0]!).sort()).toEqual(
      ['bytes', 'durationMs', 'level', 'message', 'method', 'outcome', 'path', 'route', 'status'].sort(),
    )
    expect(records[0]!.path).toBe('/login')
    expect(JSON.stringify(records[0])).not.toContain('SECRET')
  })

  it('path: false drops the raw path and keeps the route', async () => {
    const { app, records } = await logged({}, { path: false })
    app.get('/reset/:token', () => 'ok')
    await app.inject({ url: '/reset/tok-SECRET' })
    expect(records[0]).not.toHaveProperty('path')
    expect(records[0]!.route).toBe('/reset/:token')
    expect(JSON.stringify(records[0])).not.toContain('SECRET')
  })

  it('opt-in fields are there, and credentials in them are redacted', async () => {
    const { app, records } = await logged(
      {},
      {
        query: true,
        ip: true,
        requestHeaders: ['User-Agent', 'Authorization', 'Cookie', 'Proxy-Authorization', 'X-Api-Key', 'X-Tenant', 'X-Absent'],
        responseHeaders: ['Content-Type', 'Set-Cookie'],
        redact: ['X-Tenant', 'Customer'],
      },
    )
    app.get('/search', (ctx) => {
      ctx.cookies.set('sid', 'set-cookie-SECRET')
      return { ok: true }
    })
    await app.inject({
      url:
        '/search?q=shoes&token=a-SECRET&access_token=b-SECRET&API_KEY=c-SECRET&to%6Ben=d-SECRET' +
        '&password=e-SECRET&code=f-SECRET&customer=g-SECRET&X-Amz-Signature=h-SECRET&page=2;sig=i-SECRET',
      headers: {
        'user-agent': 'curl/8',
        authorization: 'Bearer j-SECRET',
        cookie: 'sid=k-SECRET',
        'proxy-authorization': 'Basic l-SECRET',
        'x-api-key': 'm-SECRET',
        'x-tenant': 'n-SECRET',
      },
      remoteAddress: '203.0.113.5',
    })
    const record = records[0]!
    expect(JSON.stringify(record)).not.toContain('SECRET')
    expect(record.query).toBe(
      'q=shoes&token=[REDACTED]&access_token=[REDACTED]&API_KEY=[REDACTED]&to%6Ben=[REDACTED]' +
        '&password=[REDACTED]&code=[REDACTED]&customer=[REDACTED]&X-Amz-Signature=[REDACTED]&page=2;sig=[REDACTED]',
    )
    expect(record.ip).toBe('203.0.113.5')
    expect(record.requestHeaders).toEqual({
      'user-agent': 'curl/8',
      authorization: '[REDACTED]',
      cookie: '[REDACTED]',
      'proxy-authorization': '[REDACTED]',
      'x-api-key': '[REDACTED]',
      'x-tenant': '[REDACTED]',
    })
    expect(record.responseHeaders).toEqual({
      'content-type': 'application/json; charset=utf-8',
      'set-cookie': '[REDACTED]',
    })
  })

  it('logs the request ID that requestId() assigned', async () => {
    const { app, records } = await logged()
    app.use(requestId({ generate: () => 'req-1' }))
    app.get('/', () => 'ok')
    app.get('/boom', () => {
      throw new Error('x')
    })
    await app.inject({ url: '/' })
    await app.inject({ url: '/boom' })
    await app.inject({ url: '/missing' })
    expect(records.map((r) => r.requestId)).toEqual(['req-1', 'req-1', 'req-1'])
  })

  it('skip leaves a request out', async () => {
    const { app, records } = await logged({}, { skip: (ctx) => ctx.path === '/healthz' })
    app.get('/healthz', () => 'ok')
    app.get('/', () => 'home')
    await app.inject({ url: '/healthz' })
    await app.inject({ url: '/' })
    expect(records.map((r) => r.path)).toEqual(['/'])
  })
})

describe('accessLog: client text cannot forge a log line', () => {
  it('escapes control characters and line separators in every client-supplied value', async () => {
    const { app, records } = await logged({}, { query: true, requestHeaders: ['user-agent', 'x-request-id'] })
    app.get('/a/*rest', (ctx) => {
      // What a careless app might do with an ID it did not validate.
      ctx.state.requestId = 'id\nlevel=error msg="forged"'
      return 'ok'
    })
    const forged = '\r\n{"level":"info","msg":"request","path":"/admin","status":200}'
    await app.inject({
      url: `/a/x${forged}\u2028\u0085\u001b[31m?q=1${forged}`,
      headers: { 'user-agent': `curl${forged}\u202e`, 'x-request-id': `abc${forged}` },
    })
    const record = records[0]!
    const values = [
      record.path!,
      record.query!,
      record.requestId!,
      record.requestHeaders!['user-agent']!,
      record.requestHeaders!['x-request-id']!,
    ]
    for (const value of values) {
      // eslint-disable-next-line no-control-regex
      expect(value).not.toMatch(/[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202e]/)
    }
    expect(record.path).toContain('\\u000d\\u000a{"level"')
    expect(record.requestId).toBe('id\\u000alevel=error msg="forged"')
  })

  it('the default logger writes exactly one JSON line per request to stdout', async () => {
    const chunks: string[] = []
    const write = vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      chunks.push(String(chunk))
      return true
    })
    try {
      const app = new IngeniumApp()
      await app.register(accessLog({ query: true }))
      app.get('/x', () => 'ok')
      await app.inject({ url: '/x?a=1\n{"forged":true}\r\n' })
      await app.inject({ url: '/missing' })
    } finally {
      write.mockRestore()
    }
    expect(chunks).toHaveLength(2)
    for (const chunk of chunks) {
      expect(chunk.endsWith('\n')).toBe(true)
      expect(chunk.slice(0, -1)).not.toMatch(/[\r\n]/)
    }
    const [first, second] = chunks.map((c) => JSON.parse(c) as Record<string, unknown>)
    expect(first).toMatchObject({ level: 'info', msg: 'request', method: 'GET', path: '/x', route: '/x', status: 200 })
    expect(Date.parse(first!.time as string)).not.toBeNaN()
    expect(second).toMatchObject({ level: 'warn', status: 404, route: null })
    expect(Object.keys(first!).slice(0, 3)).toEqual(['level', 'time', 'msg'])
  })

  it('caps long values', async () => {
    const { app, records } = await logged({}, { query: true, requestHeaders: ['user-agent'] })
    app.get('/*rest', () => 'ok')
    await app.inject({
      url: `/${'p'.repeat(100_000)}?token=${'t'.repeat(100_000)}&q=${'q'.repeat(100_000)}`,
      headers: { 'user-agent': 'u'.repeat(100_000) },
    })
    const record = records[0]!
    expect(record.path!.length).toBeLessThan(2100)
    expect(record.path!.endsWith('...[truncated]')).toBe(true)
    expect(record.query).toBe('token=[REDACTED]...[truncated]')
    expect(record.requestHeaders!['user-agent']!.length).toBeLessThan(1100)
    expect(JSON.stringify(record).length).toBeLessThan(4096)
  })
})

// ───────────────────────────────────────────────────────────────────────────
// The logger
// ───────────────────────────────────────────────────────────────────────────

describe('accessLog: the logger interface', () => {
  it('is satisfied by console, by a pino-shaped logger and by a one-method double', () => {
    // The parts of pino's types that matter: overloaded log methods on a class.
    interface PinoLogFn {
      <T extends object>(obj: T, msg?: string, ...args: unknown[]): void
      (obj: unknown, msg?: string, ...args: unknown[]): void
      (msg: string, ...args: unknown[]): void
    }
    interface PinoLike {
      level: string
      info: PinoLogFn
      warn: PinoLogFn
      error: PinoLogFn
      child(bindings: object): PinoLike
    }
    expectTypeOf(console).toMatchTypeOf<AccessLogger>()
    expectTypeOf<PinoLike>().toMatchTypeOf<AccessLogger>()
    expectTypeOf<{ info(record: object): void }>().toMatchTypeOf<AccessLogger>()
    expect(() => accessLog({ logger: console })).not.toThrow()
  })

  it('calls the methods on the logger, so that `this` is the logger', async () => {
    class Collecting {
      lines: string[] = []
      info(record: AccessLogRecord, message: string): void {
        this.lines.push(`${message} ${record.status}`)
      }
    }
    const logger = new Collecting()
    const app = new IngeniumApp()
    await app.register(accessLog({ logger }))
    app.get('/', () => 'ok')
    await app.inject({ url: '/' })
    await app.inject({ url: '/missing' })
    // No warn(): the 404 goes to info().
    expect(logger.lines).toEqual(['request 200', 'request 404'])
  })

  it('a logger that throws does not fail the request, and warns once', async () => {
    const warnings: string[] = []
    const emit = vi.spyOn(process, 'emitWarning').mockImplementation((w) => void warnings.push(String(w)))
    try {
      const app = new IngeniumApp()
      await app.register(
        accessLog({
          logger: {
            info() {
              throw new Error('EPIPE')
            },
          },
        }),
      )
      app.get('/', () => 'ok')
      for (let i = 0; i < 3; i++) expect((await app.inject({ url: '/' })).body).toBe('ok')
      expect(warnings.filter((w) => w.includes('observer'))).toEqual([
        'ingenium: request observer end() threw: EPIPE',
      ])
    } finally {
      emit.mockRestore()
    }
  })

  it('a skip function that throws does not fail the request either', async () => {
    const emit = vi.spyOn(process, 'emitWarning').mockImplementation(() => {})
    try {
      const { app, records } = await logged({}, {
        skip: () => {
          throw new Error('bug in skip')
        },
      })
      app.get('/', () => 'ok')
      expect((await app.inject({ url: '/' })).status).toBe(200)
      expect(records).toHaveLength(0)
    } finally {
      emit.mockRestore()
    }
  })

  it('rejects bad options at construction', () => {
    expect(() => accessLog({ logger: {} as never })).toThrow(TypeError)
    expect(() => accessLog({ skip: true as never })).toThrow(TypeError)
    expect(() => accessLog({ requestHeaders: 'user-agent' as never })).toThrow(TypeError)
    expect(() => accessLog({ redact: [1] as never })).toThrow(TypeError)
  })
})

// ───────────────────────────────────────────────────────────────────────────
// Registration
// ───────────────────────────────────────────────────────────────────────────

describe('accessLog: registration', () => {
  it('passed to app.use() by mistake: every request fails loudly instead of logging wrongly', async () => {
    const app = new IngeniumApp()
    app.use(accessLog({ logger: recorder().logger }) as never)
    app.get('/', () => 'ok')
    const res = await app.inject({ url: '/' })
    expect(res.status).toBe(500)
    expect(res.json<{ error: string }>().error).toContain('app.register(accessLog())')
  })

  it('refuses to be registered inside a scope', async () => {
    const app = new IngeniumApp()
    app.scope('/api', (s) => {
      void s.register(accessLog({ logger: recorder().logger }))
    })
    await expect(app.inject({ url: '/' })).rejects.toThrow(/cannot be .* registered inside app\.scope\(\)/)
  })

  it('registered after the app has served requests: applies from the next one', async () => {
    const { records, logger } = recorder()
    const app = new IngeniumApp()
    app.get('/a/:id', () => 'ok')
    await app.inject({ url: '/a/1' })
    await app.register(accessLog({ logger }))
    await app.inject({ url: '/a/2' })
    expect(records.map((r) => [r.path, r.route])).toEqual([['/a/2', '/a/:id']])
  })

  it('two loggers both log every request once', async () => {
    const first = recorder()
    const second = recorder()
    const app = new IngeniumApp({ requestTimeoutMs: 20 })
    await app.register(accessLog({ logger: first.logger }))
    await app.register(accessLog({ logger: second.logger }))
    app.get('/', () => 'ok')
    app.get('/hang', () => new Promise(() => {}))
    await app.inject({ url: '/' })
    await app.inject({ url: '/hang' })
    for (const { records } of [first, second]) {
      expect(records.map((r) => [r.path, r.status, r.outcome])).toEqual([
        ['/', 200, 'ok'],
        ['/hang', 503, 'timeout'],
      ])
    }
  })

  it('logs a request made with a body over the wire (POST, keep-alive reuse)', async () => {
    const { app, records } = await logged()
    app.post('/echo', async (ctx) => ctx.json(await ctx.body.json()))
    const port = await listen(app)
    for (const n of [1, 2]) {
      const body = await new Promise<string>((resolve, reject) => {
        const req = httpRequest(
          { port, host: '127.0.0.1', method: 'POST', path: '/echo', headers: { 'content-type': 'application/json' } },
          (res) => void drain(res).then(resolve, reject),
        )
        req.on('error', reject)
        req.end(JSON.stringify({ n }))
      })
      expect(body).toBe(JSON.stringify({ n }))
    }
    await until(() => records.length === 2)
    expect(records.map((r) => [r.method, r.route, r.status, r.outcome, r.bytes])).toEqual([
      ['POST', '/echo', 200, 'ok', 7],
      ['POST', '/echo', 200, 'ok', 7],
    ])
  })
})
