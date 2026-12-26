/**
 * Property: a response describes its own request and nothing else.
 *
 * Contexts are pooled, so one object serves many requests in turn. Every
 * request here carries a marker in each place a request can carry data (path
 * params, query, cookie, body, forwarded address) and puts it into each place a
 * response can (status, headers, cookies, body). Requests run concurrently, a
 * share of them is slower than `requestTimeoutMs`, and the handlers that were
 * timed out keep writing to their context afterwards, during the error handler
 * and after the 503 has gone out. No response may then contain another
 * request's marker, or anything a timed-out handler wrote late.
 *
 * Late writes by a handler that finished normally are not part of this: keeping
 * `ctx` past the response is documented as unsupported (ADR 0004).
 */
import http from 'node:http'
import http2 from 'node:http2'
import type net from 'node:net'
import { vi } from 'vitest'
import { IngeniumApp, type IngeniumAppOptions } from '../../src/app.ts'
import type { IngeniumContext } from '../../src/context/context.ts'
import { IngeniumTimeoutError } from '../../src/errors.ts'
import { Http2cAdapter } from '../../src/transport/http2.ts'
import type { ListeningServer } from '../../src/transport/types.ts'
import type { TransportName } from './guard-oracle.ts'
import { count, fuzzSuite, property, type FuzzProperty, type Stats, type Violation } from './harness.ts'
import type { Rng } from './prng.ts'
import { connectTo, reset } from './wire.ts'

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

/** What one request's handler does. */
interface Plan {
  /** How long the handler waits before it answers. */
  delayMs: number
  /**
   * Waits longer than the timeout. Usually the client then gets a 503 and the
   * handler is orphaned, but not always: see `checkIsolation`.
   */
  slow: boolean
  reply: 'return' | 'json' | 'text' | 'send'
  /** What an orphaned handler writes on a timer, after its own reply was dropped. */
  late: 'json' | 'text' | 'send' | 'redirect' | 'headers'
}

interface IsolationCase {
  transport: TransportName
  poolSize: number
  /** `null`: no `requestTimeoutMs`, which keeps apps without other features on the fast path. */
  timeoutMs: number | null
  /** Requests in flight at once; one batch is one round. */
  concurrency: number
  hooks: boolean
  decorator: boolean
  signedCookies: boolean
  trustProxy: boolean
  /** An `onError` that takes a while, which is when an orphan can still reach its own 503. */
  asyncOnError: boolean
  /** The handler adds a property of its own to `ctx`, like auth middleware does. */
  ownProperty: boolean
  plans: Plan[]
}

const marker = (id: number): string => `zq${id}zq`
const idOf = (text: string): number => Number(/^zq(\d+)zq$/.exec(text)?.[1] ?? NaN)
const address = (id: number): string => `10.9.${(id >> 8) & 255}.${id & 255}`

function genIsolationCase(rng: Rng, transport: TransportName): IsolationCase {
  // Not below 25: timers on Windows are 15ms coarse, and a "fast" handler that
  // sleeps 2ms must still finish in time for the run to mean anything.
  const timeoutMs = rng.chance(0.65) ? rng.pick([25, 40]) : null
  const concurrency = rng.pick([2, 4, 8, 16, 24])
  const rounds = timeoutMs === null ? rng.range(8, 24) : rng.range(3, 6)
  const plans: Plan[] = []
  for (let i = 0; i < rounds * concurrency; i++) {
    const slow = timeoutMs !== null && rng.chance(0.3)
    plans.push({
      slow,
      // Just past the timeout lands in the error handler, far past it lands
      // after the 503 was sent.
      delayMs: slow ? rng.pick([1, 2, 4, (timeoutMs as number) + 5]) + (timeoutMs as number) : rng.pick([0, 0, 0, 1, 2]),
      reply: rng.pick(['return', 'json', 'text', 'send']),
      late: rng.pick(['json', 'text', 'send', 'redirect', 'headers']),
    })
  }
  return {
    transport,
    // 0 turns pooling off; small pools force reuse under concurrency.
    poolSize: rng.pick([0, 1, 2, 8, 64]),
    timeoutMs,
    concurrency,
    hooks: rng.chance(0.5),
    decorator: rng.chance(0.4),
    signedCookies: rng.chance(0.5),
    trustProxy: rng.chance(0.5),
    asyncOnError: rng.chance(0.6),
    ownProperty: rng.chance(0.25),
    plans,
  }
}

