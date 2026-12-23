/** The exported `Router` works with and without `new`, as the docs show it. */
import { describe, it, expect, expectTypeOf } from 'vitest'
import { ingenium, Router } from '../src/index.ts'
import { Router as RouterClass } from '../src/router/router.ts'

describe('exported Router', () => {
  it('is callable, constructible and extendable, with one identity', async () => {
    class Custom extends Router {
      ping(): this { return this.get('/ping', () => 'pong') }
    }
    const made = { '/a': Router(), '/b': new Router(), '/c': new Custom().ping(), '/d': ingenium.Router() }
    const app = ingenium()
    for (const [prefix, router] of Object.entries<Router>(made)) {
      expect(router).toBeInstanceOf(Router)
      expect(router).toBeInstanceOf(RouterClass)
      app.use(prefix, router.get('/x', () => prefix))
    }
    expect(made['/c']).toBeInstanceOf(Custom)
    for (const prefix of Object.keys(made)) {
      expect((await app.inject({ url: `${prefix}/x` })).body).toBe(prefix)
    }
    expect((await app.inject({ url: '/c/ping' })).body).toBe('pong')
  })

  it('keeps its types', () => {
    const typed: Router = Router()
    expectTypeOf(Router()).toEqualTypeOf<RouterClass>()
    expectTypeOf(new Router()).toEqualTypeOf<RouterClass>()
    typed.get('/users/:id', (ctx) => {
      expectTypeOf(ctx.params).toEqualTypeOf<{ id: string }>()
    })
  })
})
