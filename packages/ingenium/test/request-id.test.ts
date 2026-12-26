/**
 * `requestId()`: every request gets an ID, and a client can only choose it
 * when the app says so, and then only within a strict shape.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { accessLog, IngeniumApp, requestId, type AccessLogRecord } from '../src/index.ts'
import type { ListeningServer } from '../src/transport/types.ts'
import { delay, rawConnect, until } from './transport-helpers.ts'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

const servers: ListeningServer[] = []
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => s.close({ gracefulTimeoutMs: 20 })))
})

function echoApp(options?: Parameters<typeof requestId>[0], appOptions?: ConstructorParameters<typeof IngeniumApp>[0]) {
  const app = new IngeniumApp(appOptions)
  app.use(requestId(options))
  app.get('/', (ctx) => ({ id: ctx.state.requestId }))
  return app
}

describe('requestId: defaults', () => {
  it('generates a UUID, exposes it on ctx.state and echoes it', async () => {
    const res = await echoApp().inject({ url: '/' })
    const id = res.json<{ id: string }>().id
    expect(id).toMatch(UUID)
    expect(res.headers['x-request-id']).toBe(id)
  })

  it('gives each request its own ID', async () => {
    const app = echoApp()
    const ids = new Set<unknown>()
    for (let i = 0; i < 20; i++) ids.add((await app.inject({ url: '/' })).headers['x-request-id'])
    expect(ids.size).toBe(20)
  })

  it('ignores an inbound ID, however well-formed', async () => {
    const res = await echoApp().inject({ url: '/', headers: { 'x-request-id': 'abc-123' } })
    expect(res.headers['x-request-id']).toMatch(UUID)
  })

  it('keeps the app on the dispatch fast path', async () => {
    const app = echoApp()
    await app.inject({ url: '/' })
    expect((app as unknown as { _useFastPath: boolean })._useFastPath).toBe(true)
  })

  it('is on 404, thrown-error and timeout responses too', async () => {
    const app = new IngeniumApp({ requestTimeoutMs: 20 })
    app.use(requestId())
    app.get('/boom', () => {
      throw new Error('boom')
    })
    app.get('/hang', () => new Promise(() => {}))
    for (const [url, status] of [['/missing', 404], ['/boom', 500], ['/hang', 503]] as const) {
      const res = await app.inject({ url })
      expect([url, res.status]).toEqual([url, status])
      expect(res.headers['x-request-id']).toMatch(UUID)
    }
  })
})

describe('requestId: accepting an inbound ID', () => {
  it('acceptInbound: true keeps a well-formed ID', async () => {
    const app = echoApp({ acceptInbound: true })
    for (const id of ['abc-123', '0HN5J3K2:00000001', 'Root=1-67891233-abcdef012345678912345678', 'a/b+c==']) {
      const res = await app.inject({ url: '/', headers: { 'x-request-id': id } })
      expect(res.headers['x-request-id']).toBe(id)
      expect(res.json()).toEqual({ id })
    }
  })

  it.each([
    ['empty', ''],
    ['a space', 'abc 123'],
    ['a quote', 'abc"123'],
    ['a leading dash', '-abc'],
    ['a leading equals sign', '=cmd()'],
    ['a comma (repeated header)', 'abc, def'],
    ['a semicolon', 'abc;def'],
    ['an angle bracket', '<script>'],
    ['a tab', 'abc\tdef'],
    ['129 characters', 'a'.repeat(129)],
  ])('replaces an ID with %s', async (_name, id) => {
    const res = await echoApp({ acceptInbound: true }).inject({ url: '/', headers: { 'x-request-id': id } })
    expect(res.headers['x-request-id']).toMatch(UUID)
  })

  it('replaces an ID that arrived as an array of values', async () => {
    const res = await echoApp({ acceptInbound: true }).inject({
      url: '/',
      headers: { 'x-request-id': ['abc', 'def'] },
    })
    expect(res.headers['x-request-id']).toMatch(UUID)
  })

  it('honours maxLength', async () => {
    const app = echoApp({ acceptInbound: true, maxLength: 8 })
    expect((await app.inject({ url: '/', headers: { 'x-request-id': 'abcdefgh' } })).headers['x-request-id']).toBe('abcdefgh')
    expect((await app.inject({ url: '/', headers: { 'x-request-id': 'abcdefghi' } })).headers['x-request-id']).toMatch(UUID)
  })

  it("'trusted-proxy' needs the app's trustProxy to name the peer", async () => {
    const headers = { 'x-request-id': 'from-the-lb' }
    // No trustProxy at all: nobody is a trusted proxy.
    const plain = echoApp({ acceptInbound: 'trusted-proxy' })
    expect((await plain.inject({ url: '/', headers })).headers['x-request-id']).toMatch(UUID)

    const behindLb = echoApp({ acceptInbound: 'trusted-proxy' }, { trustProxy: ['10.0.0.0/8'] })
    const fromLb = await behindLb.inject({ url: '/', headers, remoteAddress: '10.1.2.3' })
    expect(fromLb.headers['x-request-id']).toBe('from-the-lb')
    const direct = await behindLb.inject({ url: '/', headers, remoteAddress: '203.0.113.9' })
    expect(direct.headers['x-request-id']).toMatch(UUID)
    // Still validated when it does come from the proxy.
    const hostile = await behindLb.inject({
      url: '/',
      headers: { 'x-request-id': 'a b' },
      remoteAddress: '10.1.2.3',
    })
    expect(hostile.headers['x-request-id']).toMatch(UUID)
  })

  it("'trusted-proxy' follows a hop count as ctx.ip does", async () => {
    const app = echoApp({ acceptInbound: 'trusted-proxy' }, { trustProxy: 1 })
    const res = await app.inject({ url: '/', headers: { 'x-request-id': 'lb-1' }, remoteAddress: '198.51.100.7' })
    expect(res.headers['x-request-id']).toBe('lb-1')
  })
})

describe('requestId: a hostile inbound ID never reaches a header or a log line', () => {
  const HOSTILE: [string, string][] = [
    ['CR/LF with a forged header', 'abc\r\nSet-Cookie: session=stolen'],
    ['LF with a forged log line', 'abc\n{"level":"info","msg":"request","status":200,"path":"/admin"}'],
    ['10 KB', 'A'.repeat(10 * 1024)],
    ['non-ASCII', 'r\u00e9sum\u00e9-\u202e-\u2028-\ud83d\ude00'],
    ['a NUL byte', 'abc\0def'],
  ]

  for (const mode of [false, true, 'trusted-proxy'] as const) {
    it.each(HOSTILE)(`acceptInbound: ${String(mode)}, %s`, async (_name, hostile) => {
      const lines: string[] = []
      const write = vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
        lines.push(String(chunk))
        return true
      })
      try {
        const app = new IngeniumApp({ trustProxy: true })
        app.use(requestId({ acceptInbound: mode }))
        await app.register(accessLog({ requestHeaders: ['user-agent'] }))
        app.get('/', (ctx) => ({ id: ctx.state.requestId }))
        const res = await app.inject({ url: '/', headers: { 'x-request-id': hostile } })

        expect(res.status).toBe(200)
        const echoed = res.headers['x-request-id']
        expect(echoed).toMatch(UUID)
        expect(res.json()).toEqual({ id: echoed })
        // No response header carries any part of it.
        expect(JSON.stringify(res.headers)).not.toContain('stolen')
        expect(Object.keys(res.headers)).not.toContain('set-cookie')

        // Exactly one log line, one line long, with the generated ID.
        expect(lines).toHaveLength(1)
        const line = lines[0]!
        expect(line.endsWith('\n')).toBe(true)
        expect(line.slice(0, -1)).not.toMatch(/[\r\n\u2028\u2029\u202e\0]/)
        expect(line.length).toBeLessThan(1024)
        expect(line).not.toContain('stolen')
        expect(line).not.toContain('/admin')
        expect((JSON.parse(line) as AccessLogRecord).requestId).toBe(echoed)
      } finally {
        write.mockRestore()
      }
    })
  }

  it('over a real socket: bytes a client library would refuse to send', async () => {
    const records: AccessLogRecord[] = []
    const app = new IngeniumApp()
    app.use(requestId({ acceptInbound: true }))
    await app.register(accessLog({ logger: { info: (r) => void records.push(r) } }))
    app.get('/', () => 'ok')
    const server = await app.listen(0)
    servers.push(server)

    // Raw UTF-8 and a 10 KB value; node's parser passes both through.
    const client = await rawConnect(
      server.port,
      Buffer.concat([
        Buffer.from('GET / HTTP/1.1\r\nHost: x\r\nX-Request-Id: '),
        Buffer.from('caf\u00e9-\u202e' + 'A'.repeat(10 * 1024), 'utf8'),
        Buffer.from('\r\nConnection: close\r\n\r\n'),
      ]),
    )
    await client.closed
    await until(() => records.length === 1)
    const head = client.received.split('\r\n\r\n')[0]!
    const echoed = /x-request-id: (.*)/i.exec(head)?.[1]
    expect(echoed).toMatch(UUID)
    expect(records[0]!.requestId).toBe(echoed)
    expect(head).not.toContain('AAAA')
    await delay(0)
  })
})

describe('requestId: options', () => {
  it('uses a custom header for both directions', async () => {
    const app = echoApp({ header: 'X-Correlation-Id', acceptInbound: true })
    const res = await app.inject({ url: '/', headers: { 'X-Correlation-Id': 'corr-1' } })
    expect(res.headers['x-correlation-id']).toBe('corr-1')
    expect(res.headers['x-request-id']).toBeUndefined()
  })

  it('responseHeader: false sends none; a string renames it', async () => {
    const silent = await echoApp({ responseHeader: false }).inject({ url: '/' })
    expect(silent.headers['x-request-id']).toBeUndefined()
    expect(silent.json<{ id: string }>().id).toMatch(UUID)
    const renamed = await echoApp({ responseHeader: 'Request-Id' }).inject({ url: '/' })
    expect(renamed.headers['request-id']).toMatch(UUID)
  })

  it('generate replaces the UUID and receives the context', async () => {
    let n = 0
    const app = echoApp({ generate: (ctx) => `${ctx.method}-${++n}` })
    expect((await app.inject({ url: '/' })).headers['x-request-id']).toBe('GET-1')
    expect((await app.inject({ url: '/' })).headers['x-request-id']).toBe('GET-2')
  })

  it('falls back to a UUID, with one warning, when generate returns something unsendable', async () => {
    const warnings: string[] = []
    const emit = vi.spyOn(process, 'emitWarning').mockImplementation((w) => void warnings.push(String(w)))
    try {
      const app = echoApp({ generate: () => 'two\r\nlines' })
      for (let i = 0; i < 3; i++) {
        const res = await app.inject({ url: '/' })
        expect(res.status).toBe(200)
        expect(res.headers['x-request-id']).toMatch(UUID)
      }
      expect(warnings.filter((w) => w.includes('requestId'))).toHaveLength(1)
    } finally {
      emit.mockRestore()
    }
  })

  it('rejects bad options at construction', () => {
    expect(() => requestId({ header: 'x request id' })).toThrow(TypeError)
    expect(() => requestId({ header: 'x-id\r\nevil: 1' })).toThrow(TypeError)
    expect(() => requestId({ responseHeader: '' })).toThrow(TypeError)
    expect(() => requestId({ acceptInbound: 'yes' as never })).toThrow(TypeError)
    expect(() => requestId({ maxLength: 0 })).toThrow(RangeError)
    expect(() => requestId({ maxLength: 4096 })).toThrow(RangeError)
    expect(() => requestId({ generate: 'uuid' as never })).toThrow(TypeError)
  })
})
