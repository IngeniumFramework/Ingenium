/**
 * Middleware that reads the request body, or validates and rewrites what was read.
 */
import { createRequire } from 'node:module'
import { gzipSync } from 'node:zlib'
import bodyParser from 'body-parser'
import cookieParser from 'cookie-parser'
import express from 'express'
import { body, cookie, header, param, query, validationResult } from 'express-validator'
import multer from 'multer'
import { describe, expect, it } from 'vitest'
import type { ExpressMiddleware } from '../../src/index.ts'
import { bootPair, type Route } from './pair.ts'

const require = createRequire(import.meta.url)
const fileUpload = require('express-fileupload') as (opts?: object) => ExpressMiddleware
const methodOverride = require('method-override') as (getter?: string) => ExpressMiddleware

const json = { 'content-type': 'application/json' }
const form = { 'content-type': 'application/x-www-form-urlencoded' }
const echo: Route = { method: 'post', path: '/', handler: ({ bag }) => ({ json: { body: bag.body ?? null } }) }

function multipart(parts: Array<{ name: string; value: string | Buffer; filename?: string; type?: string }>): {
  headers: Record<string, string>
  body: Buffer
} {
  const boundary = 'x-ingenium-boundary'
  const chunks: Buffer[] = []
  for (const part of parts) {
    const file = part.filename ? `; filename="${part.filename}"\r\nContent-Type: ${part.type ?? 'text/plain'}` : ''
    chunks.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${part.name}"${file}\r\n\r\n`))
    chunks.push(Buffer.from(part.value), Buffer.from('\r\n'))
  }
  chunks.push(Buffer.from(`--${boundary}--\r\n`))
  return { headers: { 'content-type': `multipart/form-data; boundary=${boundary}` }, body: Buffer.concat(chunks) }
}

// The parsers Express 4 ships (body-parser 1.x) and the standalone body-parser 2.x.
describe.each([
  ['express.json, express.urlencoded, express.text, express.raw (built in)', express],
  ['body-parser', bodyParser],
] as const)('%s', (_name, lib) => {
  const stack = () => ({
    use: [
      lib.json({ limit: 200 }),
      lib.urlencoded({ extended: true }),
      lib.text(),
      lib.raw({ type: 'application/octet-stream' }),
    ] as ExpressMiddleware[],
    routes: [
      {
        ...echo,
        handler: ({ bag }) => ({
          json: { body: Buffer.isBuffer(bag.body) ? `buffer:${bag.body.toString('hex')}` : (bag.body ?? null) },
        }),
      } satisfies Route,
    ],
  })

  it('parses JSON, forms, text and raw bodies like Express', async () => {
    const pair = await bootPair(stack)
    const parsed = await pair.same('/', { method: 'POST', headers: json, body: '{"a":1,"b":["x"]}' })
    expect(JSON.parse(parsed.body.toString())).toEqual({ body: { a: 1, b: ['x'] } })

    const nested = await pair.same('/', { method: 'POST', headers: form, body: 'user[name]=ada&tags[]=a&tags[]=b' })
    expect(JSON.parse(nested.body.toString())).toEqual({ body: { user: { name: 'ada' }, tags: ['a', 'b'] } })

    const text = await pair.same('/', { method: 'POST', headers: { 'content-type': 'text/plain' }, body: 'héllo' })
    expect(JSON.parse(text.body.toString())).toEqual({ body: 'héllo' })

    const raw = await pair.same('/', {
      method: 'POST',
      headers: { 'content-type': 'application/octet-stream' },
      body: Buffer.from([0, 1, 254, 255]),
    })
    expect(JSON.parse(raw.body.toString())).toEqual({ body: 'buffer:0001feff' })
  })

  it('inflates a gzipped body and honours charset', async () => {
    const pair = await bootPair(stack)
    const zipped = await pair.same('/', {
      method: 'POST',
      headers: { ...json, 'content-encoding': 'gzip' },
      body: gzipSync('{"zipped":true}'),
    })
    expect(JSON.parse(zipped.body.toString())).toEqual({ body: { zipped: true } })
    await pair.same('/', {
      method: 'POST',
      headers: { 'content-type': 'application/json; charset=utf-16le' },
      body: Buffer.from('{"wide":"ü"}', 'utf16le'),
    })
  })

  it('answers the same status for a bad, too large, unsupported or empty body', async () => {
    const pair = await bootPair(stack)
    const post = (headers: Record<string, string>, body: string): Promise<{ status: number }> =>
      pair.same('/', { method: 'POST', headers, body, compareBody: false })
    expect((await post(json, '{"a":')).status).toBe(400)
    expect((await post(json, JSON.stringify({ a: 'x'.repeat(500) }))).status).toBe(413)
    expect((await post({ 'content-type': 'application/json; charset=nope' }, '{}')).status).toBe(415)
    expect((await post({ ...json, 'content-encoding': 'nope' }, '{}')).status).toBe(415)
    // No body, and a type no parser claims: the route runs on both.
    await pair.same('/', { method: 'POST' })
    await pair.same('/', { method: 'POST', headers: { 'content-type': 'application/xml' }, body: '<a/>' })
  })
})

