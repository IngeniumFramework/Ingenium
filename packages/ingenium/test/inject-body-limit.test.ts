/** `app.inject()` enforces `maxRequestBytes` like the wire does. */
import { describe, it, expect } from 'vitest'
import { IngeniumApp } from '../src/app.ts'

describe('inject(): maxRequestBytes', () => {
  it('refuses an oversized body before dispatch, whatever would read it', async () => {
    const app = new IngeniumApp({ maxRequestBytes: 10 })
    let ran = false
    app.post('/', async (ctx) => {
      ran = true
      for await (const _ of ctx.body.stream()) void _
      return 'ok'
    })
    const big = await app.inject({ method: 'POST', url: '/', body: 'x'.repeat(11) })
    expect(big.status).toBe(413)
    expect(big.json()).toEqual({ error: 'Request body exceeded 10 bytes', code: 'PAYLOAD_TOO_LARGE' })
    expect(ran).toBe(false)
    expect((await app.inject({ method: 'POST', url: '/', body: 'x'.repeat(10) })).body).toBe('ok')
  })
})
