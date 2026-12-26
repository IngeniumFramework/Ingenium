/**
 * `tracing()`: one SERVER span per request, ended exactly once whichever way
 * the request ends, with the HTTP semantic conventions on it.
 */
import { readFileSync } from 'node:fs'
import { get as httpGet, type IncomingMessage } from 'node:http'
import { connect, type Socket } from 'node:net'
import { PassThrough } from 'node:stream'
import {
  context,
  propagation,
  SpanKind,
  SpanStatusCode,
  trace,
  type Span,
  type Tracer,
  type TracerProvider,
} from '@opentelemetry/api'
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks'
import { W3CTraceContextPropagator } from '@opentelemetry/core'
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  SimpleSpanProcessor,
  type ReadableSpan,
} from '@opentelemetry/sdk-trace-base'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { IngeniumApp, IngeniumError, requestId, sse, type IngeniumAppOptions, type SseStream } from 'ingenium'
import { tracing, VERSION, type TracingOptions } from '../src/index.ts'

const exporter = new InMemorySpanExporter()
const sdk = new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] })

/** How often `end()` was called on each span this provider started. */
const endCalls = new Map<Span, number>()

/**
 * The SDK ignores a second `end()`, so the exporter alone cannot tell "ended
 * once" from "ended twice". This provider counts the calls themselves.
 */
const counting: TracerProvider = {
  getTracer(name, version) {
    const tracer = sdk.getTracer(name, version)
    // Spans a handler makes for itself are not what is being counted.
    if (name !== 'ingenium-otel') return tracer
    const wrapped: Pick<Tracer, 'startSpan'> = {
      startSpan(...args) {
        const span = tracer.startSpan(...args)
        endCalls.set(span, 0)
        const end = span.end.bind(span)
        span.end = (time) => {
          endCalls.set(span, endCalls.get(span)! + 1)
          end(time)
        }
        return span
      },
    }
    return Object.assign(Object.create(tracer) as Tracer, wrapped)
  },
}

beforeAll(() => {
  context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable())
  propagation.setGlobalPropagator(new W3CTraceContextPropagator())
  trace.setGlobalTracerProvider(counting)
})
afterAll(async () => {
  trace.disable()
  propagation.disable()
  context.disable()
  await sdk.shutdown()
})
beforeEach(() => {
  exporter.reset()
  endCalls.clear()
})

const delay = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))
async function until(check: () => boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!check()) {
    if (Date.now() > deadline) throw new Error('condition not met in time')
    await delay(5)
  }
}

/** Long enough for a second span, or a second `end()`, to show up if one were coming. */
const SETTLE_MS = 60

const closers: (() => Promise<void>)[] = []
afterEach(async () => {
  await Promise.all(closers.splice(0).map((close) => close()))
})
async function listen(app: IngeniumApp): Promise<number> {
  const server = await app.listen(0)
  closers.push(() => server.close({ gracefulTimeoutMs: 20 }))
  return server.port
}

async function traced(appOptions: IngeniumAppOptions = {}, options?: TracingOptions): Promise<IngeniumApp> {
  const app = new IngeniumApp(appOptions)
  await app.register(tracing(options))
  return app
}

/** The spans this instrumentation made, as opposed to ones a handler made. */
const serverSpans = (): ReadableSpan[] =>
  exporter.getFinishedSpans().filter((s) => s.instrumentationScope.name === 'ingenium-otel')

/**
 * Asserts the property every test here is about, and returns the span:
 * one span was started, it was ended once, and it was exported once.
 */
function theOneSpan(): ReadableSpan {
  expect([...endCalls.values()]).toEqual([1])
  const spans = serverSpans()
  expect(spans).toHaveLength(1)
  expect(spans[0]!.ended).toBe(true)
  return spans[0]!
}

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
function rawConnect(port: number, data: string): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const socket = connect(port, '127.0.0.1')
    socket.on('error', reject)
    socket.once('connect', () => {
      socket.write(data)
      resolve(socket)
    })
  })
}

// ───────────────────────────────────────────────────────────────────────────

