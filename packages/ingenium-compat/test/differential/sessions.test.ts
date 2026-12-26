/**
 * Cookies and sessions.
 */
import { createHmac } from 'node:crypto'
import { createRequire } from 'node:module'
import cookieParser from 'cookie-parser'
import session from 'express-session'
import { describe, expect, it } from 'vitest'
import type { ExpressMiddleware } from '../../src/index.ts'
import { bootPair, type Route, type Stack } from './pair.ts'

const require = createRequire(import.meta.url)
const cookieSession = require('cookie-session') as (opts: object) => ExpressMiddleware

/** A cookie value signed the way cookie-parser expects: `s:<value>.<hmac>`. */
const signed = (value: string, secret: string): string =>
  `s:${value}.${createHmac('sha256', secret).update(value).digest('base64').replace(/=+$/, '')}`

/** Session ids and their signatures are random; the cookie's name and attributes are not. */
const maskSid = (header: string, value: string): string =>
  header === 'set-cookie'
    ? value.replace(/^(connect\.sid|sid)=[^;]+/, '$1=<id>').replace(/Expires=[^;]+/i, 'Expires=<date>')
    : value

describe('cookie-parser', () => {
  it('req.cookies, JSON cookies and signed cookies match Express', async () => {
    const pair = await bootPair(() => ({
      use: [cookieParser('s3cret')],
      routes: [
        {
          method: 'get',
          path: '/',
          handler: ({ bag }) => ({ json: { cookies: bag.cookies, signed: bag.signedCookies, secret: bag.secret } }),
        },
      ],
    }))
    const cookies = { theme: 'dark', prefs: 'j:{"a":1}', user: signed('ada', 's3cret'), forged: 's:ada.bad' }
    const r = await pair.same('/', {
      headers: {
        cookie: Object.entries(cookies)
          .map(([name, value]) => `${name}=${encodeURIComponent(value)}`)
          .join('; '),
      },
    })
    expect(JSON.parse(r.body.toString())).toEqual({
      cookies: { theme: 'dark', prefs: { a: 1 } },
      signed: { user: 'ada', forged: false },
      secret: 's3cret',
    })
    const none = await pair.same('/')
    expect(JSON.parse(none.body.toString()).cookies).toEqual({})
  })
})

