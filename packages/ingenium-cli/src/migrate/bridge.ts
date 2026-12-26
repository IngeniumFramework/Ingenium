// The module `ingenium migrate` adds to a migrated project.
//
// `expressCompat` wraps one middleware and stops there. Four things an Express
// app relies on are outside its scope: `req.get()` and `res.cookie()`, the
// mount path that Express strips before it calls a mounted middleware,
// middleware registered after the routes, and error middleware. Rather than
// rewrite handler bodies (which is the manual stage), the command writes this
// one file next to the app, and only when the app needs one of the four: a
// handler that uses nothing else is wrapped with `expressCompat` alone. The
// file is plain code in the user's project: visible in review, and deleted
// once nothing imports it.

import { createHash } from 'node:crypto'

import { BRIDGE_MARKER_END, BRIDGE_MARKER_START } from './model.ts'

export type BridgeFlavor = 'cjs' | 'esm' | 'ts'

/**
 * One source for all three flavors, so a fix cannot land in one and be missed
 * in the others. Type annotations sit in `/*: T *\/` comments and type-only
 * lines in `/*:: ... *\/` blocks: dropped for JavaScript, uncommented for
 * TypeScript.
 */
const TEMPLATE = `//
// Runs Express-style (req, res, next) code on Ingenium while it waits to be
// ported to native handlers. Everything goes through expressCompat() from
// ingenium-compat. This file adds the four things that function leaves out:
// req.get() and res.cookie(), the mount path Express strips from req.url,
// middleware registered after the routes, and error middleware.
/* eslint-disable */
import { IngeniumBadRequestError, IngeniumError, IngeniumMethodNotAllowedError, IngeniumNotFoundError, Router } from 'ingenium'
/*:: import type { IngeniumContext } from 'ingenium' */
import { expressCompat } from 'ingenium-compat'

/*:: type ExpressFunction = (...args: any[]) => unknown */
/*:: type Next = () => Promise<void> */
/*:: type Bridged = (ctx: IngeniumContext<any>, next?: Next) => Promise<void> */
/*:: interface Boundary { fallbacks: Bridged[]; errors: ExpressFunction[] } */

// Not enumerable: expressCompat moves every enumerable property a middleware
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

// What the shim's req and res lack and Express handlers commonly use.
function augment(req /*: any */, res /*: any */) /*: void */ {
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

// Ingenium's router ignores empty segments: //admin//users reaches the route
// for /admin/users. Express matches the path as it was sent and answers such
// a request with its 404, and a proxy or firewall rule in front of the app
// that was written for /admin may count on that. So a route that is still
// Express code does not answer a path with an empty segment either. (Express
// does answer one where the doubled slash falls exactly on a router's mount
// point, /api//users. That one case is refused here.)
//
// Express decodes every :param before the functions of a route run, and
// answers 400 when that fails (/users/%zz). Ingenium hands the handler the
// text as it was sent. A handler written for Express has never seen such a
// value, so the route answers as it did there. The error reaches the error
// middleware with status 400, as the one Express raises does.
function undecodable(ctx /*: IngeniumContext<any> */) /*: boolean */ {
  if (Object.keys(ctx.params).length === 0) return false
  try {
    decodeURIComponent(ctx.path)
    return false
  } catch {
    return true
  }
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
  return (ctx, next) => {
    // Only where a route ends: app.use() middleware runs in Express whatever the path looks like.
    if (next === undefined) {
      if (ctx.path.indexOf('//') !== -1) return fallthrough()
      if (undecodable(ctx)) return Promise.reject(new IngeniumBadRequestError('Failed to decode param'))
    }
    return run(ctx, next || fallthrough, (req, res, done) => {
      augment(req, res)
      return fn(req, res, done)
    })
  }
}

/**
 * For \`app.use('/path', fn)\`: runs \`fn\` with the mount path removed from
 * \`req.url\` and put in \`req.baseUrl\`, as Express does, so that
 * \`express.static()\` under a path finds its files. Not for routers: Ingenium
 * mounts those itself, with app.use(path, router), and handing one to this
 * function would hide in which order it was meant to run.
 */
export function mount(prefix /*: string */, fn /*: ExpressFunction */) /*: Bridged */ {
  assertFunction(fn, 'mount()')
  const base = prefix.replace(/\\/+$/, '')
  if (base === '') return handler(fn)
  const lower = base.toLowerCase()
  const bridged /*: Bridged */ = (ctx, next) =>
    run(ctx, next || fallthrough, (req, res, done) => {
      const url /*: string */ = req.url
      const after = url.charAt(base.length)
      augment(req, res)
      // Ingenium also applies a prefix to a path spelled with escapes, dot
      // segments or another case. Express strips only what matches literally.
      // Either way fn runs: skipping it here could skip an auth check for a
      // request that Ingenium goes on to route.
      if (url.slice(0, base.length).toLowerCase() !== lower || (after !== '' && after !== '/' && after !== '?')) {
        return fn(req, res, done)
      }
      const path = req.path
      const rest = url.slice(base.length)
      req.url = rest.charAt(0) === '/' ? rest : '/' + rest
      req.path = req.url.split('?')[0]
      req.baseUrl = url.slice(0, base.length)
      return fn(req, res, (err /*:: ?: unknown */) => {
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
export function fallback(app /*: any */, prefixOrFn /*: string | ExpressFunction */, maybeFn /*:: ?: ExpressFunction */) /*: void */ {
  const prefix = typeof prefixOrFn === 'string' ? prefixOrFn : '/'
  const fn = typeof prefixOrFn === 'string' ? maybeFn : prefixOrFn
  assertFunction(fn, 'fallback()')
  if ((fn /*:: as ExpressFunction */).length === 4) {
    throw new TypeError('express-bridge: fallback() got error middleware (four arguments); register it with onError(app, fn)')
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
      augment(req, res)
      return fn(expressError(err), req, res, done)
    })
  } catch (thrown) {
    if (thrown === passed) throw thrown
    await runErrorHandlers(list, index + 1, thrown, ctx)
  }
}

// ctx.written is public from ingenium 0.0.8, the version this file is generated for.
function answered(ctx /*: any */) /*: boolean */ {
  if (typeof ctx.written !== 'boolean') {
    throw new Error('express-bridge: this version of ingenium has no ctx.written; upgrade ingenium to 0.0.8 or later')
  }
  return ctx.written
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
        "import { IngeniumBadRequestError, IngeniumError, IngeniumMethodNotAllowedError, IngeniumNotFoundError, Router } from 'ingenium'",
        "const { IngeniumBadRequestError, IngeniumError, IngeniumMethodNotAllowedError, IngeniumNotFoundError, Router } = require('ingenium')",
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

/** What the marker line of a bridge says about the text below it. */
function digest(body: string): string {
  // Line endings are not content: a checkout with autocrlf must not read as an edit.
  return createHash('sha256').update(body.replace(/\r\n/g, '\n')).digest('hex').slice(0, 16)
}

/** The generated module, in the module system of the files that import it. */
export function bridgeSource(flavor: BridgeFlavor): string {
  const body =
    flavor === 'ts'
      ? toTypeScript(TEMPLATE)
      : flavor === 'esm'
        ? toJavaScript(TEMPLATE)
        : toCommonJs(toJavaScript(TEMPLATE))
  return `${BRIDGE_MARKER_START} (sha256:${digest(body)})${BRIDGE_MARKER_END}\n${body}`
}

/**
 * Whether a file is a bridge of this command, and whether it still is what the
 * command wrote.
 *
 * WHY a digest in the first line: the file is meant to be read, and what is
 * read gets edited. A later run that replaced it would silently undo a fix
 * someone made to it. With the digest the command can tell its own output,
 * which it may refresh, from a file that has been changed, which it must not.
 */
export function bridgeState(text: string): 'not-a-bridge' | 'generated' | 'edited' {
  const newline = text.indexOf('\n')
  const first = (newline === -1 ? text : text.slice(0, newline)).replace(/\r$/, '')
  if (!first.startsWith(BRIDGE_MARKER_START)) return 'not-a-bridge'
  const stated = /\(sha256:([0-9a-f]{16})\)/.exec(first)?.[1]
  return stated !== undefined && newline !== -1 && stated === digest(text.slice(newline + 1))
    ? 'generated'
    : 'edited'
}
