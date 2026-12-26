// The module `ingenium migrate` adds to a migrated project.
//
// `expressCompat` is built for middleware: its `req` has no `params`, its
// `res` has no `cookie()`, and it knows nothing about the mount path Express
// strips before calling a mounted middleware. A route handler needs all three.
// Rather than rewrite handler bodies (which is the manual stage), the command
// writes this one file next to the app. It is plain code in the user's
// project: visible in review, and deleted once the last handler is native.

import { BRIDGE_MARKER } from './model.ts'

export type BridgeFlavor = 'cjs' | 'esm' | 'ts'

/**
 * One source for all three flavors, so a fix cannot land in one and be missed
 * in the others. Type annotations sit in `/*: T *\/` comments and type-only
 * lines in `/*:: ... *\/` blocks: dropped for JavaScript, uncommented for
 * TypeScript.
 */
const TEMPLATE = `${BRIDGE_MARKER}
//
// Runs Express-style (req, res, next) code on Ingenium while it waits to be
// ported to native handlers. Everything goes through expressCompat() from
// ingenium-compat. This file adds what a route handler needs on top of what
// that gives a middleware: req.params, req.get(), res.cookie(), the mount path
// Express strips from req.url, and the Express rules for what runs when no
// route answered and when something failed.
/* eslint-disable */
import { IngeniumError, IngeniumMethodNotAllowedError, IngeniumNotFoundError, Router } from 'ingenium'
/*:: import type { IngeniumContext } from 'ingenium' */
import { expressCompat } from 'ingenium-compat'

/*:: type ExpressFunction = (...args: any[]) => unknown */
/*:: type Next = () => Promise<void> */
/*:: type Bridged = (ctx: IngeniumContext<any>, next?: Next) => Promise<void> */
/*:: interface Boundary { fallbacks: Bridged[]; errors: ExpressFunction[] } */

// Not enumerable: expressCompat copies every enumerable property a middleware
// leaves on req into ctx.state, and these are not request state.
function hidden(target /*: any */, name /*: string */, value /*: unknown */) /*: void */ {
  Object.defineProperty(target, name, { value, writable: true, configurable: true, enumerable: false })
}

function describe(value /*: unknown */) /*: string */ {
  if (value instanceof Router) return 'an Ingenium Router'
  return value === null ? 'null' : typeof value
}

function assertFunction(value /*: unknown */, where /*: string */) /*: void */ {
  if (typeof value !== 'function' || value instanceof Router) {
    throw new TypeError('express-bridge: ' + where + ' needs an Express (req, res, next) function, got ' + describe(value))
  }
}

// The same attribute order and spelling as the "cookie" package Express uses.
function serializeCookie(name /*: string */, value /*: string */, options /*: any */) /*: string */ {
  const encode = typeof options.encode === 'function' ? options.encode : encodeURIComponent
  let out = name + '=' + encode(value)
  if (options.maxAge != null) {
    const maxAge = Math.floor(options.maxAge)
    if (!Number.isFinite(maxAge)) throw new TypeError('option maxAge is invalid')
    out += '; Max-Age=' + maxAge
  }
  if (options.domain) out += '; Domain=' + options.domain
  if (options.path) out += '; Path=' + options.path
  if (options.expires) out += '; Expires=' + options.expires.toUTCString()
  if (options.httpOnly) out += '; HttpOnly'
  if (options.secure) out += '; Secure'
  if (options.partitioned) out += '; Partitioned'
  if (options.priority) {
    const priority = String(options.priority).toLowerCase()
    if (priority === 'low') out += '; Priority=Low'
    else if (priority === 'medium') out += '; Priority=Medium'
    else if (priority === 'high') out += '; Priority=High'
    else throw new TypeError('option priority is invalid')
  }
  if (options.sameSite) {
    const sameSite = typeof options.sameSite === 'string' ? options.sameSite.toLowerCase() : options.sameSite
    if (sameSite === true || sameSite === 'strict') out += '; SameSite=Strict'
    else if (sameSite === 'lax') out += '; SameSite=Lax'
    else if (sameSite === 'none') out += '; SameSite=None'
    else throw new TypeError('option sameSite is invalid')
  }
  return out
}

function augment(req /*: any */, res /*: any */, ctx /*: IngeniumContext<any> */) /*: void */ {
  // body-parser 2, which is express.json() in Express 5, asks the on-finished
  // package whether the request is already over, and that looks at
  // req.socket.readable. The shim's socket has no such field, which reads as
  // "over", and the parser would skip every body.
  if (req.socket && req.socket.readable === undefined) req.socket.readable = true
  // A copy: Express hands out a plain object the handler may change.
  hidden(req, 'params', { ...ctx.params })
  const header = (name /*: string */) /*: unknown */ => {
    if (typeof name !== 'string') throw new TypeError('name must be a string to req.get')
    const key = name.toLowerCase()
    return key === 'referer' || key === 'referrer' ? req.headers.referrer || req.headers.referer : req.headers[key]
  }
  hidden(req, 'get', header)
  hidden(req, 'header', header)
  hidden(res, 'cookie', (name /*: string */, value /*: unknown */, options /*: any */) /*: unknown */ => {
    const opts = { ...options }
    if (opts.signed) {
      // Signing needs the secret cookie-parser keeps, in a format ctx.cookies does not share.
      throw new Error('express-bridge: res.cookie() with { signed: true } is not supported; port this handler to ctx.cookies')
    }
    const text = typeof value === 'object' ? 'j:' + JSON.stringify(value) : String(value)
    if (opts.maxAge != null) {
      const maxAge = opts.maxAge - 0
      if (!Number.isNaN(maxAge)) {
        opts.expires = new Date(Date.now() + maxAge)
        opts.maxAge = Math.floor(maxAge / 1000)
      }
    }
    if (opts.path == null) opts.path = '/'
    res.append('Set-Cookie', serializeCookie(name, text, opts))
    return res
  })
  hidden(res, 'clearCookie', (name /*: string */, options /*: any */) /*: unknown */ => {
    const opts = { path: '/', ...options, expires: new Date(1) }
    delete opts.maxAge
    return res.cookie(name, '', opts)
  })
  hidden(res, 'contentType', (type /*: string */) /*: unknown */ => res.type(type))
}

function isMiss(err /*: unknown */) /*: boolean */ {
  return err instanceof IngeniumNotFoundError || err instanceof IngeniumMethodNotAllowedError
}

// A route handler that calls next() has nothing left to run on Ingenium: there
// is one handler per route. Express would end at its 404, so this does too,
// and the fallbacks below see it like any other unmatched request.
function fallthrough() /*: Promise<void> */ {
  return Promise.reject(new IngeniumNotFoundError())
}

// expressCompat() returns an async function; its declared type is wider.
function run(ctx /*: IngeniumContext<any> */, next /*: Next */, fn /*: (req: any, res: any, done: (err?: unknown) => void) => unknown */) /*: Promise<void> */ {
  return expressCompat(fn)(ctx, next) /*:: as Promise<void> */
}

/**
 * Wraps a route handler, a route's inline middleware or an \`app.use(fn)\`
 * function. Replace the call with a native \`(ctx) => ...\` handler when you
 * port the function; nothing else has to change.
 */
export function handler(fn /*: ExpressFunction */) /*: Bridged */ {
  assertFunction(fn, 'handler()')
  if (fn.length === 4) {
    throw new TypeError('express-bridge: handler() got error middleware (four arguments); register it with onError(app, fn)')
  }
  return (ctx, next) =>
    run(ctx, next || fallthrough, (req, res, done) => {
      augment(req, res, ctx)
      return fn(req, res, done)
    })
}

/**
 * For \`app.use('/path', fn)\`: runs \`fn\` with the mount path removed from
 * \`req.url\` and put in \`req.baseUrl\`, as Express does, so that
 * \`express.static()\` under a path finds its files. A Router is returned as it
 * is, because Ingenium mounts routers itself.
 */
export function mount(prefix /*: string */, fn /*: ExpressFunction | Router */) /*: any */ {
  if (fn instanceof Router) return fn
  assertFunction(fn, 'mount()')
  const base = prefix.replace(/\\/+$/, '')
  if (base === '') return handler(fn /*:: as ExpressFunction */)
  const lower = base.toLowerCase()
  const bridged /*: Bridged */ = (ctx, next) =>
    run(ctx, next || fallthrough, (req, res, done) => {
      const url /*: string */ = req.url
      const after = url.charAt(base.length)
      augment(req, res, ctx)
      // Ingenium also applies a prefix to a path spelled with escapes, dot
      // segments or another case. Express strips only what matches literally.
      // Either way fn runs: skipping it here could skip an auth check for a
      // request that Ingenium goes on to route.
      if (url.slice(0, base.length).toLowerCase() !== lower || (after !== '' && after !== '/' && after !== '?')) {
        return (fn /*:: as ExpressFunction */)(req, res, done)
      }
      const path = req.path
      const rest = url.slice(base.length)
      req.url = rest.charAt(0) === '/' ? rest : '/' + rest
      req.path = req.url.split('?')[0]
      req.baseUrl = url.slice(0, base.length)
      return (fn /*:: as ExpressFunction */)(req, res, (err /*:: ?: unknown */) => {
        // Put back before the next handler looks, as Express does.
        req.url = url
        req.path = path
        req.baseUrl = ''
        done(err)
      })
    })
  return bridged
}

const boundaries = new WeakMap/*:: <object, Boundary> */()
// Set on ctx.state once the error middleware has been offered this request's
// error, so that app.onError does not offer it a second time. A symbol:
// expressCompat copies string keys of the state onto req.
const OFFERED = Symbol('express-bridge.offered')
const NONE = Symbol('express-bridge.none')

function boundaryOf(app /*: any */) /*: Boundary */ {
  let boundary = boundaries.get(app)
  if (boundary === undefined) {
    const created /*: Boundary */ = { fallbacks: [], errors: [] }
    boundary = created
    boundaries.set(app, created)
    // Registered where the first fallback or error middleware was: after the
    // app's other middleware. That makes it the innermost layer around every
    // route, so what a fallback or the error middleware writes still passes
    // through compression and whatever else wraps the response.
    app.use((ctx /*: IngeniumContext<any> */, next /*: Next */) => settle(created, ctx, next))
    // An error raised by middleware registered before that layer never reaches it.
    app.onError((err /*: unknown */, ctx /*: IngeniumContext<any> */) => outside(created, err, ctx))
  }
  return boundary
}

/**
 * For middleware registered after the routes, such as a 404 handler or a
 * static folder that only answers when no route did. In Express it runs when
 * nothing before it sent a response. Ingenium runs every \`app.use()\`
 * middleware before the route handler, so these are kept in a list of their
 * own and run, in order, once the routes have had their turn and nothing has
 * been written.
 */
export function fallback(app /*: any */, prefixOrFn /*: string | ExpressFunction | Router */, maybeFn /*:: ?: ExpressFunction | Router */) /*: void */ {
  const prefix = typeof prefixOrFn === 'string' ? prefixOrFn : '/'
  const fn = typeof prefixOrFn === 'string' ? maybeFn : prefixOrFn
  if (fn instanceof Router) {
    // Routes are matched by path, not by order, so a late mount is just a mount.
    app.use(prefix, fn)
    return
  }
  assertFunction(fn, 'fallback()')
  if ((fn /*:: as ExpressFunction */).length === 4) {
    onError(app, fn /*:: as ExpressFunction */)
    return
  }
  boundaryOf(app).fallbacks.push(mount(prefix, fn /*:: as ExpressFunction */))
}

/**
 * For Express error middleware, \`(err, req, res, next)\`. It sees what the
 * routes throw, and through \`app.onError\` what the middleware in front of
 * them throws. Unmatched requests do not reach it, as in Express; errors that
 * expressCompat translated (a 400 from body-parser) arrive as the original
 * error object, so checks such as \`err.type\` and \`err.status\` keep working.
 */
export function onError(app /*: any */, fn /*: ExpressFunction */) /*: void */ {
  assertFunction(fn, 'onError()')
  boundaryOf(app).errors.push(fn)
}

function expressError(err /*: any */) /*: unknown */ {
  if (!(err instanceof IngeniumError)) return err
  const cause /*: any */ = err.cause
  if (cause instanceof Error && ((cause /*:: as any */).status ?? (cause /*:: as any */).statusCode) === err.statusCode) return cause
  // Express code reads err.status; Ingenium's own errors only carry statusCode.
  if ((err /*:: as any */).status === undefined) hidden(err, 'status', err.statusCode)
  return err
}

function runFallbacks(list /*: Bridged[] */, index /*: number */, ctx /*: IngeniumContext<any> */) /*: Promise<void> */ {
  const next = list[index]
  // Past the last one the request stays unanswered, for Ingenium's own 404 or 405.
  if (next === undefined) return Promise.resolve()
  return next(ctx, () => runFallbacks(list, index + 1, ctx))
}

async function runErrorHandlers(list /*: ExpressFunction[] */, index /*: number */, err /*: unknown */, ctx /*: IngeniumContext<any> */) /*: Promise<void> */ {
  const fn = list[index]
  if (fn === undefined) throw err
  // next() without an error leaves error handling; Express would end at its 404.
  const passed = new IngeniumNotFoundError()
  try {
    await run(ctx, () => Promise.reject(passed), (req, res, done) => {
      augment(req, res, ctx)
      return fn(expressError(err), req, res, done)
    })
  } catch (thrown) {
    if (thrown === passed) throw thrown
    await runErrorHandlers(list, index + 1, thrown, ctx)
  }
}

// Whether a response has been written is not part of Ingenium's public API yet.
function answered(ctx /*: any */) /*: boolean */ {
  if (typeof ctx._written !== 'boolean') {
    throw new Error('express-bridge: this version of ingenium has no ctx._written; run "ingenium migrate" from the matching ingenium-cli to refresh this file')
  }
  return ctx._written
}

async function settle(boundary /*: Boundary */, ctx /*: IngeniumContext<any> */, next /*: Next */) /*: Promise<void> */ {
  let failure /*: unknown */ = NONE
  try {
    await next()
  } catch (err) {
    failure = err
  }
  if (failure === NONE && answered(ctx)) return
  if (failure === NONE || isMiss(failure)) {
    // Nobody answered: no route matched, or the last handler of one called next().
    try {
      await runFallbacks(boundary.fallbacks, 0, ctx)
      if (failure === NONE || answered(ctx)) return
    } catch (err) {
      failure = err
    }
  }
  // Express answers an unmatched request itself and does not ask error middleware.
  if (isMiss(failure)) throw failure
  ;(ctx.state /*:: as any */)[OFFERED] = true
  await runErrorHandlers(boundary.errors, 0, failure, ctx)
}

async function outside(boundary /*: Boundary */, err /*: unknown */, ctx /*: IngeniumContext<any> */) /*: Promise<void> */ {
  if ((ctx.state /*:: as any */)[OFFERED] === true || isMiss(err)) throw err
  await runErrorHandlers(boundary.errors, 0, err, ctx)
}
`

