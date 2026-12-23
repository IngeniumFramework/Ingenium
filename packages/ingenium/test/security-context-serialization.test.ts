/**
 * Regression: `(ctx) => ctx.status(201)` returns the chainable context, which
 * used to be JSON-serialized to the client: request headers, the app object
 * and the cookie signing secrets included.
 */
import { describe, it, expect } from 'vitest'
import { IngeniumApp } from '../src/app.ts'

describe('security: the context is never serialized', () => {
  it('returning ctx keeps the status and sends no body', async () => {
    const app = new IngeniumApp({ cookieSecrets: 'top-secret-key' })
    app.get('/created', (ctx) => ctx.status(201))
    app.get('/headers', (ctx) => ctx.set('x-a', '1'))
    const created = await app.inject({ url: '/created', headers: { cookie: 'sid=abc' } })
    expect(created.status).toBe(201)
    expect(created.body).toBe('')
    const headers = await app.inject({ url: '/headers' })
    expect(headers.status).toBe(204)
    expect(headers.headers['x-a']).toBe('1')
  })

  it('a nested or logged ctx exposes neither secrets nor headers', async () => {
    const app = new IngeniumApp({ cookieSecrets: 'top-secret-key' })
    app.get('/', (ctx) => ({ ctx }))
    const res = await app.inject({ url: '/', headers: { cookie: 'sid=abc' } })
    expect(res.json()).toEqual({ ctx: { method: 'GET', url: '/', status: 200 } })
  })

  it('ctx.state, which references the app, does not expose the app', async () => {
    const app = new IngeniumApp({ cookieSecrets: 'top-secret-key' })
    app.get('/', (ctx) => ctx.state)
    const res = await app.inject({ url: '/' })
    expect(res.status).toBe(200)
    expect(res.body).not.toContain('top-secret-key')
  })
})
