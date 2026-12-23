import { describe, it, expect } from 'vitest'
import { safeJsonStringify } from '../src/index.ts'

describe('safeJsonStringify: repeats versus cycles', () => {
  const shared = { id: 1 }

  it('writes a repeated object every time it appears', () => {
    const value = { a: shared, b: shared, list: [shared, [shared]], deep: { a: { s: shared } }, z: shared }
    expect(safeJsonStringify(value)).toBe(JSON.stringify(value))
  })

  it('still marks direct, indirect and array cycles', () => {
    const a: Record<string, unknown> = { shared }
    a.b = { shared, back: a }
    a.list = [a, shared]
    expect(JSON.parse(safeJsonStringify(a))).toEqual({
      shared,
      b: { shared, back: '[Circular]' },
      list: ['[Circular]', shared],
    })
  })

  it('works with toJSON and with a replacer that returns new objects', () => {
    const d = new Date(0)
    expect(safeJsonStringify([d, d])).toBe(JSON.stringify([d, d]))
    const wrap = (_k: string, v: unknown) => (v === shared ? { wrapped: { ...shared } } : v)
    expect(safeJsonStringify([shared, shared], { replacer: wrap })).toBe(
      '[{"wrapped":{"id":1}},{"wrapped":{"id":1}}]',
    )
  })
})
