/**
 * Parts that two parsers read differently. A filter in front of the app (a WAF,
 * an upload scanner, busboy in a gateway) that takes the first of two headers
 * sees a text field where a last-wins parser sees a file, so the file is never
 * inspected. The only reading both sides share is "malformed".
 */
import { describe, expect, it } from 'vitest'
import { parseMultipart } from '../src/body/multipart.ts'
import { IngeniumBadRequestError } from '../src/errors.ts'
import type { MultipartFile } from '../src/body/multipart-types.ts'

const CT = 'multipart/form-data; boundary=B'

function withHeaders(...headers: string[]): Buffer {
  return Buffer.from(`--B\r\n${headers.join('\r\n')}\r\n\r\n<?php evil ?>\r\n--B--\r\n`)
}
const FILE = 'Content-Disposition: form-data; name="avatar"; filename="shell.php"'
const FIELD = 'Content-Disposition: form-data; name="comment"'

describe('security: one part, one Content-Disposition and one Content-Type', () => {
  it.each<[string, string[]]>([
    ['a file followed by a field', [FILE, FIELD]],
    ['a field followed by a file', [FIELD, FILE]],
    ['the same header twice', [FIELD, FIELD]],
    ['names in different case', [FIELD, FILE.replace('Content-Disposition', 'CONTENT-disposition')]],
    ['another header in between', [FIELD, 'X-Other: 1', FILE]],
  ])('rejects two Content-Disposition headers: %s', (_name, headers) => {
    expect(() => parseMultipart(withHeaders(...headers), CT)).toThrow(IngeniumBadRequestError)
  })

  it.each<[string, string[]]>([
    ['two types', [FILE, 'Content-Type: image/png', 'Content-Type: application/x-php']],
    ['names in different case', [FILE, 'content-type: image/png', 'Content-TYPE: text/html']],
    ['an empty one first', ['Content-Type:', FILE, 'Content-Type: text/html']],
  ])('rejects two Content-Type headers: %s', (_name, headers) => {
    // `allowedMimePrefixes` is checked against this header, so which one counts
    // decides whether the upload passes.
    expect(() => parseMultipart(withHeaders(...headers), CT)).toThrow(IngeniumBadRequestError)
  })

  it('still accepts one of each, in either order, next to other headers', () => {
    for (const headers of [
      [FILE, 'Content-Type: image/png', 'Content-Transfer-Encoding: binary'],
      ['Content-Type: image/png', 'X-Other: 1', 'X-Other: 2', FILE],
    ]) {
      const file = parseMultipart(withHeaders(...headers), CT).files.avatar as MultipartFile
      expect(file.filename).toBe('shell.php')
      expect(file.mimeType).toBe('image/png')
    }
  })

  it('applies per part, not per body', () => {
    const body = Buffer.from(`--B\r\n${FIELD}\r\n\r\n1\r\n--B\r\n${FIELD}\r\n\r\n2\r\n--B--\r\n`)
    expect(parseMultipart(body, CT).fields.comment).toEqual(['1', '2'])
  })
})

describe('security: nothing may follow a quoted parameter value', () => {
  function part(disposition: string): Buffer {
    return Buffer.from(`--B\r\nContent-Disposition: ${disposition}\r\n\r\nadmin\r\n--B--\r\n`)
  }

  it.each([
    'form-data; name="role"junk; filename="a.txt"',
    'form-data; name="role"junk',
    'form-data; name="role" junk',
    'form-data; name="role""; filename="a.txt"',
    'form-data; name="role"=x; filename="a.txt"',
    'form-data; filename="a.txt".php; name="f"',
  ])('rejects %s', (disposition) => {
    expect(() => parseMultipart(part(disposition), CT)).toThrow(IngeniumBadRequestError)
  })

  it.each([
    'form-data; name="role"',
    'form-data; name="role" ',
    'form-data; name="role";',
    'form-data; name="role" \t; filename="a.txt"',
    'form-data; name="role"\t;filename="a.txt"',
    'form-data; filename="a.txt" ; name="role"',
  ])('accepts %s', (disposition) => {
    const result = parseMultipart(part(disposition), CT)
    expect(Object.keys({ ...result.fields, ...result.files })).toEqual(['role'])
  })

  it('applies to the boundary of the request as well', () => {
    const body = part('form-data; name="role"')
    expect(parseMultipart(body, 'multipart/form-data; boundary="B" ; charset=utf-8').fields.role).toBe('admin')
    expect(() => parseMultipart(body, 'multipart/form-data; boundary="B"x')).toThrow(IngeniumBadRequestError)
    expect(() => parseMultipart(body, 'multipart/form-data; boundary="B"; charset="utf-8"x')).toThrow(
      IngeniumBadRequestError,
    )
  })
})
