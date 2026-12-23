import { describe, expect, it } from 'vitest'
import { Readable } from 'node:stream'
import { IngeniumBody } from '../src/context/body.ts'
import { parseContentLength } from '../src/body/limit.ts'
import { IngeniumBadRequestError, IngeniumPayloadTooLargeError } from '../src/errors.ts'

function bodyOf(data: string, opts: { length?: number; max?: number; type?: string } = {}): IngeniumBody {
  const body = new IngeniumBody()
  body._attach(Readable.from([Buffer.from(data)]), opts.type, opts.length, opts.max)
  return body
}

describe('IngeniumBody transport ceiling (4th _attach argument)', () => {
  it('caps buffer() below a larger per-call limit', async () => {
    await expect(bodyOf('0123456789', { max: 5 }).buffer(1_000)).rejects.toThrow('exceeded 5 bytes')
    await expect(bodyOf('0123456789', { max: 5, length: 10 }).buffer(1_000)).rejects.toBeInstanceOf(
      IngeniumPayloadTooLargeError,
    )
  })

  it('caps stream() when the length is unknown', async () => {
    const stream = bodyOf('0123456789', { max: 5 }).stream()
    await expect(stream.toArray()).rejects.toBeInstanceOf(IngeniumPayloadTooLargeError)
    const ok = await bodyOf('01234', { max: 5 }).stream().toArray()
    expect(Buffer.concat(ok).toString()).toBe('01234')
  })

  it('refuses stream() at once when the declared length is over the ceiling', () => {
    expect(() => bodyOf('0123456789', { max: 5, length: 10 }).stream()).toThrow(IngeniumPayloadTooLargeError)
  })

  it('does not touch the source until the stream is read', () => {
    let reads = 0
    const source = new Readable({
      read() {
        reads++
        this.push(null)
      },
    })
    const body = new IngeniumBody()
    body._attach(source, undefined, undefined, 100)
    body.stream()
    expect(reads).toBe(0)
  })

  it('is cleared by _reset()', async () => {
    const body = bodyOf('x', { max: 0 })
    body._reset()
    body._attach(Readable.from([Buffer.from('hello')]), undefined, undefined)
    expect(await body.text()).toBe('hello')
  })
})

describe('invalid limits are rejected instead of disabling the check', () => {
  it.each([Number.NaN, -1, '5' as unknown as number])('maxBytes: %s', async (limit) => {
    await expect(bodyOf('hello').buffer(limit)).rejects.toBeInstanceOf(RangeError)
    await expect(bodyOf('a=1').urlencoded(undefined, limit)).rejects.toBeInstanceOf(RangeError)
    await expect(
      bodyOf('--B--', { type: 'multipart/form-data; boundary=B' }).multipart({ maxFiles: limit }),
    ).rejects.toBeInstanceOf(RangeError)
  })
})

describe('body length must match Content-Length', () => {
  it.each([3, 10])('rejects a 5-byte body declared as %i bytes', async (length) => {
    await expect(bodyOf('hello', { length }).buffer()).rejects.toBeInstanceOf(IngeniumBadRequestError)
  })
})

describe('parseContentLength', () => {
  it('accepts digits only', () => {
    expect(parseContentLength('0')).toBe(0)
    expect(parseContentLength('42')).toBe(42)
    for (const bad of ['', ' ', '-1', '+1', '1.5', '1e3', '0x10', '1, 1', '5 ', undefined, ['5']]) {
      expect(parseContentLength(bad)).toBeUndefined()
    }
  })

  it('keeps an absurdly large length large, so it still trips the ceiling', () => {
    expect(parseContentLength('9'.repeat(30))).toBe(Number.MAX_SAFE_INTEGER)
  })
})
