import { afterEach, describe, expect, it, vi } from 'vitest'
import * as crypto from 'node:crypto'
import { IngeniumContext, IngeniumUnauthorizedError } from 'ingenium'
import { apiKeyMiddleware } from '../src/index.ts'

vi.mock('node:crypto', async (orig) => {
  const real = await orig<typeof import('node:crypto')>()
  return { ...real, timingSafeEqual: vi.fn(real.timingSafeEqual) }
})

function ctxWith(headers: Record<string, string>, rawQuery = ''): IngeniumContext {
  const c = new IngeniumContext()
  c.headers = headers
  c.rawQuery = rawQuery
  return c
}
const next = async (): Promise<void> => {}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('API key comparison', () => {
  it('does the same comparisons for a candidate of any length', async () => {
    const spy = vi.mocked(crypto.timingSafeEqual)
    const mw = apiKeyMiddleware({ keys: ['aaaa', 'bbbbbbbb', 'cccccccccccc'], logger: () => {} })
    const counts: number[] = []
    for (const cand of ['x', 'xxxx', 'xxxxxxxx', 'aaaa', 'y'.repeat(500)]) {
      spy.mockClear()
      await Promise.resolve(mw(ctxWith({ 'x-api-key': cand }), next)).catch(() => {})
      counts.push(spy.mock.calls.length)
    }
    expect(counts).toEqual([3, 3, 3, 3, 3])
  })

  it('accepts exact keys only', async () => {
    const mw = apiKeyMiddleware({ keys: ['aaaa', 'bbbbbbbb'], logger: () => {} })
    await expect(mw(ctxWith({ 'x-api-key': 'bbbbbbbb' }), next)).resolves.toBeUndefined()
    for (const bad of ['aaa', 'aaaaa', 'AAAA', 'aaaabbbbbbbb']) {
      await expect(mw(ctxWith({ 'x-api-key': bad }), next)).rejects.toThrow('Invalid API key')
    }
  })
})

describe('API key configuration', () => {
  it('rejects blank keys left behind by splitting an env var', () => {
    // 'k1, '.split(',') yields ' ', which `?api_key=%20` would then satisfy.
    expect(() => apiKeyMiddleware({ keys: 'k1, '.split(','), query: 'api_key' })).toThrow(/non-empty/)
  })

  it('a throwing process.emitWarning does not turn the 401 into a 500', async () => {
    vi.spyOn(process, 'emitWarning').mockImplementation(() => {
      throw new Error('worker')
    })
    const mw = apiKeyMiddleware({ keys: ['k1'] })
    await expect(mw(ctxWith({ 'x-api-key': 'nope' }), next)).rejects.toBeInstanceOf(IngeniumUnauthorizedError)
  })
})
