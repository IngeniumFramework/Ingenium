/** Regression: `ctx.redirect()` and `ctx.stream()` skipped the CR/LF guard. */
import { Readable } from 'node:stream'
import { describe, it, expect } from 'vitest'
import { IngeniumContext } from '../src/context/context.ts'
import { IngeniumHeaderInjectionError } from '../src/errors.ts'

describe('security: redirect and stream header values', () => {
  it('rejects CR, LF and NUL in a redirect target and leaves the response untouched', () => {
    for (const bad of ['/x\r\nset-cookie: a=b', '/x\ny', '/x\ry', '/x\0y']) {
      const ctx = new IngeniumContext()
      expect(() => ctx.redirect(bad)).toThrow(IngeniumHeaderInjectionError)
      expect(ctx._headers.location).toBeUndefined()
      expect(ctx._statusCode).toBe(200)
      expect(ctx._written).toBe(false)
    }
  })

  it('rejects CR/LF in the content type of a stream', () => {
    const ctx = new IngeniumContext()
    expect(() => ctx.stream(Readable.from(['x']), 'text/plain\r\nx: y')).toThrow(
      IngeniumHeaderInjectionError,
    )
  })

  it('percent-encodes what node would refuse to write, and nothing else', () => {
    const cases: [string, string][] = [
      ['/caf\u00e9?q=a b', '/caf%C3%A9?q=a%20b'],
      ['/already%20encoded', '/already%20encoded'],
      ['https://example.com/a?b=c&d=[1]#e', 'https://example.com/a?b=c&d=[1]#e'],
      ['/lone\ud800', '/lone%EF%BF%BD'],
    ]
    for (const [input, expected] of cases) {
      const ctx = new IngeniumContext()
      ctx.redirect(input)
      expect(ctx._headers.location).toBe(expected)
    }
  })
})
