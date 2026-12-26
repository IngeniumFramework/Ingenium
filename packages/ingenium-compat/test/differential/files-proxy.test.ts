/**
 * Middleware that answers the request itself: files, a favicon, a proxy.
 */
import { mkdtempSync, realpathSync, rmSync, writeFileSync, mkdirSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import express from 'express'
import { createProxyMiddleware } from 'http-proxy-middleware'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { expressCompat, type ExpressMiddleware } from '../../src/index.ts'
import { boot, send } from '../harness.ts'
import { bootPair, type Route } from './pair.ts'

const require = createRequire(import.meta.url)
// Resolved from this package, where serve-static 2.x is installed. Express 4
// brings its own 1.x, which `express.static` below covers.
const serveStatic = require('serve-static') as (root: string, opts?: object) => ExpressMiddleware
const favicon = require('serve-favicon') as (icon: string | Buffer, opts?: object) => ExpressMiddleware

const mw = (m: unknown): ExpressMiddleware => m as ExpressMiddleware
const route: Route = { method: 'get', path: '/route', handler: () => ({ text: 'route' }) }
// Validators depend on the file's mtime, which is the same file for both sides.
let root = ''

beforeAll(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), 'ingenium-compat-diff-')))
  writeFileSync(join(root, 'a.txt'), 'hello world')
  writeFileSync(join(root, 'page.html'), '<h1>page</h1>')
  writeFileSync(join(root, 'data.json'), '{"a":1}')
  writeFileSync(join(root, '.secret'), 'hidden')
  writeFileSync(join(root, 'big.bin'), Buffer.alloc(3 * 1024 * 1024, 7))
  mkdirSync(join(root, 'docs'))
  writeFileSync(join(root, 'docs', 'index.html'), '<h1>docs</h1>')
})
afterAll(() => {
  // Retries: on Windows a file that was just served may still be open.
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
})

describe.each([
  ['serve-static', (dir: string, opts?: object) => serveStatic(dir, opts)],
  ['express.static (built in)', (dir: string, opts?: object) => mw(express.static(dir, opts))],
] as const)('%s', (_name, make) => {
  it('files, types, validators, ranges and conditional requests match Express', async () => {
    const pair = await bootPair(() => ({ use: [make(root, { maxAge: '1h' })], routes: [route] }))
    // `etag` is compared here on purpose: it is the middleware's own.
    const same = (path: string, headers: Record<string, string> = {}, method = 'GET') =>
      pair.same(path, { method, headers, ignore: [] })
    const txt = await same('/a.txt')
    expect([txt.status, txt.body.toString(), txt.headers['cache-control']]).toEqual([200, 'hello world', 'public, max-age=3600'])
    expect((await same('/page.html')).headers['content-type']).toMatch(/^text\/html/)
    expect((await same('/data.json')).headers['content-type']).toMatch(/^application\/json/)
    expect((await same('/a.txt', {}, 'HEAD')).body.length).toBe(0)

    const range = await same('/a.txt', { range: 'bytes=6-10' })
    expect([range.status, range.body.toString(), range.headers['content-range']]).toEqual([206, 'world', 'bytes 6-10/11'])

    // Caveat: the 416 goes through the error boundary on both sides. Express's
    // default handler repeats `Content-Range: bytes */11`; Ingenium's drops the
    // headers of the abandoned response, that one included.
    const unsatisfiable = await pair.send('/a.txt', { headers: { range: 'bytes=50-60' } })
    expect([unsatisfiable.express.status, unsatisfiable.ingenium.status]).toEqual([416, 416])
    expect(unsatisfiable.ingenium.headers['content-range']).toBeUndefined()

    const validator = pair.send('/a.txt')
    const etag = (await validator).ingenium.headers.etag!
    const modified = (await validator).ingenium.headers['last-modified']!
    expect((await same('/a.txt', { 'if-none-match': etag })).status).toBe(304)
    expect((await same('/a.txt', { 'if-modified-since': modified })).status).toBe(304)
    expect((await same('/a.txt', { 'if-none-match': '"other"' })).status).toBe(200)

    const big = await same('/big.bin')
    expect([big.complete, big.body.length]).toEqual([true, 3 * 1024 * 1024])
  })

  it('directories, dotfiles, traversal and misses match Express', async () => {
    const pair = await bootPair(() => ({ use: [make(root)], routes: [route] }))
    const index = await pair.same('/docs/')
    expect(index.body.toString()).toBe('<h1>docs</h1>')
    const slash = await pair.same('/docs')
    expect([slash.status, slash.headers.location]).toEqual([301, '/docs/'])
    expect((await pair.same('/.secret', { compareBody: false })).status).toBe(404)
    expect((await pair.same('/%2e%2e/%2e%2e/etc/passwd', { compareBody: false })).status).not.toBe(200)
    expect((await pair.same('/none.txt', { compareBody: false })).status).toBe(404)
    expect((await pair.same('/route')).body.toString()).toBe('route')
    // Only GET and HEAD are served; everything else goes on to the routes.
    expect((await pair.same('/a.txt', { method: 'POST', compareBody: false })).status).not.toBe(200)
  })

  it('caveat: mounted under a prefix, the prefix is not stripped from req.url', async () => {
    const pair = await bootPair(() => ({ use: [['/assets', make(root)]], routes: [route] }))
    const both = await pair.send('/assets/a.txt')
    expect(both.express.status).toBe(200)
    expect(both.ingenium.status).toBe(404)
  })

  it('mounted under a prefix, it works when the app strips the prefix itself', async () => {
    const files = make(root)
    // Express does this for every `app.use(path, mw)`; here the app has to.
    const mounted: ExpressMiddleware = (req, res, next) => {
      const url = req.url
      req.url = url.slice('/assets'.length) || '/'
      files(req, res, (err?: unknown) => {
        req.url = url
        next(err)
      })
    }
    const port = await boot((app) => {
      app.use('/assets', expressCompat(mounted))
      app.get('/route', () => 'route')
    })
    const file = await send(port, '/assets/a.txt')
    expect([file.status, file.body.toString()]).toEqual([200, 'hello world'])
    // The redirect to a directory is built from req.originalUrl, which is whole.
    const dir = await send(port, '/assets/docs')
    expect([dir.status, dir.headers.location]).toEqual([301, '/assets/docs/'])
    expect((await send(port, '/assets/none.txt')).status).toBe(404)
    expect((await send(port, '/route')).body.toString()).toBe('route')
  })
})

