import { afterEach, describe, expect, it, vi } from 'vitest'

afterEach(() => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
  vi.resetModules()
})

/** `IS_DEV` used to gate the 204 itself, so production sent the object as JSON. */
describe('returning a fetch Response', () => {
  for (const env of ['production', 'development']) {
    it(`is a 204 in ${env}`, async () => {
      vi.stubEnv('NODE_ENV', env)
      vi.resetModules()
      const warn = vi.spyOn(process, 'emitWarning').mockImplementation(() => {})
      const { ingenium } = await import('../src/index.ts')
      const app = ingenium()
      app.get('/', () => new Response('hi', { headers: { 'x-secret': '1' } }))
      const res = await app.inject({ url: '/' })
      expect(res.status).toBe(204)
      expect(res.body.toString()).toBe('')
      expect(warn).toHaveBeenCalledTimes(env === 'production' ? 0 : 1)
    })
  }
})
