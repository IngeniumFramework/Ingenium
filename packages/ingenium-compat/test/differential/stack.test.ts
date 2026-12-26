/**
 * The middleware together, in the order a typical Express app mounts it. Each
 * package has its own tests; this is for what only shows when they are stacked:
 * a logger around a compressor around a session.
 */
import { createRequire } from 'node:module'
import { Writable } from 'node:stream'
import { gunzipSync } from 'node:zlib'
import bodyParser from 'body-parser'
import compression from 'compression'
import cookieParser from 'cookie-parser'
import cors from 'cors'
import { rateLimit } from 'express-rate-limit'
import session from 'express-session'
import helmet from 'helmet'
import morgan from 'morgan'
import passport from 'passport'
import { describe, expect, it } from 'vitest'
import type { ExpressMiddleware } from '../../src/index.ts'
import { bootPair, logged, REDIRECT, type Stack } from './pair.ts'

const require = createRequire(import.meta.url)
const { Strategy: LocalStrategy } = require('passport-local') as {
  Strategy: new (verify: (name: string, password: string, done: (...a: unknown[]) => void) => void) => passport.Strategy
}
const responseTime = require('response-time') as () => ExpressMiddleware

const mw = (m: unknown): ExpressMiddleware => m as ExpressMiddleware
const gz = { 'accept-encoding': 'gzip', origin: 'https://app.example' }
const form = { ...gz, 'content-type': 'application/x-www-form-urlencoded' }
/** Random or clock-bound values: the session id, the response time, the rate-limit window. */
const mask = (header: string, value: string): string =>
  header === 'set-cookie'
    ? value.replace(/^connect\.sid=[^;]+/, 'connect.sid=<id>')
    : header === 'x-response-time' || header === 'ratelimit-reset'
      ? 'N'
      : header === 'ratelimit-policy' || header === 'ratelimit'
        ? value.replace(/\d+$/, 'N')
        : value

describe('a typical production stack', () => {
  it('logs in, serves compressed JSON to the session, limits, logs, and fails the same way', async () => {
    const logs: Record<'express' | 'ingenium', string[]> = { express: [], ingenium: [] }
    let side: 'express' | 'ingenium' = 'express'
    const pair = await bootPair((): Stack => {
      const lines = logs[side]
      side = 'ingenium'
      const stream = new Writable({
        write(chunk, _enc, cb) {
          lines.push(String(chunk).trim())
          cb()
        },
      })
      const p = new passport.Passport()
      p.use(new LocalStrategy((name, password, done) => done(null, password === 'pw' ? { id: name } : false)))
      p.serializeUser((user, done) => done(null, (user as { id: string }).id))
      p.deserializeUser((id, done) => done(null, { id }))
      return {
        use: [
          mw(morgan(':method :url :status :res[content-encoding]', { stream })),
          responseTime(),
          mw(helmet()),
          mw(cors({ origin: 'https://app.example', credentials: true })),
          mw(rateLimit({ windowMs: 60_000, limit: 5, standardHeaders: 'draft-7', legacyHeaders: false })),
          mw(compression({ threshold: 64 })),
          mw(cookieParser()),
          mw(bodyParser.urlencoded({ extended: false })),
          mw(session({ secret: 'k', resave: false, saveUninitialized: false })),
          mw(p.initialize()),
          mw(p.session()),
        ],
        routes: [
          {
            method: 'post',
            path: '/login',
            use: [mw(p.authenticate('local', { successRedirect: '/me', failureRedirect: '/login' }))],
            handler: () => ({ text: 'not reached' }),
          },
          {
            method: 'get',
            path: '/me',
            handler: ({ bag }) => ({ json: { user: bag.user ?? null, cookies: Object.keys(bag.cookies), pad: 'x'.repeat(200) } }),
          },
          {
            method: 'get',
            path: '/boom',
            handler: () => {
              throw new Error('boom')
            },
          },
        ],
      }
    })
    const agent = pair.agent()
    const anonymous = await agent.same('/me', { headers: gz, mask })
    expect(JSON.parse(gunzipSync(anonymous.body).toString()).user).toBeNull()

    const login = await agent.same('/login', { method: 'POST', headers: form, body: 'username=ada&password=pw', mask, ...REDIRECT })
    expect([login.status, login.headers.location]).toEqual([302, '/me'])

    const me = await agent.same('/me', { headers: gz, mask })
    expect(JSON.parse(gunzipSync(me.body).toString())).toMatchObject({ user: { id: 'ada' }, cookies: ['connect.sid'] })
    expect(me.headers).toMatchObject({
      'content-encoding': 'gzip',
      'access-control-allow-origin': 'https://app.example',
      'x-content-type-options': 'nosniff',
      ratelimit: expect.stringMatching(/^limit=5, remaining=2, reset=/),
    })

    // Error and "not found" replies are written after the stack has returned
    // (see the compression and morgan caveats), so only what survives that is
    // compared: status, security, CORS and rate-limit headers.
    const boundary = { mask, compareBody: false, ignore: ['content-encoding', 'vary'] }
    expect((await agent.same('/boom', { headers: gz, ...boundary })).status).toBe(500)
    expect((await agent.same('/nowhere', { headers: gz, ...boundary })).status).toBe(404)
    const limited = await agent.same('/me', { headers: gz, mask })
    expect(limited.status).toBe(429)

    await Promise.all([logged(logs.express, 6), logged(logs.ingenium, 6)])
    expect(logs.express).toEqual([
      'GET /me 200 gzip',
      'POST /login 302 -',
      'GET /me 200 gzip',
      'GET /boom 500 -',
      'GET /nowhere 404 -',
      'GET /me 429 -',
    ])
    expect(logs.ingenium).toEqual([
      'GET /me 200 gzip',
      'POST /login 302 -',
      'GET /me 200 gzip',
      'GET /boom - -',
      'GET /nowhere - -',
      'GET /me 429 -',
    ])
  })
})
