/**
 * Passport: a session login with passport-local, and stateless bearer tokens
 * with passport-jwt.
 */
import { createRequire } from 'node:module'
import bodyParser from 'body-parser'
import session from 'express-session'
import passport from 'passport'
import { describe, expect, it } from 'vitest'
import type { ExpressMiddleware } from '../../src/index.ts'
import { bootPair, REDIRECT, type Answer, type Pair, type Seen, type Stack } from './pair.ts'

const require = createRequire(import.meta.url)
const { Strategy: LocalStrategy } = require('passport-local') as {
  Strategy: new (verify: (name: string, password: string, done: (...a: unknown[]) => void) => void) => passport.Strategy
}
const { Strategy: JwtStrategy, ExtractJwt } = require('passport-jwt') as {
  Strategy: new (opts: object, verify: (payload: { sub: string }, done: (...a: unknown[]) => void) => void) => passport.Strategy
  ExtractJwt: { fromAuthHeaderAsBearerToken(): unknown }
}
const jwt = require('jsonwebtoken') as { sign(payload: object, secret: string, opts?: object): string }
/** `passport-strategy`, which every strategy extends. Passport re-exports it. */
const BaseStrategy = passport.Strategy as unknown as new () => {
  redirect(url: string): void
  success(user: unknown): void
  fail(status: number): void
}

/**
 * The two legs of an OAuth login, without a provider: the first request is
 * sent away with `this.redirect()`, the second comes back with a code.
 */
class RedirectStrategy extends BaseStrategy {
  name = 'provider'
  constructor(private readonly find: (code: string) => unknown) {
    super()
  }
  authenticate(req: { query: Record<string, string> }): void {
    const code = req.query['code']
    if (code === undefined) return this.redirect('https://idp.example/authorize?client_id=app&state=s1')
    const user = this.find(code)
    if (user) this.success(user)
    else this.fail(401)
  }
}

interface User {
  id: string
  name: string
  password: string
}
const SECRET = 'jwt-secret'
const form = { 'content-type': 'application/x-www-form-urlencoded' }
const maskSid = (header: string, value: string): string =>
  header === 'set-cookie' ? value.replace(/^connect\.sid=[^;]+/, 'connect.sid=<id>') : value
const json = (r: { body: Buffer }): unknown => JSON.parse(r.body.toString())
const mw = (m: unknown): ExpressMiddleware => m as ExpressMiddleware
const whoami = ({ bag }: Seen): Answer => ({
  json: { authenticated: bag.isAuthenticated(), user: bag.user ? { id: bag.user.id, name: bag.user.name } : null },
})

/** One Passport instance and one user table per side. */
function app(): Stack {
  const users: User[] = [
    { id: '1', name: 'ada', password: 'lovelace' },
    { id: '2', name: 'bob', password: 'builder' },
  ]
  const p = new passport.Passport()
  p.use(
    new LocalStrategy((name, password, done) => {
      const user = users.find((u) => u.name === name)
      if (!user) return done(null, false, { message: 'Unknown user' })
      if (user.password !== password) return done(null, false, { message: 'Wrong password' })
      done(null, user)
    }),
  )
  p.use(
    new JwtStrategy({ jwtFromRequest: ExtractJwt.fromAuthHeaderAsBearerToken(), secretOrKey: SECRET }, (payload, done) => {
      done(null, users.find((u) => u.id === payload.sub) ?? false)
    }),
  )
  p.use(new RedirectStrategy((code) => (code === 'code-for-bob' ? users[1] : undefined)) as unknown as passport.Strategy)
  p.serializeUser((user, done) => done(null, (user as User).id))
  p.deserializeUser((id, done) => done(null, users.find((u) => u.id === id) ?? false))

  return {
    use: [
      mw(bodyParser.urlencoded({ extended: false })),
      mw(session({ secret: 'k', resave: false, saveUninitialized: false })),
      mw(p.initialize()),
      mw(p.session()),
    ],
    routes: [
      { method: 'get', path: '/me', handler: whoami },
      {
        method: 'post',
        path: '/login',
        use: [mw(p.authenticate('local', { successRedirect: '/me', failureRedirect: '/login', failureMessage: true }))],
        handler: () => ({ text: 'not reached' }),
      },
      { method: 'post', path: '/login/api', use: [mw(p.authenticate('local'))], handler: whoami },
      {
        // The custom-callback form, where the app decides what a failure looks like.
        method: 'post',
        path: '/login/custom',
        use: [
          (req, res, next) => {
            p.authenticate('local', (err: unknown, user: User | false, info: { message: string }) => {
              if (err) return next(err)
              if (!user) return res.status(403).json({ reason: info.message })
              req.login(user, next)
            })(req, res, next)
          },
        ],
        handler: whoami,
      },
      {
        method: 'get',
        path: '/login',
        handler: ({ bag }) => ({ json: { messages: bag.session.messages ?? [] } }),
      },
      {
        method: 'get',
        path: '/private',
        use: [(req, res, next) => (req.isAuthenticated() ? next() : res.redirect('/login'))],
        handler: whoami,
      },
      {
        // req.login() and req.logout() called by the route itself.
        method: 'post',
        path: '/impersonate',
        handler: (seen) =>
          new Promise((resolve, reject) => {
            seen.bag.login(users[1], (err: unknown) => (err ? reject(err) : resolve(whoami(seen))))
          }),
      },
      {
        method: 'post',
        path: '/logout',
        handler: ({ bag }) =>
          new Promise((resolve, reject) => {
            bag.logout((err: unknown) => (err ? reject(err) : resolve({ redirect: '/me' })))
          }),
      },
      {
        method: 'post',
        path: '/users/1/delete',
        handler: () => {
          users.shift()
          return { status: 204 }
        },
      },
      { method: 'get', path: '/api/me', use: [mw(p.authenticate('jwt', { session: false }))], handler: whoami },
      { method: 'get', path: '/auth/provider', use: [mw(p.authenticate('provider'))], handler: () => ({ text: 'not reached' }) },
      {
        method: 'get',
        path: '/auth/provider/callback',
        use: [mw(p.authenticate('provider', { successRedirect: '/me', failureRedirect: '/login' }))],
        handler: () => ({ text: 'not reached' }),
      },
    ],
  }
}

