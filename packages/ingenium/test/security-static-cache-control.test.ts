import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { ingenium } from '../src/index.ts'

let root: string
beforeAll(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'ingenium-cc-'))
  fs.writeFileSync(path.join(root, 'a.txt'), 'secret')
})
afterAll(() => { fs.rmSync(root, { recursive: true, force: true }) })

const get = (upstream: string | null, headers: Record<string, string> = {}) => {
  const app = ingenium()
  app.use((ctx, next) => { if (upstream !== null) ctx.set('cache-control', upstream); return next() })
  app.use(ingenium.static(root, { maxAge: 3_600_000 }))
  return app.inject({ url: '/a.txt', headers })
}

describe('security: static and an earlier Cache-Control', () => {
  it('keeps the value set by a guard, on every kind of answer', async () => {
    const etag = (await get(null)).headers.etag as string
    const cases: Array<[Record<string, string>, number]> = [
      [{}, 200],
      [{ range: 'bytes=0-1' }, 206],
      [{ 'if-none-match': etag }, 304],
      [{ range: 'bytes=99-' }, 416],
    ]
    for (const [headers, status] of cases) {
      const res = await get('private, no-store', headers)
      expect([res.status, res.headers['cache-control']]).toEqual([status, 'private, no-store'])
    }
  })

  it('applies maxAge when nothing was set', async () => {
    expect((await get(null)).headers['cache-control']).toBe('public, max-age=3600')
  })
})