function showIsolationCase(c: IsolationCase): string {
  const { plans, ...config } = c
  const slow = plans.filter((p) => p.slow).length
  return `${JSON.stringify(config)}\n${plans.length} requests, ${slow} of them slower than the timeout`
}

interface Reply {
  status: number
  headers: Record<string, unknown>
  body: string
}

interface Client {
  post(path: string, headers: Record<string, string>, body: string): Promise<Reply>
  close(): Promise<void>
}

function http1Client(port: number, sockets: number): Client {
  const agent = new http.Agent({ keepAlive: true, maxSockets: sockets })
  return {
    post: (path, headers, body) =>
      new Promise((resolve, reject) => {
        const req = http.request({ agent, port, host: '127.0.0.1', method: 'POST', path, headers }, (res) => {
          const chunks: Buffer[] = []
          res.on('data', (chunk: Buffer) => chunks.push(chunk))
          res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }))
          res.on('error', reject)
        })
        req.on('error', reject)
        req.end(body)
      }),
    close: async () => {
      // With a reset, like the other fuzz clients: see `wire.ts`.
      const sockets = [...Object.values(agent.sockets), ...Object.values(agent.freeSockets)].flat()
      await Promise.all(sockets.map((socket) => (socket === undefined ? undefined : reset(socket as net.Socket))))
      agent.destroy()
    },
  }
}

async function http2Client(port: number): Promise<Client> {
  const socket = await connectTo(port)
  const session = http2.connect(`http://127.0.0.1:${port}`, { createConnection: () => socket })
  session.on('error', () => {})
  return {
    post: (path, headers, body) =>
      new Promise((resolve, reject) => {
        const stream = session.request({ ':method': 'POST', ':path': path, ...headers })
        let head: Record<string, unknown> = {}
        const chunks: Buffer[] = []
        stream.on('response', (h) => (head = { ...h }))
        stream.on('data', (chunk: Buffer) => chunks.push(chunk))
        stream.on('end', () => resolve({ status: Number(head[':status']), headers: head, body: Buffer.concat(chunks).toString('utf8') }))
        stream.on('error', reject)
        stream.end(body)
      }),
    close: async () => {
      await reset(socket)
      if (!session.destroyed) session.destroy()
    },
  }
}

