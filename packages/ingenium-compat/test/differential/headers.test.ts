/**
 * Middleware that only reads the request and sets response headers.
 */
import { createRequire } from 'node:module'
import cors from 'cors'
import helmet from 'helmet'
import { describe, expect, it } from 'vitest'
import type { ExpressMiddleware } from '../../src/index.ts'
import { bootPair, type Route } from './pair.ts'

const require = createRequire(import.meta.url)
const responseTime = require('response-time') as (opts?: object) => ExpressMiddleware
const vhost = require('vhost') as (host: string, handle: ExpressMiddleware) => ExpressMiddleware

const hello: Route = { method: 'get', path: '/', handler: () => ({ json: { ok: true } }) }

describe('cors', () => {
  it('simple request, preflight, disallowed origin and reflected headers match Express', async () => {
    const pair = await bootPair(() => ({
      use: [cors({ origin: ['https://app.example'], credentials: true, exposedHeaders: ['x-total'], maxAge: 600 })],
      routes: [hello, { method: 'post', path: '/', handler: () => ({ status: 201, json: { made: true } }) }],
    }))
    const ok = await pair.same('/', { headers: { origin: 'https://app.example' } })
    expect(ok.headers['access-control-allow-origin']).toBe('https://app.example')
    expect(ok.headers['access-control-allow-credentials']).toBe('true')

    const other = await pair.same('/', { headers: { origin: 'https://evil.example' } })
    expect(other.headers['access-control-allow-origin']).toBeUndefined()

    const preflight = await pair.same('/', {
      method: 'OPTIONS',
      headers: {
        origin: 'https://app.example',
        'access-control-request-method': 'POST',
        'access-control-request-headers': 'content-type, x-token',
      },
    })
    expect(preflight.status).toBe(204)
    expect(preflight.headers['access-control-allow-headers']).toBe('content-type, x-token')
    expect(preflight.headers['access-control-max-age']).toBe('600')

    await pair.same('/', { method: 'POST', headers: { origin: 'https://app.example' } })
    await pair.same('/missing', { headers: { origin: 'https://app.example' }, compareBody: false })
  })

  it('preflightContinue hands OPTIONS to the route', async () => {
    const pair = await bootPair(() => ({
      use: [cors({ preflightContinue: true })],
      routes: [hello, { method: 'options', path: '/', handler: () => ({ text: 'route' }) }],
    }))
    await pair.same('/', { headers: { origin: 'https://a.example' } })
    const r = await pair.same('/', {
      method: 'OPTIONS',
      headers: { origin: 'https://a.example', 'access-control-request-method': 'GET' },
    })
    expect(r.body.toString()).toBe('route')
    expect(r.headers['access-control-allow-methods']).toContain('GET')
  })
})

describe('helmet', () => {
  it('sends the same default headers as under Express', async () => {
    const pair = await bootPair(() => ({ use: [helmet()], routes: [hello] }))
    const r = await pair.same('/')
    expect(r.headers['content-security-policy']).toContain("default-src 'self'")
    expect(r.headers['strict-transport-security']).toContain('max-age=')
    expect(r.headers['x-content-type-options']).toBe('nosniff')
    await pair.same('/missing', { compareBody: false })
  })

  it('custom directives and disabled parts match', async () => {
    const pair = await bootPair(() => ({
      use: [
        helmet({
          contentSecurityPolicy: { directives: { 'script-src': ["'self'", 'https://cdn.example'] } },
          frameguard: { action: 'deny' },
          hsts: false,
        }),
      ],
      routes: [hello],
    }))
    const r = await pair.same('/')
    expect(r.headers['x-frame-options']).toBe('DENY')
    expect(r.headers['strict-transport-security']).toBeUndefined()
  })
})

describe('response-time', () => {
  it('adds X-Response-Time on both', async () => {
    const pair = await bootPair(() => ({ use: [responseTime({ digits: 0 })], routes: [hello] }))
    const r = await pair.same('/', { mask: (h, v) => (h === 'x-response-time' ? v.replace(/^\d+/, 'N') : v) })
    expect(r.headers['x-response-time']).toMatch(/^\d+ms$/)
  })
})

describe('vhost', () => {
  it('runs the handler for a matching Host only, with req.vhost set', async () => {
    const pair = await bootPair(() => ({
      use: [
        vhost('*.tenant.example', (req, res) => {
          res.setHeader('content-type', 'text/plain')
          res.end(`tenant ${req.vhost[0]} at ${req.vhost.hostname}`)
        }),
      ],
      routes: [hello],
    }))
    const tenant = await pair.same('/', { headers: { host: 'acme.tenant.example' } })
    expect(tenant.body.toString()).toBe('tenant acme at acme.tenant.example')
    const other = await pair.same('/', { headers: { host: 'www.example' } })
    expect(JSON.parse(other.body.toString())).toEqual({ ok: true })
  })
})
