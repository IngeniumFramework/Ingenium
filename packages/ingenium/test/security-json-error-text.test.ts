import { describe, it, expect, vi, afterEach } from 'vitest'
import { ingenium, safeJsonStringify, IngeniumUnserializableError } from '../src/index.ts'
import { respondJsonWithEtag, type JsonEtagCtx } from '../src/negotiation/json-etag.ts'

const SECRET = 'connect ECONNREFUSED postgres://admin:hunter2@db.internal'
const failing = { toJSON() { throw new Error(SECRET) } }
class DbConnection { self = this }
afterEach(() => { vi.restoreAllMocks() })

describe('security: jsonWithEtag with a value that cannot be serialized', () => {
  it.each([
    ['throwing toJSON', failing],
    ['throwing getter', { get row() { throw new Error(SECRET) } }],
    ['circular', { row: new DbConnection() }],
    ['BigInt', { n: 1n }],
  ])('%s: the client sees fixed text only', async (_name, value) => {
    vi.spyOn(process, 'emitWarning').mockImplementation(() => {})
    for (const problem of [false, true]) {
      const app = ingenium()
      if (problem) app.use(ingenium.problemDetails())
      app.get('/', (ctx) => ctx.jsonWithEtag(value))
      const res = await app.inject({ url: '/' })
      expect(res.status).toBe(500)
      expect(res.body).toContain('Response body could not be serialized')
      expect(res.body).not.toMatch(/hunter2|DbConnection|BigInt/)
    }
  })

  it('the detail stays available in `cause` and the warning', () => {
    const warn = vi.spyOn(process, 'emitWarning').mockImplementation(() => {})
    const ctx: JsonEtagCtx = { headers: {}, _statusCode: 200, _headers: {}, _body: { kind: 'none' }, _written: false }
    let caught: unknown
    try { respondJsonWithEtag(ctx, failing) } catch (err) { caught = err }
    expect(caught).toBeInstanceOf(IngeniumUnserializableError)
    expect(((caught as Error).cause as Error).message).toBe(SECRET)
    expect(String(warn.mock.calls[0]![0])).toContain(SECRET)
  })
})

describe('safeJsonStringify', () => {
  it('passes an application error through as it is, without wording it for a client', () => {
    expect(() => safeJsonStringify(failing)).toThrow(SECRET)
    expect(() => safeJsonStringify(failing)).not.toThrow(IngeniumUnserializableError)
  })
})
