/**
 * Differential harness: one middleware stack and one set of routes, mounted on
 * a real Express app and on an Ingenium app through `expressCompat`, both on
 * real sockets. Every request goes to both, and the replies are compared.
 *
 * WHY compare with Express instead of asserting headers by hand: a test that
 * states what `helmet` should send only proves the shim matches what its author
 * believed. Express is the specification here, so it is asked directly.
 */
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import express, { type ErrorRequestHandler } from 'express'
import { IngeniumApp, NodeAdapter, type IngeniumContext, type IngeniumMiddleware } from 'ingenium'
import { afterEach, expect } from 'vitest'
import { expressCompat, type ExpressMiddleware } from '../../src/index.ts'
import { send, type Reply, type SendOptions } from '../harness.ts'

/** What a route can see, whichever framework runs it. */
export interface Seen {
  /**
   * Where middleware leaves its results: `req` under Express, `ctx.state` under
   * Ingenium. `bag.body`, `bag.user`, `bag.session` and so on.
   */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  bag: Record<string, any>
  /** As the framework reports it to a handler, after any middleware ran. */
  method: string
  path: string
  query: Record<string, unknown>
  params: Record<string, unknown>
}

/** What a route answers. Written once, sent by both frameworks. */
export interface Answer {
  status?: number
  headers?: Record<string, string>
  json?: unknown
  text?: string
  redirect?: string
}

export interface Route {
  method: 'get' | 'post' | 'put' | 'patch' | 'delete' | 'options'
  path: string
  /** Express middleware in front of this route only. */
  use?: ExpressMiddleware[]
  handler: (seen: Seen) => Answer | Promise<Answer>
}

export interface Stack {
  /** App-level middleware, in order. `[prefix, mw]` mounts under a path. */
  use?: Array<ExpressMiddleware | [string, ExpressMiddleware]>
  routes?: Route[]
  /** Ingenium app options, such as `trustProxy`. Express gets the equivalent. */
  trustProxy?: boolean
}

export interface Pair {
  express: number
  ingenium: number
  /** Send to both. Nothing is asserted. */
  send(path: string, opts?: SendOptions): Promise<Both>
  /** Send to both and require the same reply. Returns Ingenium's. */
  same(path: string, opts?: SendOptions & CompareOptions): Promise<Reply>
  /** A client per side that keeps cookies, for session flows. */
  agent(): Agent
}

export interface Agent {
  send(path: string, opts?: SendOptions): Promise<Both>
  same(path: string, opts?: SendOptions & CompareOptions): Promise<Reply>
}

export interface Both {
  express: Reply
  ingenium: Reply
}

export interface CompareOptions {
  /** Extra response headers to leave out of the comparison. */
  ignore?: string[]
  /** Turn off for error replies, whose wording is each framework's own. */
  compareBody?: boolean
  /** Rewrite values that differ by design (session ids, timings) before comparing. */
  mask?: (header: string, value: string) => string
}

/**
 * Headers each framework writes for itself. They say nothing about the
 * middleware under test.
 *
 * `etag`: Express adds one to every `res.send`. `content-length` and
 * `transfer-encoding`: the two frame the same bytes differently, and the body
 * comparison already covers the bytes.
 */
const OWN_HEADERS = ['date', 'connection', 'keep-alive', 'x-powered-by', 'etag', 'content-length', 'transfer-encoding']

const servers: Server[] = []
const apps: Array<{ close(opts?: { gracefulTimeoutMs?: number }): Promise<void> }> = []

afterEach(async () => {
  for (const s of servers.splice(0)) {
    s.closeAllConnections()
    await new Promise((resolve) => s.close(resolve))
  }
  for (const a of apps.splice(0)) await a.close({ gracefulTimeoutMs: 50 })
})

/**
 * Boot both servers. `stack` is called once per side, so stores, counters and
 * rate-limit windows are never shared between the two.
 */
export async function bootPair(stack: () => Stack): Promise<Pair> {
  const ports = { express: await bootExpress(stack()), ingenium: await bootIngenium(stack()) }
  const sendBoth = async (path: string, opts: SendOptions = {}): Promise<Both> => {
    // One after the other: a middleware that counts requests must see them in
    // the same order on both sides.
    const viaExpress = await send(ports.express, path, opts)
    const viaIngenium = await send(ports.ingenium, path, opts)
    return { express: viaExpress, ingenium: viaIngenium }
  }
  return {
    ...ports,
    send: sendBoth,
    same: async (path, opts = {}) => expectSame(await sendBoth(path, opts), opts),
    agent: () => agentFor(ports),
  }
}

function agentFor(ports: { express: number; ingenium: number }): Agent {
  const jars = { express: new Map<string, string>(), ingenium: new Map<string, string>() }
  const one = async (side: 'express' | 'ingenium', path: string, opts: SendOptions): Promise<Reply> => {
    const jar = jars[side]
    const cookie = [...jar].map(([k, v]) => `${k}=${v}`).join('; ')
    const headers = { ...opts.headers, ...(cookie && { cookie }) }
    const reply = await send(ports[side], path, { ...opts, headers })
    for (const line of reply.headers['set-cookie'] ?? []) {
      const [pair = '', ...attrs] = line.split(';')
      const eq = pair.indexOf('=')
      const [name, value] = [pair.slice(0, eq), pair.slice(eq + 1)]
      const expired = attrs.some((a) => /^\s*expires=Thu, 01 Jan 1970/i.test(a))
      if (expired || value === '') jar.delete(name)
      else jar.set(name, value)
    }
    return reply
  }
  const sendBoth = async (path: string, opts: SendOptions = {}): Promise<Both> => ({
    express: await one('express', path, opts),
    ingenium: await one('ingenium', path, opts),
  })
  return {
    send: sendBoth,
    same: async (path, opts = {}) => expectSame(await sendBoth(path, opts), opts),
  }
}