describe('multer', () => {
  const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 64 } })
  const describeFile = (f: { fieldname: string; originalname: string; mimetype: string; size: number; buffer: Buffer }) => ({
    field: f.fieldname,
    name: f.originalname,
    type: f.mimetype,
    size: f.size,
    text: f.buffer.toString(),
  })
  const stack = () => ({
    routes: [
      {
        method: 'post',
        path: '/single',
        use: [upload.single('doc') as unknown as ExpressMiddleware],
        handler: ({ bag }) => ({ json: { file: bag.file ? describeFile(bag.file) : null, fields: bag.body } }),
      },
      {
        method: 'post',
        path: '/many',
        use: [upload.array('docs', 2) as unknown as ExpressMiddleware],
        handler: ({ bag }) => ({ json: { files: bag.files.map(describeFile), fields: bag.body } }),
      },
      {
        method: 'post',
        path: '/none',
        use: [upload.none() as unknown as ExpressMiddleware],
        handler: ({ bag }) => ({ json: { fields: bag.body } }),
      },
    ] satisfies Route[],
  })

  it('req.file, req.files and the text fields match Express', async () => {
    const pair = await bootPair(stack)
    const one = await pair.same('/single', {
      method: 'POST',
      ...multipart([
        { name: 'title', value: 'report' },
        { name: 'doc', value: 'file body', filename: 'a.txt' },
      ]),
    })
    expect(JSON.parse(one.body.toString())).toEqual({
      file: { field: 'doc', name: 'a.txt', type: 'text/plain', size: 9, text: 'file body' },
      fields: { title: 'report' },
    })
    const many = await pair.same('/many', {
      method: 'POST',
      ...multipart([
        { name: 'docs', value: 'one', filename: '1.txt' },
        { name: 'docs', value: 'two', filename: '2.bin', type: 'application/octet-stream' },
      ]),
    })
    expect(JSON.parse(many.body.toString()).files).toHaveLength(2)
    await pair.same('/none', { method: 'POST', ...multipart([{ name: 'a', value: '1' }]) })
  })

  it('its limits and unexpected fields are refused with the same status', async () => {
    const pair = await bootPair(stack)
    const tooBig = multipart([{ name: 'doc', value: 'x'.repeat(200), filename: 'big.txt' }])
    const tooMany = multipart(['1', '2', '3'].map((n) => ({ name: 'docs', value: n, filename: `${n}.txt` })))
    const stray = multipart([{ name: 'other', value: 'x', filename: 'x.txt' }])
    const big = await pair.send('/single', { method: 'POST', ...tooBig })
    const many = await pair.send('/many', { method: 'POST', ...tooMany })
    const unexpected = await pair.send('/single', { method: 'POST', ...stray })
    // multer's errors carry no HTTP status, so both frameworks answer 500
    // unless the app translates `MulterError` itself.
    for (const both of [big, many, unexpected]) {
      expect([both.express.status, both.ingenium.status]).toEqual([500, 500])
    }
  })
})

describe('express-fileupload', () => {
  it('req.files and req.body match Express, and the size limit answers 413 on both', async () => {
    const pair = await bootPair(() => ({
      use: [fileUpload({ limits: { fileSize: 64 }, abortOnLimit: true })],
      routes: [
        {
          method: 'post',
          path: '/',
          handler: ({ bag }) => {
            const doc = bag.files?.doc
            return {
              json: {
                fields: bag.body ?? null,
                doc: doc ? { name: doc.name, size: doc.size, type: doc.mimetype, md5: doc.md5, text: doc.data.toString() } : null,
              },
            }
          },
        },
      ],
    }))
    const r = await pair.same('/', {
      method: 'POST',
      ...multipart([
        { name: 'title', value: 'report' },
        { name: 'doc', value: 'file body', filename: 'a.txt' },
      ]),
    })
    expect(JSON.parse(r.body.toString())).toMatchObject({
      fields: { title: 'report' },
      doc: { name: 'a.txt', size: 9, text: 'file body' },
    })
    // Not multipart: left alone on both.
    await pair.same('/', { method: 'POST', headers: json, body: '{}' })
    const big = await pair.same('/', {
      method: 'POST',
      ...multipart([{ name: 'doc', value: 'x'.repeat(200), filename: 'big.txt' }]),
      ignore: ['content-type'],
    })
    expect(big.status).toBe(413)
  })
})