describe('tracing: a span per request, following the HTTP semantic conventions', () => {
  it('normal response', async () => {
    const app = await traced()
    app.get('/users/:id', (ctx) => ({ id: ctx.params.id }))
    const res = await app.inject({ url: '/users/42?token=SECRET' })
    expect(res.status).toBe(200)

    const span = theOneSpan()
    expect(span.name).toBe('GET /users/:id')
    expect(span.kind).toBe(SpanKind.SERVER)
    expect(span.attributes).toEqual({
      'http.request.method': 'GET',
      'url.path': '/users/42',
      'url.scheme': 'http',
      'http.route': '/users/:id',
      'http.response.status_code': 200,
    })
    expect(span.status.code).toBe(SpanStatusCode.UNSET)
    expect(span.events).toEqual([])
    expect(span.instrumentationScope).toMatchObject({ name: 'ingenium-otel', version: VERSION })
    // Nothing of the query string, anywhere on the span.
    expect(JSON.stringify([span.name, span.attributes])).not.toContain('SECRET')
  })

  it('thrown error: 500, status ERROR, error.type and an exception event', async () => {
    class DatabaseDown extends Error {}
    const app = await traced()
    app.get('/boom', () => {
      throw new DatabaseDown('no connection')
    })
    expect((await app.inject({ url: '/boom' })).status).toBe(500)

    const span = theOneSpan()
    expect(span.name).toBe('GET /boom')
    expect(span.attributes).toMatchObject({
      'http.route': '/boom',
      'http.response.status_code': 500,
      'error.type': 'DatabaseDown',
    })
    expect(span.status.code).toBe(SpanStatusCode.ERROR)
    expect(span.events.map((e) => e.name)).toEqual(['exception'])
    expect(span.events[0]!.attributes).toMatchObject({ 'exception.message': 'no connection' })
  })

  it('a 5xx that nobody threw: status ERROR and the status code as error.type', async () => {
    const app = await traced()
    app.get('/down', (ctx) => ctx.json({ error: 'maintenance' }, 503))
    await app.inject({ url: '/down' })
    const span = theOneSpan()
    expect(span.attributes).toMatchObject({ 'http.response.status_code': 503, 'error.type': '503' })
    expect(span.status.code).toBe(SpanStatusCode.ERROR)
    expect(span.events).toEqual([])
  })

  it('a thrown 4xx is the client\'s error: status unset, no error.type', async () => {
    const app = await traced()
    app.post('/items', () => {
      throw new IngeniumError(409, 'CONFLICT', 'already exists')
    })
    app.get('/gone', (ctx) => ctx.halt(410))
    await app.inject({ method: 'POST', url: '/items' })
    await app.inject({ url: '/gone' })
    const spans = serverSpans()
    expect(spans.map((s) => [s.name, s.attributes['http.response.status_code'], s.status.code])).toEqual([
      ['POST /items', 409, SpanStatusCode.UNSET],
      ['GET /gone', 410, SpanStatusCode.UNSET],
    ])
    for (const span of spans) {
      expect(span.attributes).not.toHaveProperty('error.type')
      expect(span.events).toEqual([])
    }
    expect([...endCalls.values()]).toEqual([1, 1])
  })

  it('requestTimeoutMs: the span ends at the timeout though the handler never returns', async () => {
    const app = await traced({ requestTimeoutMs: 25 })
    app.get('/hang/:id', () => new Promise(() => {}))
    expect((await app.inject({ url: '/hang/7' })).status).toBe(503)

    const span = theOneSpan()
    expect(span.name).toBe('GET /hang/:id')
    expect(span.attributes).toMatchObject({
      'http.response.status_code': 503,
      'error.type': 'IngeniumTimeoutError',
    })
    expect(span.status.code).toBe(SpanStatusCode.ERROR)
  })

  it('requestTimeoutMs: the orphaned handler finishing later does not end the span again', async () => {
    const warn = vi.spyOn(process, 'emitWarning').mockImplementation(() => {})
    try {
      const app = await traced({ requestTimeoutMs: 20 })
      let finished = false
      app.get('/slow', async (ctx) => {
        await delay(50)
        finished = true
        ctx.json({ late: true })
      })
      expect((await app.inject({ url: '/slow' })).status).toBe(503)
      await until(() => finished)
      await delay(SETTLE_MS)
      expect(theOneSpan().attributes).toMatchObject({ 'http.response.status_code': 503 })
    } finally {
      warn.mockRestore()
    }
  })

  it('404: no route, so the span name is the method alone', async () => {
    const app = await traced()
    app.get('/', () => 'home')
    expect((await app.inject({ url: '/nope/123' })).status).toBe(404)
    const span = theOneSpan()
    expect(span.name).toBe('GET')
    expect(span.attributes).toEqual({
      'http.request.method': 'GET',
      'url.path': '/nope/123',
      'url.scheme': 'http',
      'http.response.status_code': 404,
    })
    expect(span.status.code).toBe(SpanStatusCode.UNSET)
  })

  it('client abort: the span ends when the handler does, unset and marked aborted', async () => {
    const app = await traced()
    let entered = false
    app.get('/slow', async (ctx) => {
      entered = true
      // Until the server has noticed, so that no fixed sleep races the teardown.
      const request = ctx.body._source as unknown as { socket: { destroyed: boolean } }
      await until(() => request.socket.destroyed)
      return 'too late'
    })
    const socket = await rawConnect(await listen(app), 'GET /slow HTTP/1.1\r\nHost: x\r\n\r\n')
    socket.on('error', () => {})
    await until(() => entered)
    // The request is in flight and its span is open.
    expect([...endCalls.values()]).toEqual([0])
    socket.destroy()
    await until(() => serverSpans().length > 0)
    await delay(SETTLE_MS)
    const span = theOneSpan()
    expect(span.name).toBe('GET /slow')
    expect(span.attributes).toMatchObject({ 'ingenium.request.aborted': true })
    expect(span.attributes).not.toHaveProperty('error.type')
    expect(span.status.code).toBe(SpanStatusCode.UNSET)
  })

  it('streaming response: the span ends with the stream, not with the headers', async () => {
    const app = await traced()
    const body = new PassThrough()
    app.get('/download', (ctx) => ctx.stream(body, 'text/plain'))
    const port = await listen(app)
    body.write('first chunk\n')
    const res = await open(port, '/download')
    await new Promise<void>((resolve) => res.once('data', () => resolve()))
    await delay(SETTLE_MS)
    // The client has headers and a chunk; the span is still open.
    expect(serverSpans()).toHaveLength(0)
    expect([...endCalls.values()]).toEqual([0])

    body.end('last chunk\n')
    await drain(res)
    await until(() => serverSpans().length > 0)
    await delay(SETTLE_MS)
    const span = theOneSpan()
    expect(span.name).toBe('GET /download')
    expect(span.attributes).toMatchObject({ 'http.response.status_code': 200 })
    expect(span.status.code).toBe(SpanStatusCode.UNSET)
    const [seconds, nanos] = span.duration
    // Measured to the end of the stream, with slack for coarse timers.
    expect(seconds * 1000 + nanos / 1e6).toBeGreaterThanOrEqual(SETTLE_MS / 2)
  })

  it('streaming response that fails part way: status ERROR', async () => {
    const warn = vi.spyOn(process, 'emitWarning').mockImplementation(() => {})
    try {
      const app = await traced()
      const body = new PassThrough()
      app.get('/download', (ctx) => ctx.stream(body, 'text/plain'))
      const port = await listen(app)
      body.write('first chunk\n')
      const res = await open(port, '/download')
      res.on('error', () => {})
      await new Promise<void>((resolve) => res.once('data', () => resolve()))
      body.destroy(new RangeError('disk gone'))
      await until(() => serverSpans().length > 0)
      await delay(SETTLE_MS)
      const span = theOneSpan()
      expect(span.attributes).toMatchObject({ 'error.type': 'RangeError' })
      expect(span.status.code).toBe(SpanStatusCode.ERROR)
    } finally {
      warn.mockRestore()
    }
  })

  it('SSE: the span covers the whole event stream, ended by the server', async () => {
    const app = await traced()
    let events: SseStream | undefined
    app.get('/events', (ctx) => {
      events = sse(ctx)
      events.send('one')
    })
    const res = await open(await listen(app), '/events')
    await new Promise<void>((resolve) => res.once('data', () => resolve()))
    await delay(SETTLE_MS)
    expect(serverSpans()).toHaveLength(0)
    events!.close()
    await drain(res)
    await until(() => serverSpans().length > 0)
    await delay(SETTLE_MS)
    const span = theOneSpan()
    expect(span.name).toBe('GET /events')
    expect(span.status.code).toBe(SpanStatusCode.UNSET)
    expect(span.attributes).not.toHaveProperty('ingenium.request.aborted')
  })

  it('SSE: ended by the client, which is not an error', async () => {
    const app = await traced()
    app.get('/events', (ctx) => {
      sse(ctx).send('one')
    })
    const res = await open(await listen(app), '/events')
    await new Promise<void>((resolve) => res.once('data', () => resolve()))
    expect(serverSpans()).toHaveLength(0)
    res.destroy()
    await until(() => serverSpans().length > 0)
    await delay(SETTLE_MS)
    const span = theOneSpan()
    expect(span.attributes).toMatchObject({ 'http.response.status_code': 200, 'ingenium.request.aborted': true })
    expect(span.status.code).toBe(SpanStatusCode.UNSET)
  })

  it('an unknown method is reported as _OTHER, with the original kept aside', async () => {
    const app = await traced()
    await app.inject({ method: 'PURGE' as never, url: '/cache' })
    const span = theOneSpan()
    expect(span.name).toBe('HTTP')
    expect(span.attributes).toMatchObject({
      'http.request.method': '_OTHER',
      'http.request.method_original': 'PURGE',
    })
  })

  it('url.scheme follows the app\'s trustProxy', async () => {
    const app = await traced({ trustProxy: 1 })
    app.get('/', () => 'ok')
    await app.inject({ url: '/', headers: { 'x-forwarded-proto': 'https' }, remoteAddress: '10.0.0.1' })
    expect(theOneSpan().attributes['url.scheme']).toBe('https')
  })

  it('many concurrent requests on pooled contexts: one span each, ended once', async () => {
    // Far above the few milliseconds the `ok` handlers take, also on a slow runner.
    const app = await traced({ requestTimeoutMs: 150 })
    app.get('/ok/:n', async (ctx) => {
      await delay(Number(ctx.params.n) % 7)
      return 'ok'
    })
    app.get('/fail/:n', () => {
      throw new Error('x')
    })
    app.get('/hang/:n', () => new Promise(() => {}))
    const kinds = ['ok', 'fail', 'hang', 'missing'] as const
    const expected = { ok: 200, fail: 500, hang: 503, missing: 404 }
    await Promise.all(Array.from({ length: 80 }, (_, i) => app.inject({ url: `/${kinds[i % 4]}/${i}` })))
    const spans = serverSpans()
    expect(spans).toHaveLength(80)
    expect([...endCalls.values()].every((n) => n === 1)).toBe(true)
    expect(endCalls.size).toBe(80)
    for (const span of spans) {
      const kind = String(span.attributes['url.path']).split('/')[1] as (typeof kinds)[number]
      expect(span.attributes['http.response.status_code']).toBe(expected[kind])
      expect(span.name).toBe(kind === 'missing' ? 'GET' : `GET /${kind}/:n`)
    }
  })
})