async function checkIsolation(c: IsolationCase, stats: Stats): Promise<Violation | null> {
  const violations: string[] = []
  const options: IngeniumAppOptions = { poolSize: c.poolSize }
  if (c.timeoutMs !== null) options.requestTimeoutMs = c.timeoutMs
  if (c.signedCookies) options.cookieSecrets = 'fuzz-secret-fuzz-secret'
  if (c.trustProxy) options.trustProxy = 1
  if (c.transport === 'http2') options.transport = new Http2cAdapter()
  const app = new IngeniumApp(options)
  let active = 0

  // Which requests the framework timed out. A handler cannot conclude that
  // from having slept longer than the timeout: node runs timers list by list,
  // one list per duration, so when the event loop is a few milliseconds late a
  // 26ms sleep can fire before a 25ms timeout that was set earlier. Such a
  // request finished in time as far as anyone can tell, and its reply is the
  // response. The hook runs before any later timer does.
  const timedOut = new Set<string>()
  if (c.timeoutMs !== null) {
    app.hooks.onError((err, ctx) => {
      if (err instanceof IngeniumTimeoutError) timedOut.add(String(ctx.params['id']))
    })
  }

  if (c.hooks) {
    app.hooks.onRequest((ctx) => {
      // The framework keeps a key of its own in there; these two are ours.
      if (ctx.state['seen'] !== undefined || ctx.state['who'] !== undefined) {
        violations.push(`a request started with another request's state: seen=${String(ctx.state['seen'])} who=${String(ctx.state['who'])}`)
      }
      ctx.state['seen'] = ctx.query.get('m')
    })
  }
  if (c.decorator) app.decorate('lazyMarker', (ctx) => ctx.query.get('m'))
  if (c.asyncOnError) app.onError(() => sleep(6))
  app.use(async (ctx, next) => {
    ctx.set('x-mw', String(ctx.query.get('m')))
    await next()
    ctx.set('x-after', String(ctx.query.get('m')))
  })
  app.use('/u/:who', async (ctx, next) => {
    ctx.state['who'] = ctx.query.get('m')
    await next()
  })

  const lateWrite = (ctx: IngeniumContext, kind: Plan['late'], mark: string): void => {
    const text = 'late-' + mark
    try {
      if (kind === 'json') ctx.json({ late: text }, 418)
      else if (kind === 'text') ctx.text(text, 418)
      else if (kind === 'send') ctx.send(Buffer.from(text), 418)
      else if (kind === 'redirect') ctx.redirect('/' + text)
      else ctx.status(418).set('x-late', text)
    } catch {
      // A late write may throw; it must not reach a response either way.
    }
  }

  app.post('/u/:who/:id', async (ctx) => {
    active++
    try {
      const mark = ctx.params.id
      const plan = c.plans[idOf(mark) - 1]
      if (plan === undefined) {
        violations.push(`a handler received the id ${JSON.stringify(mark)}, which no request sent`)
        return 'unknown'
      }
      const own = ctx as unknown as Record<string, unknown>
      if (c.ownProperty) {
        if ('user' in ctx) violations.push(`${mark} got a context that still had another request's own property`)
        own['user'] = mark
      }
      const body = await ctx.body.text()
      if (plan.delayMs > 0) await sleep(plan.delayMs)
      else await new Promise<void>((resolve) => setImmediate(resolve))

      // After the wait, everything the request brought must still be its own.
      const view: Record<string, unknown> = {
        id: ctx.params.id,
        who: ctx.params.who,
        state: ctx.state['who'],
        query: ctx.query.get('m'),
        probe: ctx.cookies.get('probe'),
        body,
      }
      if (c.hooks) view['seen'] = ctx.state['seen']
      if (c.decorator) view['lazy'] = own['lazyMarker']
      if (c.ownProperty) view['user'] = own['user']
      for (const [field, value] of Object.entries(view)) {
        if (typeof value !== 'string' || !value.includes(mark) || /zq\d+zq/.exec(value)?.[0] !== mark) {
          violations.push(`handler of ${mark} saw ${field} = ${JSON.stringify(value)}`)
        }
      }
      if (c.trustProxy && ctx.ip !== address(idOf(mark))) {
        violations.push(`handler of ${mark} saw ip ${ctx.ip}, expected ${address(idOf(mark))}`)
      }

      // A handler that was timed out has been answered for. Whatever it writes
      // from here on is late, and tagged so that it is recognized anywhere.
      const orphaned = timedOut.has(mark)
      const tag = orphaned ? 'late-' + mark : mark
      if (orphaned) setTimeout(() => lateWrite(ctx, plan.late, mark), 1)
      ctx.set('x-id', tag)
      ctx.cookies.set('sid', tag, c.signedCookies ? { signed: true } : {})
      const payload = { ...view, id: tag }
      if (plan.reply === 'return') return payload
      if (plan.reply === 'json') ctx.json(payload)
      else if (plan.reply === 'text') ctx.text(JSON.stringify(payload))
      else ctx.send(Buffer.from(JSON.stringify(payload)))
      return undefined
    } finally {
      active--
    }
  })

  let server: ListeningServer | null = null
  let client: Client
  if (c.transport === 'inject') {
    client = {
      post: async (url, headers, body) => {
        const res = await app.inject({ method: 'POST', url, headers, body })
        return { status: res.status, headers: res.headers, body: res.body }
      },
      close: async () => {},
    }
  } else {
    server = await app.listen(0, '127.0.0.1')
    client = c.transport === 'http1' ? http1Client(server.port, c.concurrency) : await http2Client(server.port)
  }

  const one = async (id: number): Promise<void> => {
    const mark = marker(id)
    const reply = await client.post(
      `/u/w-${mark}/${mark}?m=${mark}`,
      { cookie: `probe=p-${mark}`, 'x-forwarded-for': address(id), 'content-type': 'text/plain' },
      `body-${mark}`,
    )
    stats.requests++
    const all = JSON.stringify(reply.headers) + '\n' + reply.body
    const where = `response to ${mark} (status ${reply.status}): ${all.slice(0, 400)}`
    for (const found of all.matchAll(/zq(\d+)zq/g)) {
      if (Number(found[1]) !== id) return void violations.push(`another request's marker ${found[0]} in the ${where}`)
    }
    if (all.includes('late-')) return void violations.push(`a late write of a timed-out handler in the ${where}`)
    // Either outcome is possible for any request: a stalled event loop can time
    // out a fast handler, and a late one can let a slow handler finish first.
    if (reply.status === 503 && c.timeoutMs !== null) {
      if (!timedOut.has(mark)) violations.push(`a 503 for a request that was never timed out: ${where}`)
      return void count(stats, 'timed out')
    }
    if (reply.status !== 200) return void violations.push(`unexpected ${where}`)
    if (timedOut.has(mark)) return void violations.push(`a 200 for a request that was timed out: ${where}`)
    let payload: Record<string, unknown>
    try {
      payload = JSON.parse(reply.body) as Record<string, unknown>
    } catch {
      return void violations.push(`unreadable ${where}`)
    }
    const expected: [field: string, value: unknown][] = [
      ['id', mark],
      ['who', `w-${mark}`],
      ['state', mark],
      ['query', mark],
      ['probe', `p-${mark}`],
      ['body', `body-${mark}`],
    ]
    for (const [field, value] of expected) {
      if (payload[field] !== value) violations.push(`${field} is ${JSON.stringify(payload[field])} in the ${where}`)
    }
    for (const header of ['x-id', 'x-mw', 'x-after']) {
      if (reply.headers[header] !== mark) violations.push(`${header} is ${JSON.stringify(reply.headers[header])} in the ${where}`)
    }
    if (!String(reply.headers['set-cookie']).startsWith(`sid=${mark}`)) violations.push(`the sid cookie is missing from the ${where}`)
  }

  count(stats, 'slow handlers', c.plans.filter((p) => p.slow).length)
  count(stats, 'timed out', 0)
  try {
    for (let first = 1; first <= c.plans.length && violations.length === 0; first += c.concurrency) {
      const batch: Promise<void>[] = []
      for (let id = first; id < first + c.concurrency && id <= c.plans.length; id++) batch.push(one(id))
      await Promise.all(batch)
    }
    // Orphans are still running. Let them finish and write, so that what they
    // do is part of this case and not of the next one.
    const deadline = Date.now() + 5_000
    while (active > 0 && Date.now() < deadline) await sleep(2)
    if (active > 0) violations.push(`${active} handlers never finished`)
    await sleep(4)
  } finally {
    await client.close()
    await server?.close({ gracefulTimeoutMs: 100 })
  }
  if (violations.length === 0) return null
  const more = violations.length > 5 ? `\n(and ${violations.length - 5} more)` : ''
  return { kind: 'isolation', message: violations.slice(0, 5).join('\n') + more }
}

