import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { connect } from 'node:net'
import { execFileSync } from 'node:child_process'
import { ingenium } from '../src/index.ts'
import { hasWindowsPathSyntax, staticMiddleware } from '../src/static/middleware.ts'
import { IngeniumContext } from '../src/context/context.ts'
import type { ListeningServer } from '../src/transport/types.ts'
import type { StaticOptions } from '../src/static/types.ts'

let base: string
let root: string
beforeAll(() => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), 'ingenium-hostile-'))
  root = path.join(base, 'public')
  fs.mkdirSync(path.join(root, 'admin'), { recursive: true })
  fs.writeFileSync(path.join(root, 'a.txt'), '0123456789')
  fs.writeFileSync(path.join(root, 'empty.txt'), '')
  fs.writeFileSync(path.join(root, 'x.constructor'), 'x')
  fs.writeFileSync(path.join(root, 'admin', 'secret.html'), 'top secret')
  fs.writeFileSync(path.join(base, 'outside.txt'), 'outside')
})
afterAll(() => { fs.rmSync(base, { recursive: true, force: true }) })

const get = async (url: string, headers: Record<string, string> = {}, opts?: StaticOptions) => {
  const app = ingenium()
  app.use(staticMiddleware(root, opts))
  return app.inject({ url, headers })
}

describe('security: static path forms', () => {
  it.each([
    ['/x/../admin/secret.html', 403],
    ['/x/%2e%2e/admin/secret.html', 403],
    ['/x/..%2fadmin/secret.html', 403],
    ['/admin%2Fsecret.html', 404],
    ['//admin/secret.html', 404],
    ['/./admin/secret.html', 404],
    ['/%2e/admin/secret.html', 404],
    ['/ADMIN/secret.html', 404], // even where the disk ignores case
    ['/%2Fadmin/secret.html', 404],
    ['/a.txt%00', 400],
    ['/a.txt%00.png', 400],
    ['/%', 400],
    ['/%c0%ae%c0%ae/', 400],
    [`/${'a'.repeat(5000)}`, 404],
  ])('%s -> %i', async (url, status) => {
    const res = await get(url)
    expect(res.status).toBe(status)
    expect(res.body).not.toContain('secret')
  })

  it('a guard that runs first and compares prefixes cannot be avoided', async () => {
    const app = ingenium()
    app.use((ctx, next) => (ctx.path.startsWith('/admin') ? ctx.halt(401) : next()))
    app.use(staticMiddleware(root))
    for (const url of ['/admin/secret.html', '/admin%2fsecret.html', '/a/../admin/secret.html', '//admin/secret.html', '/./admin/secret.html', '/ADMIN/secret.html']) {
      expect((await app.inject({ url })).body).not.toContain('top secret')
    }
  })

  it('recognises path syntax that is special on Windows', () => {
    for (const p of ['/..\\x', '/C:/Windows', '/app.env::$DATA']) expect(hasWindowsPathSyntax(p)).toBe(true)
    expect(hasWindowsPathSyntax('/a/b.txt')).toBe(false)
  })

  it('an extension named like an Object member has the default type', async () => {
    expect((await get('/x.constructor')).headers['content-type']).toBe('application/octet-stream')
  })
})

describe('static ranges', () => {
  it.each<[string, number, string]>([
    ['bytes=2-4', 206, '234'],
    ['bytes=7-', 206, '789'],
    ['bytes=-3', 206, '789'],
    ['bytes=-99', 206, '0123456789'],
    ['bytes=8-999999999999999999999', 206, '89'],
    // Not a range we understand: the whole file, never a 500.
    ['bytes=1.5-3', 200, '0123456789'],
    ['bytes=0x1-3', 200, '0123456789'],
    ['bytes=1e0-3', 200, '0123456789'],
    ['bytes=5-2', 200, '0123456789'],
    ['bytes=-', 200, '0123456789'],
    ['bytes=abc', 200, '0123456789'],
    ['bytes=0-1,3-4', 200, '0123456789'],
    ['bytes=10-', 416, ''],
    ['bytes=-0', 416, ''],
  ])('%s -> %i', async (range, status, body) => {
    const res = await get('/a.txt', { range })
    expect([res.status, res.body]).toEqual([status, body])
  })

  it('an empty file survives every kind of range', async () => {
    expect((await get('/empty.txt')).status).toBe(200)
    expect((await get('/empty.txt', { range: 'bytes=-5' })).status).toBe(200)
    expect((await get('/empty.txt', { range: 'bytes=0-' })).status).toBe(416)
  })

  it('a 416 is not cacheable as if it were the file', async () => {
    const { headers } = await get('/a.txt', { range: 'bytes=99-' }, { maxAge: 60_000 })
    expect(headers['content-range']).toBe('bytes */10')
    for (const h of ['cache-control', 'etag', 'last-modified']) expect(headers[h]).toBeUndefined()
  })

  it('If-Range returns the whole file unless Last-Modified matches exactly', async () => {
    const { etag, 'last-modified': modified } = (await get('/a.txt')).headers as Record<string, string>
    const ask = async (ifRange: string) => (await get('/a.txt', { range: 'bytes=0-1', 'if-range': ifRange })).status
    expect(await ask(modified!)).toBe(206)
    expect(await ask(new Date(0).toUTCString())).toBe(200)
    expect(await ask('"other"')).toBe(200)
    expect(await ask(etag!)).toBe(200) // weak tags never satisfy If-Range
  })
})