describe('express-session', () => {
  const counter: Route[] = [
    {
      method: 'get',
      path: '/count',
      handler: ({ bag }) => {
        bag.session.n = (bag.session.n ?? 0) + 1
        return { json: { n: bag.session.n } }
      },
    },
    { method: 'get', path: '/peek', handler: ({ bag }) => ({ json: { n: bag.session.n ?? null } }) },
    {
      method: 'post',
      path: '/regenerate',
      handler: ({ bag }) =>
        new Promise((resolve, reject) => {
          const before = bag.sessionID
          bag.session.regenerate((err: unknown) => {
            if (err) return reject(err)
            bag.session.fresh = true
            resolve({ json: { changed: bag.sessionID !== before, fresh: bag.session.fresh } })
          })
        }),
    },
    {
      method: 'post',
      path: '/destroy',
      handler: ({ bag }) =>
        new Promise((resolve, reject) => {
          bag.session.destroy((err: unknown) => (err ? reject(err) : resolve({ json: { session: bag.session ?? null } })))
        }),
    },
  ]
  const stack = (opts: session.SessionOptions) => (): Stack => ({
    use: [session(opts) as unknown as ExpressMiddleware],
    routes: counter,
  })

  it('counts across requests, and sets the cookie only when Express does', async () => {
    const pair = await bootPair(stack({ secret: 'k', resave: false, saveUninitialized: false }))
    const agent = pair.agent()
    // Nothing stored, nothing set.
    const untouched = await agent.same('/peek', { mask: maskSid })
    expect(untouched.headers['set-cookie']).toBeUndefined()
    const first = await agent.same('/count', { mask: maskSid })
    expect(first.headers['set-cookie']?.[0]).toMatch(/^connect\.sid=s%3A.+; Path=\/; HttpOnly$/)
    for (const n of [2, 3]) {
      const r = await agent.same('/count', { mask: maskSid })
      expect(JSON.parse(r.body.toString())).toEqual({ n })
      expect(r.headers['set-cookie']).toBeUndefined()
    }
    // A cookie that was tampered with is a new session on both.
    const forged = await pair.same('/peek', { headers: { cookie: 'connect.sid=s%3Aabc.def' }, mask: maskSid })
    expect(JSON.parse(forged.body.toString())).toEqual({ n: null })
  })

  it('rolling, maxAge, a custom name and saveUninitialized match', async () => {
    const pair = await bootPair(
      stack({
        secret: ['new', 'old'],
        name: 'sid',
        resave: false,
        rolling: true,
        saveUninitialized: true,
        cookie: { maxAge: 60_000, sameSite: 'lax', path: '/' },
      }),
    )
    const agent = pair.agent()
    for (const path of ['/peek', '/count', '/count']) {
      const r = await agent.same(path, { mask: maskSid })
      expect(r.headers['set-cookie']?.[0]).toMatch(/^sid=.+; Path=\/; Expires=.+; HttpOnly; SameSite=Lax$/)
    }
  })

  it('session.regenerate() and session.destroy() in a route', async () => {
    const pair = await bootPair(stack({ secret: 'k', resave: false, saveUninitialized: false }))
    const agent = pair.agent()
    await agent.same('/count', { mask: maskSid })
    const regenerated = await agent.send('/regenerate', { method: 'POST' })
    expect(JSON.parse(regenerated.express.body.toString())).toEqual({ changed: true, fresh: true })
    expect(JSON.parse(regenerated.ingenium.body.toString())).toEqual({ changed: true, fresh: true })
    // The old session's data is gone, the new one was stored.
    const after = await agent.same('/peek', { mask: maskSid })
    expect(JSON.parse(after.body.toString())).toEqual({ n: null })
    await agent.same('/count', { mask: maskSid })
    const destroyed = await agent.send('/destroy', { method: 'POST' })
    expect(JSON.parse(destroyed.express.body.toString())).toEqual({ session: null })
    // Caveat: Express deletes `req.session`. `ctx.state.session` keeps the
    // destroyed object until the request is over. It is not stored again:
    const gone = await agent.same('/peek', { mask: maskSid })
    expect(JSON.parse(gone.body.toString())).toEqual({ n: null })
    expect(JSON.parse(destroyed.ingenium.body.toString()).session).toMatchObject({ n: 1 })
  })

  it('a session changed by a route that then throws is still saved', async () => {
    const pair = await bootPair(() => ({
      use: [session({ secret: 'k', resave: false, saveUninitialized: false }) as unknown as ExpressMiddleware],
      routes: [
        ...counter,
        {
          method: 'get',
          path: '/boom',
          handler: ({ bag }) => {
            bag.session.n = 41
            throw new Error('after the session was changed')
          },
        },
      ],
    }))
    const agent = pair.agent()
    const failed = await agent.same('/boom', { mask: maskSid, compareBody: false })
    expect([failed.status, failed.headers['set-cookie']?.length]).toEqual([500, 1])
    expect(JSON.parse((await agent.same('/count', { mask: maskSid })).body.toString())).toEqual({ n: 42 })
    // A request no route answers does not create a session on either side.
    const missing = await pair.same('/missing', { mask: maskSid, compareBody: false })
    expect(missing.headers['set-cookie']).toBeUndefined()
  })

  it('a secure cookie is only set over HTTPS, as told by a trusted proxy', async () => {
    const pair = await bootPair(() => ({
      trustProxy: true,
      use: [session({ secret: 'k', resave: false, saveUninitialized: true, cookie: { secure: true } }) as unknown as ExpressMiddleware],
      routes: counter,
    }))
    const plain = await pair.same('/peek', { mask: maskSid })
    expect(plain.headers['set-cookie']).toBeUndefined()
    const tls = await pair.same('/peek', { headers: { 'x-forwarded-proto': 'https' }, mask: maskSid })
    expect(tls.headers['set-cookie']?.[0]).toContain('Secure')
  })
})

describe('cookie-session', () => {
  const stack = (): Stack => ({
    use: [cookieSession({ name: 'sess', keys: ['k1', 'k0'], maxAge: 60_000 })],
    routes: [
      {
        method: 'get',
        path: '/count',
        handler: ({ bag }) => {
          bag.session.n = (bag.session.n ?? 0) + 1
          return { json: { n: bag.session.n, isNew: bag.session.isNew } }
        },
      },
      { method: 'get', path: '/peek', handler: ({ bag }) => ({ json: { n: bag.session.n ?? null } }) },
      {
        method: 'post',
        path: '/logout',
        handler: ({ bag }) => {
          bag.session = null
          return { json: { ok: true } }
        },
      },
    ],
  })
  const maskExpires = (header: string, value: string): string =>
    header === 'set-cookie' ? value.replace(/expires=[^;]+/i, 'expires=<date>') : value

  it('stores the session in a signed cookie, byte for byte like Express', async () => {
    const pair = await bootPair(stack)
    const agent = pair.agent()
    const untouched = await agent.same('/peek', { mask: maskExpires })
    expect(untouched.headers['set-cookie']).toBeUndefined()
    const first = await agent.same('/count', { mask: maskExpires })
    expect(first.headers['set-cookie']).toHaveLength(2) // sess and sess.sig
    const second = await agent.same('/count', { mask: maskExpires })
    expect(JSON.parse(second.body.toString())).toEqual({ n: 2, isNew: false })
    // A forged signature is ignored on both.
    await pair.same('/peek', { headers: { cookie: 'sess=eyJuIjo5OX0=; sess.sig=forged' }, mask: maskExpires })
  })

  it('`session = null` in a route clears the cookie', async () => {
    const pair = await bootPair(stack)
    const agent = pair.agent()
    await agent.same('/count', { mask: maskExpires })
    const out = await agent.same('/logout', { method: 'POST', mask: maskExpires })
    expect(out.headers['set-cookie']?.[0]).toMatch(/^sess=;/)
    expect(JSON.parse((await agent.same('/peek', { mask: maskExpires })).body.toString())).toEqual({ n: null })
  })
})