function isolationProperty(transport: TransportName, label: string, seed: number): FuzzProperty {
  return property<IsolationCase>({
    name: `responses carry only their own request over ${label}`,
    seed,
    iterations: 5,
    generate: (rng) => genIsolationCase(rng, transport),
    check: checkIsolation,
    show: showIsolationCase,
    // Orphaned handlers and slow error handlers warn by design. Thousands of
    // such lines would bury a real failure.
    setup: () => {
      vi.spyOn(process, 'emitWarning').mockImplementation(() => {})
    },
    teardown: (stats) => {
      vi.restoreAllMocks()
      // Without a single timeout, the half of this property that is about
      // orphaned handlers was not tested at all. A few slow handlers can all
      // beat their timeout by chance (see `checkIsolation`); twenty cannot.
      const slow = stats.counters['slow handlers'] ?? 0
      if (slow >= 20 && (stats.counters['timed out'] ?? 0) === 0) {
        throw new Error(`no request timed out although ${slow} handlers were slower than the timeout`)
      }
    },
  })
}

fuzzSuite('packages/ingenium/test/fuzz/isolation.fuzz.test.ts', 'fuzz: concurrent requests stay isolated', [
  isolationProperty('inject', 'inject', 0x3c4d0000),
  isolationProperty('http1', 'HTTP/1', 0x3c4e0000),
  isolationProperty('http2', 'HTTP/2', 0x3c4f0000),
])