const login = (pair: { same: Pair['same'] }, name: string, password: string, path = '/login') =>
  pair.same(path, {
    method: 'POST',
    headers: form,
    body: `username=${name}&password=${password}`,
    mask: maskSid,
    // Passport answers `/login` with `res.redirect()`.
    ...(path === '/login' && REDIRECT),
  })

describe('passport with passport-local and express-session', () => {
  it('redirect flow: login, session cookie, req.user on later requests', async () => {
    const agent = (await bootPair(app)).agent()
    expect(json(await agent.same('/me', { mask: maskSid }))).toEqual({ authenticated: false, user: null })
    const r = await login(agent, 'ada', 'lovelace')
    expect([r.status, r.headers.location]).toEqual([302, '/me'])
    expect(r.headers['set-cookie']?.[0]).toContain('connect.sid=')
    // Deserialized from the session on a new request.
    expect(json(await agent.same('/me', { mask: maskSid }))).toEqual({ authenticated: true, user: { id: '1', name: 'ada' } })
    expect(json(await agent.same('/private', { mask: maskSid }))).toEqual({ authenticated: true, user: { id: '1', name: 'ada' } })
  })

  it('caveat: res.redirect() sends the status and Location, without the body Express adds', async () => {
    const pair = await bootPair(app)
    const both = await pair.send('/login', { method: 'POST', headers: form, body: 'username=ada&password=lovelace' })
    for (const reply of [both.express, both.ingenium]) expect([reply.status, reply.headers.location]).toEqual([302, '/me'])
    expect([both.express.body.toString(), both.express.headers.vary]).toEqual(['Found. Redirecting to /me', 'Accept'])
    expect([both.ingenium.body.toString(), both.ingenium.headers.vary]).toEqual(['', undefined])
  })

  it('failed login: redirect, failure message in the session, no user', async () => {
    const agent = (await bootPair(app)).agent()
    const r = await login(agent, 'ada', 'wrong')
    expect([r.status, r.headers.location]).toEqual([302, '/login'])
    expect(json(await agent.same('/login', { mask: maskSid }))).toEqual({ messages: ['Wrong password'] })
    expect(json(await agent.same('/me', { mask: maskSid }))).toEqual({ authenticated: false, user: null })
    const gate = await agent.same('/private', { mask: maskSid, ...REDIRECT })
    expect([gate.status, gate.headers.location]).toEqual([302, '/login'])
    // Missing credentials never reach the verify callback.
    const empty = await agent.same('/login', { method: 'POST', headers: form, body: '', mask: maskSid, ...REDIRECT })
    expect(empty.status).toBe(302)
  })

  it('without redirects: 401 on failure, req.user in the route on success', async () => {
    const agent = (await bootPair(app)).agent()
    const denied = await login(agent, 'ada', 'wrong', '/login/api')
    expect([denied.status, denied.body.toString()]).toEqual([401, 'Unauthorized'])
    const ok = await login(agent, 'ada', 'lovelace', '/login/api')
    expect(json(ok)).toEqual({ authenticated: true, user: { id: '1', name: 'ada' } })
    expect(json(await agent.same('/me', { mask: maskSid }))).toEqual({ authenticated: true, user: { id: '1', name: 'ada' } })
  })

  it('custom callback with req.login()', async () => {
    const agent = (await bootPair(app)).agent()
    const denied = await login(agent, 'nobody', 'x', '/login/custom')
    expect([denied.status, json(denied)]).toEqual([403, { reason: 'Unknown user' }])
    expect(json(await login(agent, 'bob', 'builder', '/login/custom'))).toEqual({ authenticated: true, user: { id: '2', name: 'bob' } })
    expect(json(await agent.same('/me', { mask: maskSid }))).toEqual({ authenticated: true, user: { id: '2', name: 'bob' } })
  })

  it('login regenerates the session id, so a fixated id is useless afterwards', async () => {
    const pair = await bootPair(app)
    const agent = pair.agent()
    // A failed attempt stores a message, which creates a session to fixate.
    const before = (await login(agent, 'ada', 'wrong')).headers['set-cookie']![0]!.split(';')[0]!
    const after = await agent.send('/login', { method: 'POST', headers: form, body: 'username=ada&password=lovelace' })
    for (const side of ['express', 'ingenium'] as const) {
      expect(after[side].headers['set-cookie']?.[0]).toContain('connect.sid=')
    }
    expect(after.ingenium.headers['set-cookie']![0]!.split(';')[0]).not.toBe(before)
    // Replaying the id from before the login gets an anonymous session on both.
    const replay = await pair.same('/me', { headers: { cookie: before }, mask: maskSid })
    expect(json(replay)).toEqual({ authenticated: false, user: null })
  })

  it('req.login() and req.logout() called from a route', async () => {
    const agent = (await bootPair(app)).agent()
    await login(agent, 'ada', 'lovelace')
    expect(json(await agent.same('/impersonate', { method: 'POST', mask: maskSid }))).toEqual({
      authenticated: true,
      user: { id: '2', name: 'bob' },
    })
    expect(json(await agent.same('/me', { mask: maskSid }))).toEqual({ authenticated: true, user: { id: '2', name: 'bob' } })
    // The route's own redirect: each framework words it its own way.
    const out = await agent.same('/logout', { method: 'POST', mask: maskSid, ...REDIRECT })
    expect([out.status, out.headers.location]).toEqual([302, '/me'])
    expect(json(await agent.same('/me', { mask: maskSid }))).toEqual({ authenticated: false, user: null })
  })

  it('a session whose user no longer exists is anonymous again', async () => {
    const agent = (await bootPair(app)).agent()
    await login(agent, 'ada', 'lovelace')
    await agent.same('/users/1/delete', { method: 'POST', mask: maskSid })
    expect(json(await agent.same('/me', { mask: maskSid }))).toEqual({ authenticated: false, user: null })
  })
})

