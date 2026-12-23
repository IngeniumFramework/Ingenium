/** Regression: why a body could not be serialized is not the client's business. */
import { describe, it, expect, vi } from 'vitest'
import { IngeniumApp } from '../src/app.ts'
import { IngeniumUnserializableError } from '../src/errors.ts'

const SECRET = 'connect ECONNREFUSED postgres://admin:hunter2@db.internal'
class DbConnection { self = this }

const bodies: Record<string, () => unknown> = {
  toJSON: () => ({ toJSON() { throw new Error(SECRET) } }),
  getter: () => ({ get row() { throw new Error(SECRET) } }),
  cycle: () => ({ row: new DbConnection() }),
  bigint: () => ({ n: 1n }),
}

describe('security: unserializable response bodies', () => {
  for (const [name, body] of Object.entries(bodies)) {
    it(`${name}: fixed message for the client, detail in cause and warning`, async () => {
      const warn = vi.spyOn(process, 'emitWarning').mockImplementation(() => {})
      try {
        let seen: unknown
        const app = new IngeniumApp()
        app.get('/', body as () => object)
        app.hooks.onError((err) => { seen = err })
        const res = await app.inject({ url: '/' })
        expect(res.status).toBe(500)
        expect(res.json()).toEqual({ error: 'Response body could not be serialized', code: 'UNSERIALIZABLE_RESPONSE' })
        expect(seen).toBeInstanceOf(IngeniumUnserializableError)
        const cause = (seen as Error).cause as Error
        expect(cause).toBeInstanceOf(Error)
        expect(String(warn.mock.calls[0]?.[0])).toContain(cause.message)
      } finally {
        warn.mockRestore()
      }
    })
  }
})