describe('serve-favicon', () => {
  it('serves the icon with the same caching headers, and passes everything else on', async () => {
    const icon = Buffer.from('AAABAAEAAQEAAAEAIAAwAAAAFgAAACgAAAABAAAAAgAAAAEAIAAAAAAABAAAAAAAAAAAAAAAAAAAAAAAAAD/////AAAAAA==', 'base64')
    const pair = await bootPair(() => ({ use: [favicon(icon, { maxAge: 60_000 })], routes: [route] }))
    const r = await pair.same('/favicon.ico', { ignore: [] })
    expect([r.status, r.headers['content-type'], r.headers['cache-control']]).toEqual([200, 'image/x-icon', 'public, max-age=60'])
    expect(r.body.equals(icon)).toBe(true)
    expect((await pair.same('/favicon.ico', { headers: { 'if-none-match': r.headers.etag! }, ignore: [] })).status).toBe(304)
    expect((await pair.same('/favicon.ico', { method: 'POST', ignore: [] })).status).toBe(405)
    expect((await pair.same('/favicon.ico', { method: 'OPTIONS', ignore: [] })).headers.allow).toBe('GET, HEAD, OPTIONS')
    expect((await pair.same('/route')).body.toString()).toBe('route')
  })
})

describe('http-proxy-middleware', () => {
  let upstream: Server
  let target = ''
  beforeAll(async () => {
    upstream = createServer((req, res) => {
      const chunks: Buffer[] = []
      req.on('data', (c: Buffer) => chunks.push(c))
      req.on('end', () => {
        if (req.url === '/api/big') {
          res.writeHead(200, { 'content-type': 'application/octet-stream' })
          res.end(Buffer.alloc(2 * 1024 * 1024, 1))
          return
        }
        if (req.url === '/api/hangup') {
          req.socket.destroy()
          return
        }
        if (req.url === '/api/teapot') {
          res.writeHead(418, { 'x-upstream': 'yes', 'set-cookie': ['a=1', 'b=2'] })
          res.end('short and stout')
          return
        }
        res.writeHead(200, { 'content-type': 'application/json', 'x-upstream': 'yes' })
        res.end(
          JSON.stringify({
            method: req.method,
            url: req.url,
            host: req.headers.host,
            forwardedFor: req.headers['x-forwarded-for'] !== undefined,
            custom: req.headers['x-custom'] ?? null,
            body: Buffer.concat(chunks).toString(),
          }),
        )
      })
    })
    await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve))
    target = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`
  })
  afterAll(() => {
    upstream.closeAllConnections()
    upstream.close()
  })

  it('forwards method, path, headers and body, and relays status, headers and body', async () => {
    const pair = await bootPair(() => ({
      use: [
        mw(
          createProxyMiddleware({
            target,
            changeOrigin: true,
            xfwd: true,
            pathFilter: '/api',
            on: { proxyRes: (proxyRes) => void (proxyRes.headers['x-proxied'] = 'yes') },
          }),
        ),
      ],
      routes: [route],
    }))
    const get = await pair.same('/api/items?x=1', { headers: { 'x-custom': 'c1' } })
    expect(JSON.parse(get.body.toString())).toMatchObject({ method: 'GET', url: '/api/items?x=1', custom: 'c1', forwardedFor: true })
    expect([get.headers['x-upstream'], get.headers['x-proxied']]).toEqual(['yes', 'yes'])

    const post = await pair.same('/api/items', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{"name":"tea"}',
    })
    expect(JSON.parse(post.body.toString())).toMatchObject({ method: 'POST', body: '{"name":"tea"}' })

    const teapot = await pair.same('/api/teapot')
    expect([teapot.status, teapot.body.toString(), teapot.headers['set-cookie']]).toEqual([418, 'short and stout', ['a=1', 'b=2']])

    const big = await pair.same('/api/big')
    expect([big.complete, big.body.length]).toEqual([true, 2 * 1024 * 1024])

    // Outside the filter the request goes on to the routes.
    expect((await pair.same('/route')).body.toString()).toBe('route')
  })

  it('an upstream that drops the connection answers 504 on both', async () => {
    const pair = await bootPair(() => ({
      use: [mw(createProxyMiddleware({ target, pathFilter: '/api' }))],
      routes: [route],
    }))
    const r = await pair.same('/api/hangup', { compareBody: false, ignore: ['content-type'] })
    expect(r.status).toBe(504)
  })
})
