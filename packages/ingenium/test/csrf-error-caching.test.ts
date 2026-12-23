import { describe, expect, it } from 'vitest'
import { ingenium } from '../src/index.ts'

/** A shared cache that stores the page would hand one visitor's token to all. */
describe('csrf: error responses that carry a new token cookie', () => {
  function app(): ReturnType<typeof ingenium> {
    const a = ingenium()
    a.use(ingenium.csrf({ secret: 'x'.repeat(32) }))
    a.post('/save', () => 'ok')
    a.get('/ok', () => 'ok')
    return a
  }

  for (const [method, url, status] of [
    ['POST', '/save', 403],
    ['GET', '/missing', 404],
    ['GET', '/ok', 200],
  ] as const) {
    it(`${method} ${url} (${status}) is marked private`, async () => {
      const res = await app().inject({ method, url })
      expect(res.status).toBe(status)
      expect(res.headers['set-cookie']).toBeDefined()
      expect(res.headers['cache-control']).toMatch(/\bprivate\b/)
    })
  }
})