describe('express-validator', () => {
  it('validates and sanitizes req.body after a body parser, like Express', async () => {
    const pair = await bootPair(() => ({
      use: [bodyParser.json() as ExpressMiddleware],
      routes: [
        {
          method: 'post',
          path: '/signup',
          use: [
            body('email').isEmail().normalizeEmail(),
            body('age').isInt({ min: 18 }).toInt(),
            body('name').trim().notEmpty().escape(),
          ] as unknown as ExpressMiddleware[],
          handler: ({ bag }) => {
            const result = validationResult(bag as never)
            if (!result.isEmpty()) return { status: 422, json: { errors: result.array() } }
            return { json: { body: bag.body } }
          },
        },
      ],
    }))
    const ok = await pair.same('/signup', {
      method: 'POST',
      headers: json,
      body: JSON.stringify({ email: 'Ada@Example.COM', age: '36', name: '  <b>Ada</b> ' }),
    })
    expect(JSON.parse(ok.body.toString())).toEqual({
      body: { email: 'ada@example.com', age: 36, name: '&lt;b&gt;Ada&lt;&#x2F;b&gt;' },
    })
    const bad = await pair.same('/signup', { method: 'POST', headers: json, body: '{"email":"nope","age":3}' })
    expect(bad.status).toBe(422)
    expect(JSON.parse(bad.body.toString()).errors).toHaveLength(3)
  })

  it('validates route params, headers and cookies in front of a route', async () => {
    const pair = await bootPair(() => ({
      use: [cookieParser()],
      routes: [
        {
          method: 'get',
          path: '/users/:id/posts/:slug',
          use: [
            param('id').isInt(),
            param('slug').isSlug(),
            header('x-api-version').isIn(['1', '2']),
            cookie('theme').optional().isIn(['dark', 'light']),
          ] as unknown as ExpressMiddleware[],
          handler: ({ bag }) => ({ json: { errors: validationResult(bag as never).array() } }),
        },
      ],
    }))
    const ok = await pair.same('/users/42/posts/hello-world', { headers: { 'x-api-version': '2', cookie: 'theme=dark' } })
    expect(JSON.parse(ok.body.toString())).toEqual({ errors: [] })
    const bad = await pair.same('/users/abc/posts/Hello%20World', { headers: { cookie: 'theme=pink' } })
    expect(JSON.parse(bad.body.toString()).errors.map((e: { path: string }) => e.path)).toEqual(['id', 'slug', 'x-api-version', 'theme'])
  })

  it('caveat: a sanitized query or route param does not reach ctx.query and ctx.params', async () => {
    const pair = await bootPair(() => ({
      routes: [
        {
          method: 'get',
          path: '/search/:page',
          use: [param('page').isInt().toInt(), query('q').trim()] as unknown as ExpressMiddleware[],
          handler: ({ bag, query: seen, params }) => ({
            json: { valid: validationResult(bag as never).isEmpty(), page: params['page'], q: seen['q'] },
          }),
        },
      ],
    }))
    const both = await pair.send('/search/2?q=%20tea%20')
    expect(JSON.parse(both.express.body.toString())).toEqual({ valid: true, page: 2, q: 'tea' })
    expect(JSON.parse(both.ingenium.body.toString())).toEqual({ valid: true, page: '2', q: ' tea ' })
    // Validation itself is unaffected.
    const invalid = await pair.send('/search/x')
    expect(JSON.parse(invalid.express.body.toString()).valid).toBe(false)
    expect(JSON.parse(invalid.ingenium.body.toString()).valid).toBe(false)
  })
})

describe('method-override', () => {
  it('not supported: the override is not applied, and the original method is routed', async () => {
    const pair = await bootPair(() => ({
      use: [methodOverride('X-HTTP-Method-Override'), methodOverride('_method')],
      routes: [
        { method: 'post', path: '/item', handler: ({ method }) => ({ json: { ran: 'post', method } }) },
        { method: 'delete', path: '/item', handler: ({ method }) => ({ json: { ran: 'delete', method } }) },
      ],
    }))
    for (const [path, headers] of [
      ['/item', { 'x-http-method-override': 'DELETE' }],
      ['/item?_method=DELETE', {}],
    ] as const) {
      const both = await pair.send(path, { method: 'POST', headers })
      expect(JSON.parse(both.express.body.toString())).toEqual({ ran: 'delete', method: 'DELETE' })
      expect(JSON.parse(both.ingenium.body.toString())).toEqual({ ran: 'post', method: 'POST' })
    }
    // Without an override both agree.
    await pair.same('/item', { method: 'POST' })
  })
})
