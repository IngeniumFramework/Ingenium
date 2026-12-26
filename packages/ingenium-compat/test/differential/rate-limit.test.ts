/**
 * Rate limiting, which depends on `req.ip` and on the proxy settings.
 */
import { rateLimit } from 'express-rate-limit'
import { slowDown } from 'express-slow-down'
import { describe, expect, it } from 'vitest'
import { expressCompat, type ExpressMiddleware } from '../../src/index.ts'
import { boot, send } from '../harness.ts'
import { bootPair, type Route } from './pair.ts'

const mw = (m: unknown): ExpressMiddleware => m as ExpressMiddleware
const route: Route = { method: 'get', path: '/', handler: ({ bag }) => ({ json: { remaining: bag.rateLimit?.remaining ?? null } }) }
/** The window's reset time moves with the clock. */
const maskReset = (header: string, value: string): string =>
  header === 'ratelimit-reset' || header === 'retry-after' || header === 'x-ratelimit-reset'
    ? 'N'
    : header === 'ratelimit' || header === 'ratelimit-policy'
      ? value.replace(/t=\d+/, 't=N')
      : value

describe('express-rate-limit', () => {
  it('counts per client and answers 429 with the same headers as Express', async () => {
    const pair = await bootPair(() => ({
      use: [mw(rateLimit({ windowMs: 60_000, limit: 2, standardHeaders: 'draft-7', legacyHeaders: true }))],
      routes: [route],
    }))
    for (const remaining of [1, 0]) {
      const r = await pair.same('/', { mask: maskReset })
      expect(JSON.parse(r.body.toString())).toEqual({ remaining })
      expect(r.headers['x-ratelimit-remaining']).toBe(String(remaining))
    }
    const limited = await pair.same('/', { mask: maskReset })
    expect([limited.status, limited.body.toString()]).toEqual([429, 'Too many requests, please try again later.'])
    expect(limited.headers['retry-after']).toBeDefined()
    expect(limited.headers.ratelimit).toMatch(/^limit=2, remaining=0, reset=\d+$/)
  })

  it('draft-8 headers, a custom handler and skipped requests match', async () => {
    const pair = await bootPair(() => ({
      use: [
        mw(
          rateLimit({
            windowMs: 60_000,
            limit: 1,
            standardHeaders: 'draft-8',
            legacyHeaders: false,
            skip: (req) => req.headers['x-internal'] === '1',
            handler: (_req, res, _next, options) => {
              res.status(options.statusCode).json({ error: 'slow down' })
            },
          }),
        ),
      ],
      routes: [route],
    }))
    await pair.same('/', { mask: maskReset })
    const limited = await pair.same('/', { mask: maskReset })
    expect([limited.status, JSON.parse(limited.body.toString())]).toEqual([429, { error: 'slow down' }])
    const skipped = await pair.same('/', { headers: { 'x-internal': '1' }, mask: maskReset })
    expect(skipped.status).toBe(200)
  })

  it('behind a trusted proxy, clients are told apart by X-Forwarded-For', async () => {
    const pair = await bootPair(() => ({
      trustProxy: true,
      // `trustProxy: true` is what this test is about; the library warns that it is permissive.
      use: [mw(rateLimit({ windowMs: 60_000, limit: 1, legacyHeaders: false, validate: { trustProxy: false } }))],
      routes: [route],
    }))
    const from = (ip: string) => pair.same('/', { headers: { 'x-forwarded-for': ip }, mask: maskReset })
    expect((await from('203.0.113.7')).status).toBe(200)
    expect((await from('203.0.113.7')).status).toBe(429)
    expect((await from('203.0.113.8')).status).toBe(200)
    // IPv6 clients are grouped by /56, the library's default.
    expect((await from('2001:db8:1:1::1')).status).toBe(200)
    expect((await from('2001:db8:1:1::2')).status).toBe(429)
  })

  it('its own request checks find nothing to complain about in the shim', async () => {
    const complaints: string[] = []
    const original = console.error
    console.error = (...args: unknown[]) => void complaints.push(args.map(String).join(' '))
    try {
      // Ingenium only: Express without `trust proxy` is told off for the
      // forwarded header, which is not what this test is about.
      const port = await boot((app) => {
        app.use(expressCompat(mw(rateLimit({ windowMs: 60_000, limit: 5 }))))
        app.get('/', () => 'ok')
      })
      expect((await send(port, '/')).status).toBe(200)
      expect((await send(port, '/', { headers: { forwarded: 'for=203.0.113.9' } })).status).toBe(200)
    } finally {
      console.error = original
    }
    expect(complaints.filter((line) => line.includes('ERR_ERL'))).toEqual([])
  })
})

describe('express-slow-down', () => {
  it('delays requests past the limit by the same amount as under Express', async () => {
    const pair = await bootPair(() => ({
      use: [mw(slowDown({ windowMs: 60_000, delayAfter: 1, delayMs: (hits) => (hits - 1) * 60 }))],
      routes: [
        {
          method: 'get',
          path: '/',
          handler: ({ bag }) => ({ json: { delay: bag.slowDown.delay, used: bag.slowDown.used } }),
        },
      ],
    }))
    const timed = async (): Promise<{ ms: number; body: unknown }> => {
      const start = performance.now()
      const both = await pair.send('/')
      expect(both.ingenium.body.toString()).toBe(both.express.body.toString())
      return { ms: (performance.now() - start) / 2, body: JSON.parse(both.ingenium.body.toString()) }
    }
    expect((await timed()).body).toEqual({ delay: 0, used: 1 })
    const second = await timed()
    expect(second.body).toEqual({ delay: 60, used: 2 })
    expect(second.ms).toBeGreaterThanOrEqual(55)
    const third = await timed()
    expect(third.body).toEqual({ delay: 120, used: 3 })
    expect(third.ms).toBeGreaterThanOrEqual(110)
  })
})