describe('tracing: context', () => {
  const TRACE_ID = '0af7651916cd43dd8448eb211c80319c'
  const PARENT_ID = 'b7ad6b7169203331'

  it('continues the trace from the inbound traceparent header', async () => {
    const app = await traced()
    app.get('/', () => 'ok')
    await app.inject({ url: '/', headers: { traceparent: `00-${TRACE_ID}-${PARENT_ID}-01` } })
    const span = theOneSpan()
    expect(span.spanContext().traceId).toBe(TRACE_ID)
    expect(span.parentSpanContext).toMatchObject({ spanId: PARENT_ID, isRemote: true })
  })

  it('starts a new trace without one, and for a malformed one', async () => {
    const app = await traced()
    app.get('/', () => 'ok')
    await app.inject({ url: '/' })
    await app.inject({ url: '/', headers: { traceparent: 'garbage\r\nx: y' } })
    const spans = serverSpans()
    expect(spans).toHaveLength(2)
    for (const span of spans) expect(span.parentSpanContext).toBeUndefined()
    expect(spans[0]!.spanContext().traceId).not.toBe(spans[1]!.spanContext().traceId)
  })

  it('spans made in hooks, middleware, the handler and the error handler are children', async () => {
    const app = await traced({ requestTimeoutMs: 1_000 })
    const tracer = trace.getTracer('app')
    const child = (name: string): void => tracer.startSpan(name).end()
    app.hooks.onRequest(() => child('hook'))
    app.use(async (_ctx, next) => {
      child('middleware')
      await next()
    })
    app.onError((_err, ctx) => {
      child('error handler')
      ctx.json({}, 500)
    })
    app.get('/work', async () => {
      await delay(2)
      child('handler')
      await tracer.startActiveSpan('nested', async (outer) => {
        await delay(1)
        child('grandchild')
        outer.end()
      })
      throw new Error('boom')
    })
    await app.inject({ url: '/work', headers: { traceparent: `00-${TRACE_ID}-${PARENT_ID}-01` } })

    const server = theOneSpan()
    const byName = new Map(exporter.getFinishedSpans().map((s) => [s.name, s]))
    for (const name of ['hook', 'middleware', 'handler', 'nested', 'error handler']) {
      const span = byName.get(name)!
      expect([name, span.parentSpanContext?.spanId]).toEqual([name, server.spanContext().spanId])
      expect(span.spanContext().traceId).toBe(TRACE_ID)
    }
    expect(byName.get('grandchild')!.parentSpanContext?.spanId).toBe(byName.get('nested')!.spanContext().spanId)
  })

  it('does not leak the span into code that runs after the request', async () => {
    const app = await traced()
    app.get('/', () => 'ok')
    await app.inject({ url: '/' })
    expect(trace.getSpan(context.active())).toBeUndefined()
  })

  it('concurrent requests each see their own span', async () => {
    const app = await traced()
    const seen: [string, string | undefined][] = []
    app.get('/r/:n', async (ctx) => {
      await delay(5 - Number(ctx.params.n))
      seen.push([ctx.path, trace.getSpan(context.active())?.spanContext().spanId])
      return 'ok'
    })
    await Promise.all([1, 2, 3, 4].map((n) => app.inject({ url: `/r/${n}` })))
    const ids = new Map(serverSpans().map((s) => [s.attributes['url.path'], s.spanContext().spanId]))
    expect(seen).toHaveLength(4)
    for (const [path, id] of seen) expect(id).toBe(ids.get(path))
  })
})