/**
 * Wait for log lines that are written when a response ends, which is not
 * always before the client has read it. Returns either way; the assertion that
 * follows says what is missing.
 */
export async function logged(lines: unknown[], count: number, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (lines.length < count && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 5))
}

/**
 * For replies that an Express middleware sends with `res.redirect()`. Express
 * adds a short "Found. Redirecting to ..." body, its type and `Vary: Accept`;
 * the shim sends the status and `Location` only. See the support table.
 */
export const REDIRECT: CompareOptions = { compareBody: false, ignore: ['content-type', 'vary'] }

/** Status, the headers that matter and the body. */
export function expectSame(both: Both, opts: CompareOptions = {}): Reply {
  const view = (r: Reply): unknown => {
    const skip = new Set([...OWN_HEADERS, ...(opts.ignore ?? [])])
    const headers: Record<string, unknown> = {}
    for (const name of Object.keys(r.headers).sort()) {
      if (skip.has(name)) continue
      const value = r.headers[name]!
      const mask = (v: string): string => (opts.mask ? opts.mask(name, v) : v)
      headers[name] = Array.isArray(value) ? value.map(mask) : mask(value)
    }
    return {
      status: r.status,
      headers,
      complete: r.complete,
      ...(opts.compareBody !== false && { body: r.body.toString('latin1') }),
    }
  }
  expect(view(both.ingenium), 'Ingenium (received) differs from Express (expected)').toEqual(view(both.express))
  return both.ingenium
}

async function bootExpress(stack: Stack): Promise<number> {
  const app = express()
  if (stack.trustProxy) app.set('trust proxy', true)
  for (const entry of stack.use ?? []) {
    if (Array.isArray(entry)) app.use(entry[0], entry[1])
    else app.use(entry)
  }
  for (const route of stack.routes ?? []) {
    app[route.method](route.path, ...(route.use ?? []), (req, res, next) => {
      const seen: Seen = { bag: req, method: req.method, path: req.path, query: req.query, params: req.params }
      Promise.resolve()
        .then(() => route.handler(seen))
        .then((answer) => {
          for (const [name, value] of Object.entries(answer.headers ?? {})) res.setHeader(name, value)
          if (answer.redirect !== undefined) res.redirect(answer.status ?? 302, answer.redirect)
          else if (answer.text !== undefined) {
            // As `ctx.text()` does: a type the route chose itself is kept as it
            // is, where `res.send()` would append a charset to it.
            res.status(answer.status ?? 200)
            if (res.hasHeader('content-type')) res.end(answer.text)
            else res.type('text/plain').send(answer.text)
          }
          else if (answer.json !== undefined) res.status(answer.status ?? 200).json(answer.json)
          else res.status(answer.status ?? 204).end()
        })
        .catch(next)
    })
  }
  // Express's own 404 and error pages are HTML with headers of their own (a
  // locked-down CSP, nosniff). They are not what is under test, so both sides
  // answer in JSON. The status still follows Express's rule: `err.status` or
  // `err.statusCode` when it is a 4xx or 5xx, otherwise 500.
  app.use((_req, res) => {
    res.status(404).json({ error: 'Not Found', code: 'NOT_FOUND' })
  })
  const onError: ErrorRequestHandler = (err: { status?: unknown; statusCode?: unknown }, _req, res, _next) => {
    const claimed = typeof err?.status === 'number' ? err.status : err?.statusCode
    const status = typeof claimed === 'number' && claimed >= 400 && claimed < 600 ? claimed : 500
    res.status(status).json({ error: 'failed' })
  }
  app.use(onError)
  const server = createServer(app)
  servers.push(server)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return (server.address() as AddressInfo).port
}

async function bootIngenium(stack: Stack): Promise<number> {
  const app = new IngeniumApp({ transport: new NodeAdapter(), ...(stack.trustProxy && { trustProxy: true }) })
  for (const entry of stack.use ?? []) {
    if (Array.isArray(entry)) app.use(entry[0], expressCompat(entry[1]))
    else app.use(expressCompat(entry))
  }
  for (const route of stack.routes ?? []) {
    const handler = async (ctx: IngeniumContext): Promise<void> => {
      const query: Record<string, unknown> = {}
      for (const key of new Set(new URLSearchParams(ctx.rawQuery).keys())) {
        const all = ctx.query.getAll(key)
        query[key] = all.length > 1 ? all : all[0]
      }
      const answer = await route.handler({ bag: ctx.state, method: ctx.method, path: ctx.path, query, params: ctx.params })
      for (const [name, value] of Object.entries(answer.headers ?? {})) ctx.set(name, value)
      if (answer.redirect !== undefined) ctx.redirect(answer.redirect, answer.status ?? 302)
      else if (answer.text !== undefined) ctx.text(answer.text, answer.status ?? 200)
      else if (answer.json !== undefined) ctx.json(answer.json, answer.status ?? 200)
      else ctx.status(answer.status ?? 204)
    }
    const inline: IngeniumMiddleware[] = (route.use ?? []).map((mw) => expressCompat(mw))
    ;(app[route.method] as (path: string, ...rest: unknown[]) => unknown)(route.path, ...inline, handler)
  }
  const server = await app.listen(0, '127.0.0.1')
  apps.push(server)
  return server.port
}
