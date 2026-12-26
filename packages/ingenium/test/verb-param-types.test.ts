/** Path params are inferred by every way to register a route, not only `Router`. */
import { describe, it, expect, expectTypeOf } from 'vitest'
import { ingenium, get as topLevelGet, _resetDefaultApp } from '../src/index.ts'
import type { IngeniumContext } from '../src/context/context.ts'
import type { IngeniumHandler, IngeniumMiddleware } from '../src/middleware/types.ts'
import type { IngeniumPlugin, PluginTarget } from '../src/plugin/types.ts'
import type { ExtractParams } from '../src/router/types.ts'

const pass: IngeniumMiddleware = (_ctx, next) => next()

describe('typed params on app verbs', () => {
  it('infers from the path in every overload', async () => {
    const app = ingenium()
    app.declare('noop', () => pass)
    app.get('/users/:id', (ctx) => {
      expectTypeOf(ctx.params).toEqualTypeOf<{ id: string }>()
      // @ts-expect-error not a param of this path
      void ctx.params.name
      return ctx.params.id
    })
    app.post('/a/:x/b/:y', pass, pass, (ctx) => {
      expectTypeOf(ctx.params.x).toEqualTypeOf<string>()
      expectTypeOf(ctx.params.y).toEqualTypeOf<string>()
    })
    app.put('/o/:id', { summary: 's', noop: true }, (ctx) => {
      expectTypeOf(ctx.params).toEqualTypeOf<{ id: string }>()
    })
    app.patch('/o/:id', { noop: true }, (ctx, next) => {
      expectTypeOf(ctx).toEqualTypeOf<IngeniumContext>()
      return next()
    }, (ctx) => {
      expectTypeOf(ctx.params).toEqualTypeOf<{ id: string }>()
    })
    app.delete('/f/*path', (ctx) => { expectTypeOf(ctx.params).toEqualTypeOf<{ path: string }>() })
    app.head('/h/:id', (ctx) => { expectTypeOf(ctx.params).toEqualTypeOf<{ id: string }>() })
    app.options('/h/:id', (ctx) => { expectTypeOf(ctx.params).toEqualTypeOf<{ id: string }>() })
    app.method('GET', '/m/:id', (ctx) => { expectTypeOf(ctx.params).toEqualTypeOf<{ id: string }>() })
    app.method('POST', '/m/:id', pass, (ctx) => { expectTypeOf(ctx.params).toEqualTypeOf<{ id: string }>() })
    expect((await app.inject({ url: '/users/7' })).body).toBe('7')
    _resetDefaultApp()
    topLevelGet('/t/:id', (ctx) => { expectTypeOf(ctx.params).toEqualTypeOf<{ id: string }>() })
    _resetDefaultApp()
  })

  it('still accepts annotated handlers and runtime-built paths', () => {
    const app = ingenium()
    const plain: IngeniumHandler = (ctx) => ctx.params.id
    const typed: IngeniumHandler<{ id: string }> = (ctx) => ctx.params.id
    app.get('/a', plain)
    app.get('/a/:id', plain)
    app.get('/a/:id/:slug?', plain)
    app.get('/b/:id', typed)
    app.get('/c/:id', pass, typed)
    app.get('/d/:id', (ctx: IngeniumContext) => ctx.params.anything)
    app.get('/e/:id', (ctx: IngeniumContext<{ id: string }>) => ctx.params.id)
    const base: string = '/dynamic'
    app.get(`${base}/:id`, (ctx) => {
      expectTypeOf(ctx.params.id).toEqualTypeOf<string>()
      expectTypeOf(ctx.params.fromBase).toEqualTypeOf<string | undefined>()
    })
    app.get(`${base}/:id`, typed)
    app.get(base, (ctx) => {
      expectTypeOf(ctx.params).toEqualTypeOf<Record<string, string>>()
    })
  })

  it('keeps the documented casts and helper calls compiling', () => {
    const app = ingenium()
    const helper = (_ctx: IngeniumContext): void => {}
    app.get('/me', (ctx) => {
      helper(ctx)
      return (ctx as IngeniumContext & { user: string }).user
    })
    app.get('/u/:id/:tab?', (ctx) => {
      helper(ctx)
      return (ctx as typeof ctx & { user: string }).user
    })
  })

  it('scopes and plugins know their own path and allow params from the prefix', async () => {
    const app = ingenium()
    app.scope('/orgs/:org', (s) => {
      s.get('/users/:id', (ctx) => {
        expectTypeOf(ctx.params.id).toEqualTypeOf<string>()
        return `${ctx.params.org}/${ctx.params.id}`
      })
      s.get('/plain', pass, (ctx) => ctx.params.org)
      s.method('POST', '/m/:id', (ctx) => { expectTypeOf(ctx.params.id).toEqualTypeOf<string>() })
      s.put('/n/:id', (ctx: IngeniumContext) => ctx.params.id)
    })
    app.scope('/typed', (s: PluginTarget) => { s.get('/:id', (ctx) => ctx.params.id) })
    const plugin: IngeniumPlugin = (target) => { target.get('/p/:id', (ctx) => ctx.params.id) }
    await app.register(plugin)
    expect((await app.inject({ url: '/orgs/acme/users/7' })).body).toBe('acme/7')
    expect((await app.inject({ url: '/orgs/acme/plain' })).body).toBe('acme')
  })
})

describe('ExtractParams follows the runtime parser', () => {
  it('ignores what is inside a constraint', () => {
    expectTypeOf<ExtractParams<'/f/:file([^/]+)/raw'>['file']>().toEqualTypeOf<string>()
    expectTypeOf<keyof ExtractParams<'/f/:file([^/]+)'>>().toEqualTypeOf<'file'>()
    expectTypeOf<keyof ExtractParams<'/:a((?:x|(?:y:z)))/:b(c*)'>>().toEqualTypeOf<'a' | 'b'>()
  })
  it('names a bare wildcard, and stays loose where it cannot know', () => {
    expectTypeOf<ExtractParams<'/f/*'>>().toEqualTypeOf<{ wildcard: string }>()
    expectTypeOf<ExtractParams<string>>().toEqualTypeOf<Record<string, string>>()
    expectTypeOf<ExtractParams<'/:a(\\(x)'>>().toEqualTypeOf<Record<string, string>>()
  })
  it('keeps the names when a literal segment follows the last param', () => {
    // The literal tail used to turn every property into `never`, and the verbs
    // then typed the path as one without params: `string | undefined`.
    expectTypeOf<ExtractParams<'/orgs/:org/users'>>().toEqualTypeOf<{ org: string }>()
    expectTypeOf<keyof ExtractParams<'/a/:x/b/:y/c'>>().toEqualTypeOf<'x' | 'y'>()
    const app = ingenium()
    app.get('/orgs/:org/users', (ctx) => {
      expectTypeOf(ctx.params.org).toEqualTypeOf<string>()
      return ctx.params.org
    })
    app.get('/static/only', (ctx) => {
      expectTypeOf(ctx.params).toEqualTypeOf<Record<string, string>>()
    })
  })
})