describe('passport with a redirecting (OAuth-shaped) strategy', () => {
  it('sends the browser to the provider, then logs the user in on the way back', async () => {
    const agent = (await bootPair(app)).agent()
    // Passport writes this redirect itself, header by header, so it matches in full.
    const away = await agent.same('/auth/provider', { mask: maskSid })
    expect([away.status, away.headers.location]).toEqual([302, 'https://idp.example/authorize?client_id=app&state=s1'])
    const back = await agent.same('/auth/provider/callback?code=code-for-bob', { mask: maskSid, ...REDIRECT })
    expect([back.status, back.headers.location]).toEqual([302, '/me'])
    expect(json(await agent.same('/me', { mask: maskSid }))).toEqual({ authenticated: true, user: { id: '2', name: 'bob' } })
  })

  it('a bad code is sent to the failure page, and nobody is logged in', async () => {
    const agent = (await bootPair(app)).agent()
    const back = await agent.same('/auth/provider/callback?code=stolen', { mask: maskSid, ...REDIRECT })
    expect([back.status, back.headers.location]).toEqual([302, '/login'])
    expect(json(await agent.same('/me', { mask: maskSid }))).toEqual({ authenticated: false, user: null })
  })
})

describe('passport-jwt', () => {
  it('accepts a valid bearer token and refuses a missing, forged or expired one', async () => {
    const pair = await bootPair(app)
    const bearer = (token: string): { headers: Record<string, string> } => ({ headers: { authorization: `Bearer ${token}` } })
    const ok = await pair.same('/api/me', bearer(jwt.sign({ sub: '2' }, SECRET)))
    expect(json(ok)).toEqual({ authenticated: true, user: { id: '2', name: 'bob' } })
    // No session is created for a token request.
    expect(ok.headers['set-cookie']).toBeUndefined()
    for (const token of [
      jwt.sign({ sub: '2' }, 'other-secret'),
      jwt.sign({ sub: '2', exp: 1 }, SECRET),
      jwt.sign({ sub: '99' }, SECRET),
      'not-a-token',
    ]) {
      const denied = await pair.same('/api/me', bearer(token))
      expect([denied.status, denied.body.toString()]).toEqual([401, 'Unauthorized'])
    }
    expect((await pair.same('/api/me')).status).toBe(401)
  })
})
