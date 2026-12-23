/**
 * Streamed responses through a response-transforming middleware, over a real
 * socket.
 */
import { once } from 'node:events'
import { Readable } from 'node:stream'
import { setTimeout as sleep } from 'node:timers/promises'
import { createGunzip, gunzipSync } from 'node:zlib'
import type { IncomingMessage } from 'node:http'
import compression from 'compression'
import { describe, expect, it } from 'vitest'
import { expressCompat } from '../src/index.ts'
import { boot, send } from './harness.ts'

const gz = { 'accept-encoding': 'gzip' }
const chunk = Buffer.alloc(64 * 1024, 'a')

describe('compression over streams', () => {
  it('delivers server-sent events as they happen', async () => {
    const source = new Readable({ read() {} })
    const port = await boot((app) => {
      app.use(expressCompat(compression()))
      app.get('/events', (ctx) => ctx.stream(source, 'text/event-stream'))
    })
    const res = await new Promise<IncomingMessage>((resolve) => {
      setTimeout(() => source.push('data: one\n\n'), 20)
      void send(port, '/events', { headers: gz, onResponse: resolve })
    })
    expect(res.headers['content-encoding']).toBe('gzip')
    const text = res.pipe(createGunzip())
    expect(String((await once(text, 'data'))[0])).toBe('data: one\n\n')
    source.push('data: two\n\n')
    expect(String((await once(text, 'data'))[0])).toBe('data: two\n\n')
    text.on('error', () => {})
    res.destroy()
    await once(source, 'close') // the producer learns that the client left
  })

  it('applies backpressure instead of collecting the response', async () => {
    let produced = 0
    const port = await boot((app) => {
      app.use(expressCompat(compression({ filter: () => false })))
      app.get('/big', (ctx) =>
        ctx.stream(
          new Readable({
            read() {
              produced += chunk.length
              this.push(produced > 256 * 1024 * 1024 ? null : chunk)
            },
          }),
          'application/octet-stream',
        ),
      )
    })
    const res = await new Promise<IncomingMessage>((resolve) => {
      void send(port, '/big', { onResponse: resolve })
    })
    res.pause()
    await sleep(200)
    expect(produced).toBeLessThan(32 * 1024 * 1024)
    res.on('error', () => {})
    res.destroy()
  })

  it('round-trips a large stream intact', async () => {
    const port = await boot((app) => {
      app.use(expressCompat(compression()))
      app.get('/file', (ctx) => ctx.stream(Readable.from(Array.from({ length: 100 }, () => chunk)), 'text/plain'))
    })
    const r = await send(port, '/file', { headers: gz })
    expect(r.complete).toBe(true)
    expect(gunzipSync(r.body).length).toBe(100 * chunk.length)
  })

  it('sends every chunk of a synchronous source through the patched write', async () => {
    // Node 26 pipes such a source straight into `_write`, past `res.write`.
    let nativeLeft = 60
    let expressLeft = 60
    const sync = (next: () => number): Readable =>
      new Readable({
        read() {
          this.push(next() > 0 ? chunk : null)
        },
      })
    const port = await boot((app) => {
      app.use(expressCompat(compression()))
      app.get('/native', (ctx) => ctx.stream(sync(() => nativeLeft--), 'text/plain'))
    })
    const native = await send(port, '/native', { headers: gz })
    expect(gunzipSync(native.body).equals(Buffer.alloc(60 * chunk.length, 'a'))).toBe(true)

    // Same for an Express chain that compresses and pipes on one `res`.
    const gzip = compression()
    const port2 = await boot((app) => {
      app.use(
        expressCompat((req, res) =>
          gzip(req, res, () => {
            res.setHeader('content-type', 'text/plain')
            sync(() => expressLeft--).pipe(res)
          }),
        ),
      )
      app.get('/', () => 'unused')
    })
    const express = await send(port2, '/', { headers: gz })
    expect(gunzipSync(express.body).equals(Buffer.alloc(60 * chunk.length, 'a'))).toBe(true)
  })

  it('a source that fails midway truncates the response and the server survives', async () => {
    const port = await boot((app) => {
      app.use(expressCompat(compression()))
      app.get('/broken', (ctx) => {
        let n = 0
        ctx.stream(
          new Readable({
            read() {
              if (n++ < 40) this.push(chunk)
              else this.destroy(new Error('disk gone'))
            },
          }),
          'text/plain',
        )
      })
      app.get('/ok', () => 'fine')
    })
    expect((await send(port, '/broken', { headers: gz })).complete).toBe(false)
    expect((await send(port, '/ok')).body.toString()).toBe('fine')
  })

  it('a source that already failed gives a clean 500', async () => {
    const port = await boot((app) => {
      app.use(expressCompat(compression()))
      app.get('/dead', async (ctx) => {
        const s = new Readable({ read() {} })
        ctx.stream(s, 'text/plain')
        s.destroy(new Error('ENOENT'))
        await sleep(5)
      })
    })
    const r = await send(port, '/dead', { headers: gz })
    expect(r.status).toBe(500)
    expect(r.complete).toBe(true)
  })
})

describe('a middleware that writes a large response itself', () => {
  it('streams it once it passes the collection limit', async () => {
    let written = 0
    const port = await boot((app) => {
      app.use(
        expressCompat((_req, res) => {
          res.setHeader('x-mw', 'yes')
          new Readable({
            read() {
              written += chunk.length
              this.push(written > 64 * 1024 * 1024 ? null : chunk)
            },
          }).pipe(res)
        }),
      )
      app.get('/', () => 'unused')
    })
    const res = await new Promise<IncomingMessage>((resolve) => {
      void send(port, '/', { onResponse: resolve })
    })
    expect(res.headers['x-mw']).toBe('yes')
    res.pause()
    await sleep(100)
    expect(written).toBeLessThan(32 * 1024 * 1024)
    let total = 0
    for await (const c of res) total += (c as Buffer).length
    expect(total).toBe(64 * 1024 * 1024)
  })
})
