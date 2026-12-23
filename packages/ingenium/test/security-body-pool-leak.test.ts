/**
 * `ctx.body` lives on a pooled context. A handler that starts reading the body
 * and returns without awaiting it leaves a read in flight; when that finished
 * after the context had been handed to another request, its bytes were stored in
 * that request's parse cache.
 */
import { describe, expect, it } from 'vitest'
import { ingenium } from '../src/index.ts'
import { delay, rawConnect, until } from './transport-helpers.ts'

describe('security: request bodies do not cross pooled contexts', () => {
  it('a late body read does not become the body of the next request', async () => {
    const app = ingenium({ poolSize: 1 })
    app.post('/a', (ctx) => {
      ctx.body.text().catch(() => {})
      return 'A'
    })
    let release = (): void => {}
    const gate = new Promise<void>((r) => (release = r))
    let started = false
    let seen: string | undefined
    app.post('/b', async (ctx) => {
      started = true
      await gate
      seen = await ctx.body.text()
      return 'B'
    })
    const server = await app.listen(0)
    try {
      const a = await rawConnect(server.port, 'POST /a HTTP/1.1\r\nHost: x\r\nContent-Length: 7\r\n\r\nSEC')
      await until(() => a.received.endsWith('A'))
      const b = await rawConnect(server.port, 'POST /b HTTP/1.1\r\nHost: x\r\nContent-Length: 5\r\n\r\nhello')
      await until(() => started)
      a.socket.write('RET!')
      await delay(50)
      release()
      await until(() => seen !== undefined)
      expect(seen).toBe('hello')
      a.socket.destroy()
      b.socket.destroy()
    } finally {
      await server.close({ gracefulTimeoutMs: 20 })
    }
  })
})
