import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { ingenium } from '../src/index.ts'

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

/**
 * `static` and the CORS preflight set `_body` and `_written` directly, so the
 * guard around `ctx.json()` and the other writers never saw them. When they
 * finished during an async `onError`, they erased the body of the 503.
 */
describe('built-in middleware that finishes after the request timed out', () => {
  let dir: string
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'ingenium-late-'))
    writeFileSync(join(dir, 'empty.txt'), '')
    writeFileSync(join(dir, 'full.txt'), 'hello')
    vi.spyOn(process, 'emitWarning').mockImplementation(() => {})
  })
  afterAll(() => {
    vi.restoreAllMocks()
    rmSync(dir, { recursive: true, force: true })
  })

  function timedOutApp(): ReturnType<typeof ingenium> {
    const app = ingenium({ requestTimeoutMs: 20 })
    app.onError(async (_err, ctx) => {
      ctx.status(503).json({ error: 'too slow' })
      await sleep(80) // the late middleware finishes in here
    })
    return app
  }

  const files: [name: string, url: string, headers: Record<string, string>][] = [
    ['an empty file', '/empty.txt', {}],
    ['a 304', '/full.txt', { 'if-none-match': '*' }],
    ['a 416', '/full.txt', { range: 'bytes=99-' }],
  ]
  for (const [name, url, headers] of files) {
    it(`static: ${name} does not erase the 503`, async () => {
      const app = timedOutApp()
      app.use(async (_ctx, next) => {
        await sleep(45)
        await next()
      })
      app.use(ingenium.static(dir))
      const res = await app.inject({ url, headers })
      expect(res.status).toBe(503)
      expect(res.headers['content-type']).toContain('application/json')
      expect(res.json()).toEqual({ error: 'too slow' })
    })
  }

  it('cors: a late preflight does not erase the 503', async () => {
    const app = timedOutApp()
    app.use(async (_ctx, next) => {
      await sleep(45)
      await next()
    })
    app.use(ingenium.cors({ origin: 'https://a.example' }))
    const res = await app.inject({
      method: 'OPTIONS',
      url: '/x',
      headers: { origin: 'https://a.example', 'access-control-request-method': 'POST' },
    })
    expect(res.status).toBe(503)
    expect(res.json()).toEqual({ error: 'too slow' })
  })
})
