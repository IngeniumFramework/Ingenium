import { describe, expect, it } from 'vitest'
import { Readable } from 'node:stream'
import { parseMultipart } from '../src/body/multipart.ts'
import { IngeniumBody } from '../src/context/body.ts'
import { IngeniumBadRequestError, IngeniumPayloadTooLargeError } from '../src/errors.ts'
import type { MultipartFile } from '../src/body/multipart-types.ts'

const CT = 'multipart/form-data; boundary=B'

function part(disposition: string, body = 'data'): Buffer {
  return Buffer.from(`--B\r\nContent-Disposition: ${disposition}\r\n\r\n${body}\r\n--B--\r\n`)
}
function filenameOf(disposition: string): string | undefined {
  return (parseMultipart(part(disposition), CT).files.f as MultipartFile | undefined)?.filename
}

describe('Content-Disposition parsing', () => {
  it('keeps semicolons inside quoted values', () => {
    expect(filenameOf('form-data; name="f"; filename="a;b.txt"')).toBe('a;b.txt')
  })

  it('does not read parameters out of a quoted filename', () => {
    const r = parseMultipart(part('form-data; name="f"; filename="x; name=admin"'), CT)
    expect(Object.keys(r.files)).toEqual(['f'])
  })

  it('unescapes quotes and backslashes but leaves Windows paths alone', () => {
    expect(filenameOf('form-data; name="f"; filename="say \\"hi\\".txt"')).toBe('say "hi".txt')
    expect(filenameOf('form-data; name="f"; filename="C:\\temp\\x.txt"')).toBe('C:\\temp\\x.txt')
  })

  it('accepts unquoted values and any spacing', () => {
    expect(filenameOf('form-data;name=f ;  filename=a.txt')).toBe('a.txt')
  })

  it.each([
    'form-data; name="a"; name="b"',
    'form-data; name="unterminated',
    'attachment; name="a"',
    'form-data; filename="a"',
  ])('rejects %s', (disposition) => {
    expect(() => parseMultipart(part(disposition), CT)).toThrow(IngeniumBadRequestError)
  })
})

describe('boundary handling', () => {
  it('ignores the boundary text in the middle of a preamble line', () => {
    const body = Buffer.concat([Buffer.from('see --B\r\nx: y\r\n\r\n\r\n'), part('form-data; name="a"', '1')])
    expect(parseMultipart(body, CT).fields.a).toBe('1')
  })

  it('rejects a boundary longer than RFC 2046 allows', () => {
    expect(() =>
      parseMultipart(part('form-data; name="a"'), `multipart/form-data; boundary=${'b'.repeat(71)}`),
    ).toThrow(IngeniumBadRequestError)
  })

  it('rejects other media types that merely start the same', () => {
    expect(() => parseMultipart(part('form-data; name="a"'), 'multipart/form-dataX; boundary=B')).toThrow(
      IngeniumBadRequestError,
    )
  })

  it('rejects oversized part headers', () => {
    expect(() => parseMultipart(part(`form-data; name="${'a'.repeat(20_000)}"`), CT)).toThrow(
      IngeniumBadRequestError,
    )
  })
})

describe('default total cap', () => {
  function upload(size: number): IngeniumBody {
    const body = new IngeniumBody()
    body._attach(Readable.from([part('form-data; name="f"; filename="x"', 'x'.repeat(size))]), CT, undefined)
    return body
  }

  it('grows to fit one file when only maxFileSize is given', async () => {
    const r = await upload(500_000).multipart({ maxFileSize: 500_000 })
    expect((r.files.f as MultipartFile).size).toBe(500_000)
    await expect(upload(500_001).multipart({ maxFileSize: 500_000 })).rejects.toBeInstanceOf(
      IngeniumPayloadTooLargeError,
    )
  })

  it('stays at 100 KB when neither is given, and maxBytes always wins', async () => {
    await expect(upload(150_000).multipart()).rejects.toBeInstanceOf(IngeniumPayloadTooLargeError)
    await expect(
      upload(150_000).multipart({ maxFileSize: 500_000, maxBytes: 100_000 }),
    ).rejects.toBeInstanceOf(IngeniumPayloadTooLargeError)
  })
})
