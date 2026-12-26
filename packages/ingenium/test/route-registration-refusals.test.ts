/**
 * What a route registration refuses, and what a handler written for another
 * framework does when it is registered anyway.
 *
 * WHY these are pinned: both are how a half-ported Express app fails. Failing
 * loudly (a throw at startup, a 500 at request time) is the safe outcome. The
 * unsafe one is a guard that registers, answers nothing and lets the request
 * through. `ingenium migrate` leaves code it cannot convert as it was and
 * relies on that code failing closed here.
 */
import { describe, expect, it } from 'vitest'
import { Router, ingenium } from '../src/index.ts'

const handler = (): { ok: true } => ({ ok: true })

describe('a route path that is not a string', () => {
  it('is refused by the app, a scope, a router and route()', () => {
    const app = ingenium()
    const router = new Router()
    const registrations: Array<[string, (path: any) => unknown]> = [
      ['app.get', (path) => app.get(path, handler)],
      ['app.method', (path) => app.method('POST', path, handler)],
      ['app.route', (path) => app.route(path).get(handler)],
      ['router.get', (path) => router.get(path, handler)],
      ['router.route', (path) => router.route(path).delete(handler)],
      ['scope.get', (path) => app.scope('/api', (scope) => void scope.get(path, handler))],
    ]
    for (const [name, register] of registrations) {
      expect(() => register(/^\/admin/), `${name} with a RegExp`).toThrow(/path must be a string, got RegExp/)
      expect(() => register(['/a', '/b']), `${name} with an array`).toThrow(/path must be a string, got an array/)
      expect(() => register(undefined), `${name} with undefined`).toThrow(TypeError)
    }
  })

  it('leaves no route behind', async () => {
    const app = ingenium()
    expect(() => (app as any).get(/re/, handler)).toThrow(TypeError)
    // Turned into text, the pattern above used to become the route `/re/`.
    for (const url of ['/re', '/re/', '//re/']) {
      expect((await app.inject({ method: 'GET', url })).status).toBe(404)
    }
  })
})

describe('a handler written for Express, registered as it is', () => {
  it('fails the request instead of letting it through', async () => {
    const app = ingenium()
    let reached = false
    // The guard: Express would call it with (req, res, next).
    const requireAuth = (req: any, res: any, next: any): void => {
      if (!req.headers.authorization) return void res.status(401).json({ error: 'unauthorized' })
      next()
    }
    ;(app as any).get('/admin/users', requireAuth, () => {
      reached = true
      return { users: [] }
    })
    ;(app as any).get('/direct', (_req: any, res: any) => res.json({ ok: true }))

    const guarded = await app.inject({ method: 'GET', url: '/admin/users' })
    expect(guarded.status).toBeGreaterThanOrEqual(500)
    // With the credentials the guard asks for, it calls a `next` that is not there.
    const allowed = await app.inject({ method: 'GET', url: '/admin/users', headers: { authorization: 'Bearer x' } })
    expect(allowed.status).toBeGreaterThanOrEqual(500)
    expect(reached).toBe(false)

    const direct = await app.inject({ method: 'GET', url: '/direct' })
    expect(direct.status).toBeGreaterThanOrEqual(500)
  })
})
