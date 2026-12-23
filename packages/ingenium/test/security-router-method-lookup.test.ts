/**
 * Regression: HTTP/2 passes any token as `:method`. A method named after an
 * `Object.prototype` member used to resolve to that member, which was then run
 * as the route handler, past every middleware.
 */
import { describe, it, expect } from 'vitest'
import { IngeniumApp } from '../src/app.ts'
import type { HttpMethod } from '../src/router/types.ts'

describe('security: method lookup ignores Object.prototype', () => {
  for (const method of ['constructor', 'toString', 'hasOwnProperty', '__proto__', 'valueOf']) {
    it(`${method} is a 405, not a handler`, async () => {
      const app = new IngeniumApp()
      app.get('/', () => 'ok')
      const res = await app.inject({ method: method as HttpMethod, url: '/' })
      expect(res.status).toBe(405)
      expect(res.headers.allow).toBe('GET, HEAD')
    })
  }
})