const TYPE_LINE = /^\/\*:: [^\n]*? \*\/\n/gm
const TYPE_INLINE = / ?\/\*:: ?([\s\S]*?) ?\*\//g
const TYPE_ANNOTATION = / ?\/\*: ([\s\S]*?) \*\//g

function toTypeScript(template: string): string {
  return template
    .replace(/^\/\*:: ([^\n]*?) \*\/\n/gm, (_, code: string) => `${code}\n`)
    .replace(TYPE_INLINE, (_, code: string) => (/^[<?]/.test(code) ? code : ` ${code}`))
    .replace(TYPE_ANNOTATION, (_, type: string) => `: ${type}`)
}

function toJavaScript(template: string): string {
  return template.replace(TYPE_LINE, '').replace(TYPE_INLINE, '').replace(TYPE_ANNOTATION, '')
}

function toCommonJs(esm: string): string {
  return (
    esm
      .replace(
        "import { IngeniumError, IngeniumMethodNotAllowedError, IngeniumNotFoundError, Router } from 'ingenium'",
        "const { IngeniumError, IngeniumMethodNotAllowedError, IngeniumNotFoundError, Router } = require('ingenium')",
      )
      .replace(
        "import { expressCompat } from 'ingenium-compat'",
        "const { expressCompat } = require('ingenium-compat')",
      )
      .replace(/^export function /gm, 'function ')
      .replace(/^\/\* eslint-disable \*\/\n/m, "/* eslint-disable */\n'use strict'\n") +
    '\nmodule.exports = { handler, mount, fallback, onError }\n'
  )
}

/** The generated module, in the module system of the files that import it. */
export function bridgeSource(flavor: BridgeFlavor): string {
  if (flavor === 'ts') return toTypeScript(TEMPLATE)
  const esm = toJavaScript(TEMPLATE)
  return flavor === 'esm' ? esm : toCommonJs(esm)
}
