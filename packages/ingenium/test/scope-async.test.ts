/** An async `scope()` registrar is awaited, and its failure is not lost. */
import { describe, it, expect } from 'vitest'
import { IngeniumApp } from '../src/app.ts'
import { Router } from '../src/router/router.ts'
import type { PluginTarget } from '../src/plugin/types.ts'

const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 5))

describe('async scope registrars', () => {
  it('the first request waits for them, nested ones included', async () => {
    const app = new IngeniumApp()
    app.get('/api/x', () => 'secret')
    app.scope('/api', async (s) => {
      await tick()
      s.scope('/', async (inner: PluginTarget) => {
        await tick()
        inner.use((ctx) => ctx.text('denied', 401))
      })
    })
    expect((await app.inject({ url: '/api/x' })).status).toBe(401)
  })

  for (const nested of [false, true]) {
    it(`a rejection fails listen() and never serves the app (nested: ${nested})`, async () => {
      const unhandled: unknown[] = []
      const onUnhandled = (err: unknown): void => { unhandled.push(err) }
      process.on('unhandledRejection', onUnhandled)
      try {
        const app = new IngeniumApp()
        app.get('/api/x', () => 'secret')
        const failing = async (): Promise<void> => {
          await tick()
          throw new Error('auth plugin failed')
        }
        if (nested) app.scope('/api', (s) => { s.scope('/v1', failing) })
        else app.scope('/api', failing)
        await tick()
        await tick()
        await expect(app.listen(0)).rejects.toThrow('auth plugin failed')
        await expect(app.inject({ url: '/api/x' })).rejects.toThrow('auth plugin failed')
        expect(unhandled).toEqual([])
      } finally {
        process.off('unhandledRejection', onUnhandled)
      }
    })
  }

  it('a root scope can mount a Router at its root', async () => {
    const app = new IngeniumApp()
    const router = new Router()
    router.get('/x', () => 'ok')
    app.scope('/', (s) => { s.use('/', router) })
    expect((await app.inject({ url: '/x' })).body).toBe('ok')
  })
})
