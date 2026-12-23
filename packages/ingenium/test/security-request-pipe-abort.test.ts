/**
 * `ctx.body.stream().pipe(destination)` when the client cuts the upload or goes
 * over the cap. An unhandled 'error' event fails the vitest run, so "the process
 * survives" is asserted by these tests completing.
 */
import { afterEach, describe, expect, it } from 'vitest'
import { Writable } from 'node:stream'
import { ingenium, Http2cAdapter, type IngeniumApp } from '../src/index.ts'
import type { ListeningServer } from '../src/transport/types.ts'
import { H2, h2frame, H2_POST_HEADERS, H2_PREFACE, rawConnect, until } from './transport-helpers.ts'

let server: ListeningServer | undefined
afterEach(async () => {
  await server?.close({ gracefulTimeoutMs: 20 })
  server = undefined
})

class Sink extends Writable {
  received = 0
  override _write(chunk: Buffer, _encoding: string, callback: () => void): void {
    this.received += chunk.length
    callback()
  }
}

function pipeApp(sink: Sink, options?: { end: boolean }, h2 = false): IngeniumApp {
  const app = ingenium({ maxRequestBytes: 1_000, ...(h2 ? { transport: new Http2cAdapter() } : {}) })
  // The usual way to write it: no 'error' listener anywhere.
  app.post('/', (ctx) => {
    ctx.body.stream().pipe(sink, options)
    return new Promise<string>((resolve) => sink.on('finish', () => resolve('done')))
  })
  return app
}

const head = (framing: string): string => `POST / HTTP/1.1\r\nHost: x\r\n${framing}\r\n\r\n`

describe('security: piping a request body that fails', () => {
  it.each([
    ['chunked', `${head('Transfer-Encoding: chunked')}5\r\nhello\r\n`],
    ['content-length', `${head('Content-Length: 500')}hello`],
  ])('closes the destination when the client aborts (%s)', async (_name, bytes) => {
    const sink = new Sink()
    server = await pipeApp(sink).listen(0)
    const client = await rawConnect(server.port, bytes)
    await until(() => sink.received === 5)
    client.socket.destroy()
    await until(() => sink.closed)
    expect(sink.errored).toMatchObject({ statusCode: 400 })
  })

  it('closes the destination when the body goes over the cap', async () => {
    const sink = new Sink()
    server = await pipeApp(sink).listen(0)
    const client = await rawConnect(
      server.port,
      `${head('Transfer-Encoding: chunked')}7d0\r\n${'x'.repeat(2_000)}\r\n0\r\n\r\n`,
    )
    await until(() => sink.closed)
    expect(sink.errored).toMatchObject({ statusCode: 413 })
    client.socket.destroy()
  })

  it('closes the destination when an HTTP/2 upload with a Content-Length is reset', async () => {
    const sink = new Sink()
    server = await pipeApp(sink, undefined, true).listen(0)
    // `content-length: 500` as a literal header field with an indexed name (28).
    const contentLength = Buffer.concat([Buffer.from([0x0f, 0x0d, 3]), Buffer.from('500')])
    const client = await rawConnect(
      server.port,
      Buffer.concat([
        H2_PREFACE,
        h2frame(H2.SETTINGS, 0, 0, Buffer.alloc(0)),
        h2frame(H2.HEADERS, 0x4, 1, Buffer.concat([H2_POST_HEADERS, contentLength])),
        h2frame(H2.DATA, 0, 1, Buffer.from('hello')),
      ]),
    )
    await until(() => sink.received === 5)
    client.socket.write(h2frame(H2.RST_STREAM, 0, 1, Buffer.alloc(4)))
    await until(() => sink.closed)
    // Not finished: 5 of 500 bytes must not pass for a complete upload.
    expect(sink.writableFinished).toBe(false)
    client.socket.destroy()
  })

  it('still reports the error to a listener on the destination', async () => {
    const sink = new Sink()
    const errors: unknown[] = []
    sink.on('error', (err) => errors.push(err))
    server = await pipeApp(sink).listen(0)
    const client = await rawConnect(server.port, `${head('Transfer-Encoding: chunked')}5\r\nhello\r\n`)
    await until(() => sink.received === 5)
    client.socket.destroy()
    await until(() => errors.length > 0)
    expect(errors).toEqual([expect.objectContaining({ statusCode: 400 })])
  })

  it('does not hide errors of the destination itself', async () => {
    const app = ingenium()
    let hiddenBy = -1
    const sink = new Sink()
    app.post('/', (ctx) => {
      const before = sink.listenerCount('error')
      ctx.body.stream().pipe(sink)
      // `pipe()` adds one of its own, which rethrows when it is the only one.
      hiddenBy = sink.listenerCount('error') - before - 1
      return new Promise<string>((resolve) => sink.on('finish', () => resolve('done')))
    })
    server = await app.listen(0)
    const res = await fetch(`http://127.0.0.1:${server.port}/`, { method: 'POST', body: 'hello' })
    expect(await res.text()).toBe('done')
    expect(hiddenBy).toBe(0)
  })

  it('leaves a shared destination open with { end: false }', async () => {
    const sink = new Sink()
    server = await pipeApp(sink, { end: false }).listen(0)
    const client = await rawConnect(server.port, `${head('Transfer-Encoding: chunked')}5\r\nhello\r\n`)
    await until(() => sink.received === 5)
    client.socket.destroy()
    await client.closed
    await new Promise((r) => setTimeout(r, 50))
    expect(sink.destroyed).toBe(false)
  })
})
