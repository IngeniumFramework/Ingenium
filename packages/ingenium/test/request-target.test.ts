import { describe, expect, it } from 'vitest'
import { connect as h2connect } from 'node:http2'
import { get as httpsGet, request as httpsRequest } from 'node:https'
import { networkInterfaces } from 'node:os'
import { connect as netConnect } from 'node:net'
import { ingenium, Http2Adapter, Http2cAdapter, IngeniumContext } from '../src/index.ts'
import { applyRequestTarget } from '../src/transport/request-target.ts'
import { delay, rawConnect, selfSignedCert, until } from './transport-helpers.ts'

/** An address of this machine that is not loopback, to tell real peers from the default. */
const lanAddress = Object.values(networkInterfaces())
  .flat()
  .find((i) => i?.family === 'IPv4' && !i.internal)?.address

describe('request targets', () => {
  it.each([
    ['/a/b?x=1', '/a/b', 'x=1', undefined],
    ['http://host.example/a?x=1', '/a', 'x=1', 'host.example'],
    ['HTTPS://host.example:8443', '/', '', 'host.example:8443'],
    ['http://host.example?x=/y', '/', 'x=/y', 'host.example'],
    ['http://user:pw@host.example/a', '/a', '', 'host.example'],
    ['//not-a-host/a', '//not-a-host/a', '', undefined],
    ['*', '*', '', undefined],
  ])('%s', (target, path, rawQuery, authority) => {
    const ctx = new IngeniumContext()
    expect(applyRequestTarget(ctx, target)).toBe(authority)
    expect(ctx.path).toBe(path)
    expect(ctx.rawQuery).toBe(rawQuery)
  })

  it('routes absolute-form requests and takes the host from the target', async () => {
    const app = ingenium()
    app.get('/p', (ctx) => ({ url: ctx.url, host: ctx.hostname }))
    const server = await app.listen(0)
    const client = await rawConnect(server.port, 'GET http://real.example/p?a=1 HTTP/1.1\r\nHost: other\r\n\r\n')
    await until(() => client.received.includes('}'))
    expect(client.received).toContain('{"url":"/p?a=1","host":"real.example"}')
    client.socket.destroy()
    await server.close({ gracefulTimeoutMs: 20 })
  })
})

describe('peer address and protocol', () => {
  it.skipIf(!lanAddress)('HTTP/2 reports the real peer, not loopback', async () => {
    const app = ingenium({ transport: new Http2cAdapter() })
    let seen: unknown
    app.get('/', (ctx) => {
      seen = { ip: ctx.ip, protocol: ctx.protocol, host: ctx.headers.host }
      return 'ok'
    })
    const server = await app.listen(0, '0.0.0.0')
    const authority = `${lanAddress}:${server.port}`
    const session = h2connect(`http://${authority}`)
    session.on('error', () => {})
    session.request({ ':path': '/' }).resume()
    await until(() => seen !== undefined)
    expect(seen).toEqual({ ip: lanAddress, protocol: 'http', host: authority })
    session.destroy()
    await server.close({ gracefulTimeoutMs: 20 })
  })

  // A reset right after the request used to make the address unavailable, and
  // the fallback was 127.0.0.1: a remote client could pose as localhost.
  it.skipIf(!lanAddress)('never reports loopback for a remote client that resets at once', async () => {
    const seen = new Set<string>()
    const app = ingenium()
    app.get('/', (ctx) => {
      seen.add(ctx.remoteAddress)
      return 'ok'
    })
    const server = await app.listen(0, '0.0.0.0')
    for (let i = 0; i < 50; i++) {
      await new Promise<void>((resolve) => {
        const s = netConnect(server.port, lanAddress as string, () => {
          s.write('GET / HTTP/1.1\r\nHost: x\r\n\r\n', () => {
            s.resetAndDestroy()
            resolve()
          })
        })
        s.on('error', () => resolve())
      })
    }
    await delay(100)
    expect(seen.has('127.0.0.1')).toBe(false)
    await server.close({ gracefulTimeoutMs: 20 })
  })

  it('TLS: reports https and dispatches each request exactly once, over h2 and h1', async () => {
    const app = ingenium({ transport: new Http2Adapter({ ...selfSignedCert(), allowHttp1: true }) })
    const calls: string[] = []
    app.get('/:via', (ctx) => {
      calls.push(`${ctx.params.via} ${ctx.protocol}`)
      return 'ok'
    })
    const server = await app.listen(0)

    const session = h2connect(`https://127.0.0.1:${server.port}`, { rejectUnauthorized: false })
    await new Promise<void>((resolve, reject) => {
      const stream = session.request({ ':path': '/h2' })
      stream.on('error', reject)
      stream.on('close', () => resolve())
      stream.resume()
    })
    session.destroy()

    const status = await new Promise<number | undefined>((resolve, reject) => {
      httpsGet(
        { port: server.port, host: '127.0.0.1', path: '/h1', rejectUnauthorized: false, agent: false },
        (res) => {
          res.resume()
          res.on('end', () => resolve(res.statusCode))
        },
      ).on('error', reject)
    })
    expect(status).toBe(200)

    // A second dispatch would arrive on a later tick.
    await delay(50)
    expect(calls).toEqual(['h2 https', 'h1 https'])
    await server.close({ gracefulTimeoutMs: 20 })
  })

  it('TLS: the HTTP/1.1 fallback enforces the same limit on chunked bodies', async () => {
    const app = ingenium({
      transport: new Http2Adapter({ ...selfSignedCert(), allowHttp1: true }),
      maxRequestBytes: 1_000,
    })
    app.post('/', async (ctx) => ctx.body.text(1e9))
    const server = await app.listen(0)
    const status = await new Promise<number | undefined>((resolve, reject) => {
      const req = httpsRequest(
        { port: server.port, host: '127.0.0.1', method: 'POST', rejectUnauthorized: false, agent: false },
        (res) => {
          res.resume()
          resolve(res.statusCode)
        },
      )
      req.on('error', reject)
      req.write('x'.repeat(5_000))
      req.end()
    })
    expect(status).toBe(413)
    await server.close({ gracefulTimeoutMs: 20 })
  })
})
