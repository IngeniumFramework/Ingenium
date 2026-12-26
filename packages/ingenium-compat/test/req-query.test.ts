/**
 * `req.query`: parsed when a middleware reads it, once per request, in one
 * pass, and never beyond the parameter limit.
 */
import { setTimeout as sleep } from 'node:timers/promises'
import { afterEach, describe, expect, it } from 'vitest'
import { IngeniumApp, IngeniumContext } from 'ingenium'
import { expressCompat, type ExpressMiddleware } from '../src/index.ts'
import { boot, send } from './harness.ts'

/** What parsing costs, counted instead of timed. */
interface Work {
  parses: number
  steps: number
  getAll: number
}

const Original = globalThis.URLSearchParams
afterEach(() => {
  globalThis.URLSearchParams = Original
})

/** Count every `URLSearchParams` built, every parameter walked and every `getAll()`. */
function countWork(): Work {
  const work: Work = { parses: 0, steps: 0, getAll: 0 }
  globalThis.URLSearchParams = class extends Original {
    constructor(init?: ConstructorParameters<typeof Original>[0]) {
      super(init)
      work.parses++
    }
    override getAll(name: string): string[] {
      work.getAll++
      return super.getAll(name)
    }
    override [Symbol.iterator](): ReturnType<URLSearchParams['entries']> {
      const walk = super[Symbol.iterator]()
      const next = walk.next.bind(walk)
      walk.next = () => {
        work.steps++
        return next()
      }
      return walk
    }
  }
  return work
}

/** `count` distinct keys, the shape that made the old parser quadratic. */
const manyKeys = (count: number): string => Array.from({ length: count }, (_, i) => `k${i}=${i}`).join('&')

/** Run `chain` as nested wrappers over one context, as one request would. */
async function through(rawQuery: string, chain: ExpressMiddleware[]): Promise<IngeniumContext> {
  const ctx = new IngeniumContext()
  ctx.rawQuery = rawQuery
  ctx.url = `/?${rawQuery}`
  const run = (i: number): Promise<void> =>
    i === chain.length ? Promise.resolve() : Promise.resolve(expressCompat(chain[i]!)(ctx, () => run(i + 1))).then(() => {})
  await run(0)
  return ctx
}

const reads: ExpressMiddleware = (req, _res, next) => {
  void req.query
  next()
}
const ignores: ExpressMiddleware = (_req, _res, next) => next()

describe('req.query', () => {
  it('costs nothing for middleware that does not read it', async () => {
    const work = countWork()
    await through(manyKeys(4000), Array(6).fill(ignores))
    expect(work).toEqual({ parses: 0, steps: 0, getAll: 0 })
  })

  it('is parsed once per request, in one pass, however many wrappers read it', async () => {
    const work = countWork()
    await through(manyKeys(800), Array(6).fill(reads))
    // 800 parameters and the step that says there are no more.
    expect(work).toEqual({ parses: 1, steps: 801, getAll: 0 })
  })

  it('stops at the parameter limit instead of walking a query of any size', async () => {
    const work = countWork()
    await through(manyKeys(4000), Array(6).fill(reads)).catch(() => {})
    expect(work.parses).toBe(1)
    expect(work.steps).toBe(1001)
    expect(work.getAll).toBe(0)
  })

  it('has the values Express middleware expects: strings, lists for repeats, empty strings', async () => {
    let seen: unknown
    await through('a=1&tag=x&tag=y&tag=z&empty=&flag&sp=a%20b+c', [
      (req, _res, next) => {
        seen = { ...req.query }
        next()
      },
    ])
    expect(seen).toEqual({ a: '1', tag: ['x', 'y', 'z'], empty: '', flag: '', sp: 'a b c' })
  })

  it('is a copy per wrapper: what one middleware does to it is not seen by the next', async () => {
    const seen: unknown[] = []
    const ctx = await through('a=1&tag=x&tag=y', [
      (req, _res, next) => {
        req.query.tag.push('injected')
        delete req.query.a
        req.query.added = 'yes'
        next()
      },
      (req, _res, next) => {
        seen.push({ ...req.query })
        req.query = { replaced: 'yes' }
        seen.push(req.query)
        next()
      },
      (req, _res, next) => {
        seen.push({ ...Object.create(req).query })
        next()
      },
    ])
    expect(seen).toEqual([{ a: '1', tag: ['x', 'y'] }, { replaced: 'yes' }, { a: '1', tag: ['x', 'y'] }])
    expect(ctx.query.getAll('tag')).toEqual(['x', 'y'])
  })

  it('a query over the limit is a 400, also when it is first read in a callback', async () => {
    const port = await boot((app) => {
      app.use(
        expressCompat((req, _res, next) => {
          if (req.headers['x-late'] === undefined) return next(void req.query.k0)
          // Nothing catches what a timer callback throws.
          setTimeout(() => next(void req.query.k0), 5)
        }),
      )
      app.get('/', (ctx) => ({ params: [...ctx.query.keys()].length }))
    })
    const at = await send(port, `/?${manyKeys(1000)}`)
    expect([at.status, JSON.parse(at.body.toString())]).toEqual([200, { params: 1000 }])
    for (const headers of [{}, { 'x-late': '1' }]) {
      const over = await send(port, `/?${manyKeys(1001)}`, { headers })
      expect(over.status).toBe(400)
      expect(JSON.parse(over.body.toString())).toMatchObject({ code: 'BAD_REQUEST', error: 'Too many query parameters (limit 1000)' })
    }
    await sleep(20)
    // The server is still there.
    expect((await send(port, '/?a=1')).status).toBe(200)
  })

  it('a guard that was shown an empty query cannot let the handler run', async () => {
    // The guard reads a query over the limit, sees none of it, finds nothing
    // forbidden and calls next() in the same tick. The 400 used to arrive a
    // tick later: over HTTP after the handler had run, through inject() not at
    // all.
    let ran = 0
    let guardSaw = -1
    const app = new IngeniumApp()
    const configure = (target: IngeniumApp): void => {
      target.use(
        expressCompat((req, res, next) => {
          guardSaw = Object.keys(req.query).length
          if (req.query.admin) return void res.status(403).end()
          next()
        }),
      )
      target.get('/', () => ({ ran: ++ran }))
      target.post('/', () => ({ ran: ++ran }))
    }
    configure(app)
    const port = await boot(configure)
    const over = `/?${manyKeys(1001)}&admin=1`

    for (const method of ['GET', 'POST'] as const) {
      const http = await send(port, over, { method })
      expect([method, http.status, guardSaw, ran]).toEqual([method, 400, 0, 0])
      const injected = await app.inject({ method, url: over })
      expect([method, injected.status, ran]).toEqual([method, 400, 0])
    }
    // Under the limit the guard sees the parameter and refuses, as before.
    expect((await send(port, `/?${manyKeys(10)}&admin=1`)).status).toBe(403)
    expect((await app.inject({ method: 'GET', url: '/?a=1' })).status).toBe(200)
    expect(ran).toBe(1)
  })
})