describe('tracing: options and registration', () => {
  it('ignore: no span, and nothing else changes', async () => {
    const app = await traced({}, { ignore: (ctx) => ctx.path === '/healthz' })
    app.get('/healthz', () => 'ok')
    app.get('/', () => 'home')
    expect((await app.inject({ url: '/healthz' })).body).toBe('ok')
    expect(serverSpans()).toHaveLength(0)
    expect(endCalls.size).toBe(0)
    await app.inject({ url: '/' })
    expect(theOneSpan().name).toBe('GET /')
  })

  it('recordExceptions: false keeps the message out of the span', async () => {
    const app = await traced({}, { recordExceptions: false })
    app.get('/boom', () => {
      throw new Error('user 4711 has card 4111-1111')
    })
    await app.inject({ url: '/boom' })
    const span = theOneSpan()
    expect(span.status.code).toBe(SpanStatusCode.ERROR)
    expect(span.attributes['error.type']).toBe('Error')
    expect(span.events).toEqual([])
    expect(JSON.stringify([span.attributes, span.status])).not.toContain('4711')
  })

  it('tracerProvider: spans go to the provider given, not the global one', async () => {
    const own = new InMemorySpanExporter()
    const provider = new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(own)] })
    const app = await traced({}, { tracerProvider: provider })
    app.get('/', () => 'ok')
    await app.inject({ url: '/' })
    expect(own.getFinishedSpans().map((s) => s.name)).toEqual(['GET /'])
    expect(serverSpans()).toHaveLength(0)
    await provider.shutdown()
  })

  it('an app built before the SDK is started is traced once it is', async () => {
    trace.disable()
    try {
      const app = await traced()
      app.get('/', () => 'ok')
      // No provider yet: the API is a no-op and the request is simply served.
      expect((await app.inject({ url: '/' })).status).toBe(200)
      expect(serverSpans()).toHaveLength(0)

      trace.setGlobalTracerProvider(counting)
      await app.inject({ url: '/' })
      expect(theOneSpan().name).toBe('GET /')
    } finally {
      trace.disable()
      trace.setGlobalTracerProvider(counting)
    }
  })

  it('works next to requestId(), whose ID the handler still sees', async () => {
    const app = await traced()
    app.use(requestId())
    app.get('/', (ctx) => ({ id: ctx.state.requestId }))
    const res = await app.inject({ url: '/' })
    expect(res.json<{ id: string }>().id).toBe(res.headers['x-request-id'])
    theOneSpan()
  })

  it('an app without tracing stays on the dispatch fast path; one with it does not', async () => {
    const flag = (app: IngeniumApp): boolean => (app as unknown as { _useFastPath: boolean })._useFastPath
    const plain = new IngeniumApp()
    plain.get('/', () => 'ok')
    const instrumented = await traced()
    instrumented.get('/', () => 'ok')
    const a = await plain.inject({ url: '/' })
    const b = await instrumented.inject({ url: '/' })
    expect([b.status, b.headers, b.body]).toEqual([a.status, a.headers, a.body])
    expect([flag(plain), flag(instrumented)]).toEqual([true, false])
    // And the plain app made no span.
    expect(serverSpans()).toHaveLength(1)
  })

  it('refuses app.use(), and bad options', async () => {
    const app = new IngeniumApp()
    app.use(tracing() as never)
    app.get('/', () => 'ok')
    expect((await app.inject({ url: '/' })).status).toBe(500)
    expect(() => tracing({ ignore: 'yes' as never })).toThrow(TypeError)
  })

  it('reports the version in package.json as the instrumentation version', () => {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string }
    expect(VERSION).toBe(pkg.version)
  })
})
