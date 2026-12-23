/**
 * Regression: a route must not be served before the async plugin or scope that
 * adds its guard has finished registering.
 */
import { describe, it, expect, vi } from 'vitest'
import { IngeniumApp } from '../src/app.ts'
import type { IngeniumPlugin } from '../src/plugin/types.ts'

const tick = (ms = 10): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))
const slowGuard: IngeniumPlugin = async (target) => {
  await tick()
  target.use((ctx) => ctx.text('denied', 401))
}
const failing: IngeniumPlugin = async () => {
  await tick()
  throw new Error('auth plugin failed')
}

describe('security: requests wait for registration to finish', () => {
  it('a plugin registered without await, in a scope or on the app', async () => {
    const scoped = new IngeniumApp()
    scoped.scope('/admin', (s) => {
      void s.register(slowGuard)
      s.get('/x', () => 'secret')
    })
    expect((await scoped.inject({ url: '/admin/x' })).status).toBe(401)

    const root = new IngeniumApp()
    void root.register(slowGuard)
    root.get('/x', () => 'secret')
    const server = await root.listen(0)
    expect((await fetch(`http://127.0.0.1:${server.port}/x`)).status).toBe(401)
    await server.close({ gracefulTimeoutMs: 50 })
  })

  it('a synchronous compose() while something is pending', async () => {
    const app = new IngeniumApp()
    app.scope('/admin', async (s) => {
      s.get('/x', () => 'secret')
      await tick()
      s.use((ctx) => ctx.text('denied', 401))
    })
    app.compose()
    expect((await app.inject({ url: '/admin/x' })).status).toBe(401)
  })

  it('a registration started by an onCompose hook or while serving', async () => {
    const app = new IngeniumApp()
    let started = false
    app.hooks.onCompose(() => {
      if (started) return
      started = true
      void app.register(slowGuard)
    })
    app.get('/x', () => 'secret')
    expect((await app.inject({ url: '/x' })).status).toBe(401)

    app.scope('/late', (s) => {
      s.get('/y', () => 'secret')
      void s.register(slowGuard)
    })
    expect((await app.inject({ url: '/late/y' })).status).toBe(401)
  })

  it('compose() works right after a synchronous or an awaited plugin', async () => {
    const app = new IngeniumApp()
    void app.register((target) => { target.get('/sync', () => 'ok') })
    app.compose()
    expect((app as unknown as { dirty: boolean }).dirty).toBe(false)
    await app.register(async (target) => { await tick(); target.get('/async', () => 'ok') })
    app.compose()
    expect((app as unknown as { dirty: boolean }).dirty).toBe(false)
    expect((await app.inject({ url: '/async' })).status).toBe(200)
  })
})

describe('security: a plugin that failed', () => {
  it('unnoticed keeps the app from serving', async () => {
    const unhandled = vi.fn()
    process.on('unhandledRejection', unhandled)
    try {
      for (const plugin of [failing, (() => { throw new Error('auth plugin failed') }) as IngeniumPlugin]) {
        const app = new IngeniumApp()
        app.scope('/admin', (s) => {
          void s.register(plugin)
          s.get('/x', () => 'secret')
        })
        await expect(app.listen(0)).rejects.toThrow('auth plugin failed')
        await expect(app.inject({ url: '/admin/x' })).rejects.toThrow('auth plugin failed')
      }
      await tick()
      expect(unhandled).not.toHaveBeenCalled()
    } finally {
      process.off('unhandledRejection', unhandled)
    }
  })

  it('and was handled by the caller does not', async () => {
    const warn = vi.spyOn(process, 'emitWarning').mockImplementation(() => {})
    try {
      const app = new IngeniumApp()
      app.get('/x', () => 'ok')
      await expect(app.register(failing)).rejects.toThrow('auth plugin failed')
      try { await app.register(failing) } catch { /* optional plugin */ }
      app.register(failing).catch(() => {})
      app.scope('/s', async (s) => { try { await s.register(failing) } catch { /* optional */ } })
      expect((await app.inject({ url: '/x' })).status).toBe(200)
      await tick()
      expect(warn).not.toHaveBeenCalled()
    } finally {
      warn.mockRestore()
    }
  })

  it('and was awaited in an async registrar without catch keeps the app from serving', async () => {
    const app = new IngeniumApp()
    app.scope('/s', async (s) => { await s.register(failing) })
    app.scope('/t', (s) => s.register(failing))
    await expect(app.inject({ url: '/s' })).rejects.toThrow('auth plugin failed')
  })
})