describe('static conditional requests', () => {
  it('If-None-Match accepts a list, * and either tag strength', async () => {
    const etag = (await get('/a.txt')).headers.etag as string
    const status = async (value: string) => (await get('/a.txt', { 'if-none-match': value })).status
    for (const v of ['*', etag, etag.slice(2), `"x", ${etag}`, `"a,b" , ${etag}`]) expect(await status(v)).toBe(304)
    for (const v of ['"x"', '"x", "y"', '']) expect(await status(v)).toBe(200)
  })
})

describe('static options', () => {
  it('prefix strips the mount path, on segment boundaries only', async () => {
    const app = ingenium()
    app.use('/assets', staticMiddleware(root, { prefix: '/assets/' }))
    expect((await app.inject({ url: '/assets/a.txt' })).body).toBe('0123456789')
    expect((await get('/assetsfoo/a.txt', {}, { prefix: 'assets' })).status).toBe(404)
    expect((await get('/a.txt', {}, { prefix: '/assets' })).status).toBe(404)
  })
  it('rejects a non-finite maxAge', () => {
    for (const maxAge of [NaN, Infinity]) expect(() => staticMiddleware(root, { maxAge })).toThrow(RangeError)
  })
})

describe('security: files that change while being served', () => {
  const ctxFor = (p: string): IngeniumContext => {
    const ctx = new IngeniumContext()
    ctx.path = p
    return ctx
  }
  const bodyOf = async (ctx: IngeniumContext): Promise<string> => {
    if (ctx._body.kind !== 'stream') throw new Error(`no stream: ${ctx._body.kind}`)
    let out = ''
    for await (const c of ctx._body.data) out += String(c)
    return out
  }

  it('a file that grows sends exactly Content-Length bytes', async () => {
    const log = path.join(root, 'log.txt')
    fs.writeFileSync(log, 'line1\n')
    const app = ingenium()
    app.use(async (_ctx, next) => {
      await next()
      fs.appendFileSync(log, 'HTTP/1.1 200 OK\r\n\r\nforged')
    })
    app.use(staticMiddleware(root))
    const server: ListeningServer = await app.listen(0, '127.0.0.1')
    try {
      const raw = await new Promise<string>((resolve, reject) => {
        let data = ''
        const s = connect(server.port, '127.0.0.1', () => s.write('GET /log.txt HTTP/1.1\r\nhost: x\r\n\r\n'))
        s.on('data', (d) => { data += String(d) })
        s.on('error', reject)
        s.on('close', () => resolve(data))
        setTimeout(() => s.destroy(), 150)
      })
      expect(raw.slice(raw.indexOf('\r\n\r\n') + 4)).toBe('line1\n')
    } finally {
      await server.close()
    }
  })

  it('a symlink swapped in after the check is not followed', async () => {
    const victim = path.join(root, 'swap.txt')
    fs.writeFileSync(victim, 'inside')
    // `realpath` has answered for the last time once nosniff is being decided;
    // swap the file at that point, which is after the check and before the open.
    const ctx = ctxFor('/swap.txt')
    const set = ctx.set.bind(ctx)
    ctx.set = ((name: string, value: string) => {
      if (name === 'accept-ranges') {
        fs.rmSync(victim)
        fs.symlinkSync(path.join(base, 'outside.txt'), victim)
      }
      return set(name, value)
    }) as typeof ctx.set
    const next = vi.fn(async () => {})
    await staticMiddleware(root)(ctx, next)
    expect(ctx._body.kind === 'stream' ? await bodyOf(ctx) : 'nothing').not.toBe('outside')
    expect(next).toHaveBeenCalledTimes(1)
    expect(ctx.getHeader('etag')).toBeUndefined()
  })

  it.runIf(process.platform !== 'win32')('a FIFO does not hang the request', async () => {
    execFileSync('mkfifo', [path.join(root, 'pipe')])
    expect((await get('/pipe')).status).toBe(404)
  })

  it.runIf(process.platform !== 'win32' && process.getuid?.() !== 0)('an unreadable file is a 403', async () => {
    const locked = path.join(root, 'locked.txt')
    fs.writeFileSync(locked, 'x')
    fs.chmodSync(locked, 0)
    const res = await get('/locked.txt', {}, { maxAge: 60_000 })
    expect(res.status).toBe(403)
    expect(res.headers['cache-control']).toBeUndefined()
  })
})
