/**
 * A guard that answers and then calls `next()` all the same: the classic
 * missing `return`. Under Express the client gets the guard's answer, because
 * the handler cannot send a second response. It must get the same here.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ExpressMiddleware } from '../src/index.ts'
import { boot, send } from './harness.ts'

const SECRET = { secret: 'account 42' }
let warnings: string[]

beforeEach(() => {
  warnings = []
  vi.spyOn(process, 'emitWarning').mockImplementation(((message: string, options: { type?: string }) => {
    if (options?.type === 'IngeniumCompatWarning') warnings.push(message)
  }) as typeof process.emitWarning)
})
afterEach(() => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

/** The warning fires once per process and the dev switch is read at import. */
async function load(): Promise<typeof import('../src/index.ts')> {
  vi.resetModules()
  return import('../src/index.ts')
}

const guards: Array<[string, ExpressMiddleware, number]> = [
  ['res.status(401).json()', (req, res, next) => (req.headers.authorization || res.status(401).json({ error: 'login' }), next()), 401],
  ['res.sendStatus(403)', (req, res, next) => (req.headers.authorization || res.sendStatus(403), next()), 403],
  ['res.redirect()', (req, res, next) => (req.headers.authorization || res.redirect('/login'), next()), 302],
  ['res.end()', (req, res, next) => (req.headers.authorization || ((res.statusCode = 401), res.end()), next()), 401],
]

describe('a wrapped middleware that ends the response and still calls next()', () => {
  it.each(guards)('%s: its answer is the one sent, and the handler does not run', async (_name, guard, status) => {
    const { expressCompat } = await load()
    let ran = 0
    const port = await boot((app) => {
      // A native async middleware in front, as most apps have.
      app.use(async (_ctx, next) => {
        await null
        return next()
      })
      app.get('/json', expressCompat(guard), (ctx) => (ran++, ctx.json(SECRET)))
      app.get('/json200', expressCompat(guard), (ctx) => (ran++, ctx.json(SECRET, 200)))
      app.get('/return', expressCompat(guard), () => (ran++, SECRET))
      app.get('/async', expressCompat(guard), async (ctx) => {
        ran++
        await null
        ctx.json(SECRET)
      })
      app.get('/compat', expressCompat(guard), expressCompat((_req, res) => (ran++, res.json(SECRET))) as never)
    })
    for (const path of ['/json', '/json200', '/return', '/async', '/compat']) {
      const denied = await send(port, path)
      expect([path, denied.status]).toEqual([path, status])
      expect(denied.body.toString()).not.toContain('account 42')
    }
    expect(ran).toBe(0)
    // With credentials the guard only calls next(), and the handler answers.
    const allowed = await send(port, '/json', { headers: { authorization: 'x' } })
    expect([allowed.status, JSON.parse(allowed.body.toString()), ran]).toEqual([200, SECRET, 1])
  })

  it('says so once in development, and not in production', async () => {
    const [, guard] = guards[0]!
    const run = async (): Promise<void> => {
      const { expressCompat } = await load()
      const port = await boot((app) => app.get('/', expressCompat(guard), () => SECRET))
      for (let i = 0; i < 3; i++) await send(port, '/')
    }
    await run()
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toMatch(/called next\(\) after it had ended the response/)
    vi.stubEnv('NODE_ENV', 'production')
    await run()
    expect(warnings).toHaveLength(1)
  })
})
