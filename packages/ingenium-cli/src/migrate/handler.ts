// Reads the body of an Express-style function and decides whether it can run
// behind the compat shim as it is.
//
// The shim's `req` and `res` are a subset of Express's. A handler that stays
// inside that subset is wrapped; one that steps outside is left alone, because
// the alternative is a handler that looks migrated and answers differently.

import type * as TS from 'typescript'

import { DOCS, type Severity } from './model.ts'
import { lineOf, type FunctionNode, type ModuleInfo } from './source.ts'
import type { TypeScript } from './typescript.ts'

export type HandlerRole =
  /** The last function of a route: nothing runs after it. */
  | 'terminal'
  /** A function of a route with more after it. */
  | 'inline'
  /** `app.use(fn)`. */
  | 'middleware'
  /** `(err, req, res, next)`. */
  | 'error'
  /** Found by its shape only; where it is registered is unknown. */
  | 'detached'

export interface HandlerContext {
  role: HandlerRole
  /** Registered on a router: `req.url`, `req.path` and `req.baseUrl` would differ from Express. */
  onRouter: boolean
  expressMajor: number | undefined
}

export interface Issue {
  code: string
  severity: Severity
  file: string
  line: number
  message: string
  doc: string
}

export interface HandlerVerdict {
  issues: Issue[]
  isAsync: boolean
  /** The function reads `req.query`, which Express 4 parses with `qs`. */
  readsQuery: boolean
  /**
   * The function needs more than `expressCompat()` gives it: `req.get()`,
   * `res.cookie()`, or code the tool could not read that may need them.
   */
  needsBridge: boolean
  /** The function calls `res.redirect()`. */
  redirects: boolean
  /** The function sets a `Content-Length` header by hand. */
  setsContentLength: boolean
}

/** What the generated bridge adds to the shim's `req` and `res`. */
const BRIDGE_ONLY: ReadonlySet<string> = new Set([
  'req.get',
  'req.header',
  'res.cookie',
  'res.clearCookie',
  'res.contentType',
])

/**
 * Express and Node request members the shim does not have. Any other name is
 * either something the shim or the bridge provides, or the app's own property
 * (`req.user`), which the shim carries from one wrapped function to the next.
 */
const REQ_UNSUPPORTED: ReadonlySet<string> = new Set([
  'app',
  'route',
  'accepts',
  'acceptsCharsets',
  'acceptsEncodings',
  'acceptsLanguages',
  'is',
  'range',
  'param',
  'fresh',
  'stale',
  'xhr',
  'subdomains',
  'host',
  'next',
  'trailers',
  'rawTrailers',
  'setTimeout',
  'aborted',
  'statusCode',
  'statusMessage',
])

/** Written to by middleware that rewrites the request; the shim hands out copies (COMPATIBILITY.md, "Limits"). */
const REQ_COPIES: ReadonlySet<string> = new Set(['method', 'url', 'originalUrl', 'query', 'headers'])

const RES_SUPPORTED: ReadonlySet<string> = new Set([
  'status',
  'sendStatus',
  'json',
  'send',
  'end',
  'write',
  'redirect',
  'set',
  'header',
  'setHeader',
  'get',
  'getHeader',
  'getHeaders',
  'getHeaderNames',
  'hasHeader',
  'removeHeader',
  'append',
  'vary',
  'type',
  'contentType',
  'writeHead',
  'cookie',
  'clearCookie',
  'headersSent',
  'statusCode',
  'finished',
  'req',
  'socket',
  // stream.Writable
  'on',
  'once',
  'off',
  'addListener',
  'removeListener',
  'removeAllListeners',
  'emit',
  'writable',
  'writableEnded',
  'writableFinished',
  'destroy',
  'destroyed',
  'cork',
  'uncork',
])

/** Methods of `res` that return `res`, so that a chain goes on. */
const RES_CHAINABLE: ReadonlySet<string> = new Set([
  'status',
  'set',
  'header',
  'type',
  'contentType',
  'vary',
  'append',
  'cookie',
  'clearCookie',
  'links',
  'location',
  'attachment',
  'setHeader',
])

/**
 * `res.type()` shorthands that give the same header behind the shim as in
 * Express. The shim also knows `js`, as `text/javascript`: that is what
 * Express 5 answers, and Express 4 answers `application/javascript`.
 */
const TYPE_SHORTHANDS: ReadonlySet<string> = new Set(['json', 'html', 'text', 'txt', 'css', 'xml'])

/** The types that Express and the shim both give a charset when the app names none. */
const TEXTUAL_TYPE = /^text\/|^application\/(?:javascript|json)\s*(?:;|$)/

const EXPRESS_REQ_NAME = /^_*(req|request)$/i
const EXPRESS_RES_NAME = /^_*(res|resp|response)$/i

/**
 * Does this function look like Express code? Used only where nothing better is
 * known: on functions the tool cannot connect to a registration, and on apps
 * that are already Ingenium, to tell a leftover from a native handler.
 */
export function looksLikeExpress(ts: TypeScript, fn: FunctionNode): boolean {
  const params = fn.parameters
  if (params.length < 2 || params.length > 4) return false
  const offset = params.length === 4 ? 1 : 0
  const [req, res] = [params[offset], params[offset + 1]]
  if (req === undefined || res === undefined) return false
  const named = (param: TS.ParameterDeclaration, pattern: RegExp): boolean =>
    ts.isIdentifier(param.name) && pattern.test(param.name.text)
  const typed = (param: TS.ParameterDeclaration, type: string): boolean =>
    param.type !== undefined && new RegExp(`\\b${type}\\b`).test(param.type.getText())
  return (
    (named(req, EXPRESS_REQ_NAME) || typed(req, 'Request')) &&
    (named(res, EXPRESS_RES_NAME) || typed(res, 'Response'))
  )
}

interface Tracked {
  /** The parameter name, or undefined when the parameter is a destructuring pattern. */
  name: string | undefined
  declaration: TS.ParameterDeclaration | undefined
}

export function analyzeHandler(
  ts: TypeScript,
  module: ModuleInfo,
  fn: FunctionNode,
  context: HandlerContext,
): HandlerVerdict {
  const issues: Issue[] = []
  let readsQuery = false
  let needsBridge = false
  let redirects = false
  let setsContentLength = false
  const add = (severity: Severity, code: string, node: TS.Node, message: string, doc: string): void => {
    issues.push({ code, severity, file: module.rel, line: lineOf(module, node), message, doc })
  }

  const offset =
    context.role === 'error' || (context.role === 'detached' && fn.parameters.length === 4) ? 1 : 0
  const track = (index: number): Tracked => {
    const declaration = fn.parameters[index + offset]
    return {
      declaration,
      name:
        declaration !== undefined && ts.isIdentifier(declaration.name) ? declaration.name.text : undefined,
    }
  }
  const req = track(0)
  const res = track(1)
  const next = track(2)

  /** Is the member access the target of an assignment, a `delete`, or `++`? */
  const isWritten = (access: TS.Node): boolean => {
    let top = access
    while (
      top.parent !== undefined &&
      (ts.isPropertyAccessExpression(top.parent) || ts.isElementAccessExpression(top.parent)) &&
      top.parent.expression === top
    ) {
      top = top.parent
    }
    const parent = top.parent
    if (parent === undefined) return false
    if (ts.isBinaryExpression(parent)) {
      const op = parent.operatorToken.kind
      return parent.left === top && op >= ts.SyntaxKind.FirstAssignment && op <= ts.SyntaxKind.LastAssignment
    }
    if (ts.isDeleteExpression(parent)) return true
    if (ts.isPrefixUnaryExpression(parent) || ts.isPostfixUnaryExpression(parent)) {
      return (
        parent.operator === ts.SyntaxKind.PlusPlusToken || parent.operator === ts.SyntaxKind.MinusMinusToken
      )
    }
    return false
  }

  const literalText = (node: TS.Expression | undefined): string | undefined =>
    node !== undefined && ts.isStringLiteralLike(node) ? node.text : undefined

  const propertyNamed = (
    object: TS.Expression | undefined,
    name: string,
  ): TS.ObjectLiteralElementLike | undefined => {
    if (object === undefined || !ts.isObjectLiteralExpression(object)) return undefined
    return object.properties.find(
      (p) =>
        p.name !== undefined &&
        (ts.isIdentifier(p.name) || ts.isStringLiteralLike(p.name)) &&
        p.name.text.toLowerCase() === name,
    )
  }

  /**
   * A literal Content-Type in the two forms where the shim and Express still
   * part ways. Everything else, a value the tool cannot read included, gets
   * the same header from both.
   */
  const contentTypeValue = (node: TS.Node, value: TS.Expression | undefined, viaWriteHead = false): void => {
    const text = literalText(value)
    if (text === undefined) return
    const charset = /;\s*charset\s*=\s*"?([^";\s]+)/i.exec(text)?.[1]
    const type = text.split(';')[0]!.trim()
    if (charset !== undefined && charset.toLowerCase() !== 'utf-8') {
      add(
        'difference',
        'CONTENT_TYPE_CHARSET',
        node,
        `Content-Type "${text}": when a string is sent with res.send(), Express replaces the charset with utf-8 (the body is encoded as UTF-8 either way). The shim keeps "${charset}".`,
        DOCS.differences,
      )
    } else if (
      type !== type.toLowerCase() &&
      TEXTUAL_TYPE.test(type.toLowerCase()) &&
      charset === undefined
    ) {
      add(
        'difference',
        'CONTENT_TYPE_CHARSET',
        node,
        `Content-Type "${text}" is not in lower case. Express then adds no charset when it is set (and lower-cases it in res.send()); the shim adds "; charset=utf-8" and keeps the spelling. Write it in lower case.`,
        DOCS.differences,
      )
    } else if (viaWriteHead && charset === undefined && TEXTUAL_TYPE.test(type)) {
      add(
        'difference',
        'CONTENT_TYPE_CHARSET',
        node,
        `res.writeHead() with Content-Type "${text}": Node sends it as written, the shim adds "; charset=utf-8".`,
        DOCS.differences,
      )
    }
  }

  const contentLengthIn = (object: TS.Expression | undefined): void => {
    if (propertyNamed(object, 'content-length') !== undefined) setsContentLength = true
  }

  /** The first `res.write()` or `res.writeHead()` call, if any: the response is produced in pieces. */
  let writes: TS.Node | undefined

  const onRequestMember = (name: string, access: TS.Node): void => {
    if (BRIDGE_ONLY.has(`req.${name}`)) needsBridge = true
    if (name === 'ips') {
      add(
        'difference',
        'REQ_IPS',
        access,
        "req.ips: Express gives an empty list unless 'trust proxy' is set. Behind the shim it holds the address of the client.",
        DOCS.differences,
      )
      return
    }
    if (REQ_UNSUPPORTED.has(name)) {
      add(
        'blocker',
        'REQ_UNSUPPORTED_MEMBER',
        access,
        `req.${name} does not exist behind the compat shim. Port this handler to ctx.`,
        DOCS.compat,
      )
      return
    }
    if (REQ_COPIES.has(name) && isWritten(access)) {
      add(
        'blocker',
        'REQ_REWRITE',
        access,
        `req.${name} is changed here. Behind the shim it is a copy: later middleware and handlers still see what the client sent.`,
        DOCS.limits,
      )
      return
    }
    if (name === 'query') {
      readsQuery = true
      return
    }
    if (name === 'url' || name === 'path' || name === 'baseUrl') {
      if (context.role === 'detached') {
        add(
          'review',
          'ROUTER_REQ_URL',
          access,
          `req.${name} is the full request path behind the shim. If this function is used inside a mounted router, Express would give it the path below the mount point.`,
          DOCS.middleware,
        )
      } else if (context.onRouter) {
        add(
          'blocker',
          'ROUTER_REQ_URL',
          access,
          `req.${name} inside a router: Express removes the mount path, Ingenium does not, so the value differs. Use req.originalUrl, or port the handler to ctx.path.`,
          DOCS.middleware,
        )
      }
    }
  }

  const onResponseMember = (name: string, access: TS.Node): void => {
    const call =
      access.parent !== undefined && ts.isCallExpression(access.parent) && access.parent.expression === access
        ? access.parent
        : undefined
    if (!RES_SUPPORTED.has(name)) {
      add(
        'blocker',
        'RES_UNSUPPORTED_MEMBER',
        access,
        `res.${name} does not exist behind the compat shim (each wrapped function gets its own res, so nothing set on it carries over either). Port this handler to ctx.`,
        DOCS.responses,
      )
      return
    }
    if (BRIDGE_ONLY.has(`res.${name}`)) needsBridge = true
    if (call === undefined) return
    const args = call.arguments
    switch (name) {
      case 'write': {
        writes ??= access
        break
      }
      case 'writeHead': {
        writes ??= access
        for (const arg of args) {
          const property = propertyNamed(arg, 'content-type')
          if (property !== undefined && ts.isPropertyAssignment(property)) {
            contentTypeValue(access, property.initializer, true)
          }
          contentLengthIn(arg)
        }
        break
      }
      case 'redirect': {
        redirects = true
        // Express 5 dropped the special case and redirects to the literal "back", as the shim does.
        if (context.expressMajor !== 5 && args.some((arg) => literalText(arg) === 'back')) {
          add(
            'blocker',
            'RES_REDIRECT_BACK',
            access,
            'res.redirect("back") is an Express 4 special case (the Referer header) that the shim does not have.',
            DOCS.responses,
          )
        }
        break
      }
      case 'cookie': {
        const signed = propertyNamed(args[2], 'signed')
        const off =
          signed !== undefined &&
          ts.isPropertyAssignment(signed) &&
          signed.initializer.kind === ts.SyntaxKind.FalseKeyword
        if (signed !== undefined && !off) {
          add(
            'blocker',
            'RES_COOKIE_SIGNED',
            access,
            'res.cookie() with { signed: true } is not supported by the bridge. Port this handler to ctx.cookies.',
            DOCS.responses,
          )
        }
        break
      }
      case 'clearCookie': {
        if (
          context.expressMajor !== 5 &&
          (propertyNamed(args[1], 'maxage') ?? propertyNamed(args[1], 'expires')) !== undefined
        ) {
          add(
            'difference',
            'CLEAR_COOKIE_OPTIONS',
            access,
            'res.clearCookie() is given maxAge or expires. Express 4 applies them (and warns); the bridge ignores them, as Express 5 does.',
            DOCS.differences,
          )
        }
        break
      }
      case 'type':
      case 'contentType': {
        const text = literalText(args[0])
        if (text !== undefined && TYPE_SHORTHANDS.has(text)) break
        if (text === 'js' && context.expressMajor === 5) break
        if (text !== undefined && text.includes('/')) {
          contentTypeValue(access, args[0])
          break
        }
        add(
          'blocker',
          'RES_TYPE_LOOKUP',
          access,
          `res.${name}(${text === undefined ? '...' : `"${text}"`}): Express looks the name up in its MIME table. The shim carries none: it knows html, text, txt, css, json and xml (and js, as text/javascript) and sends application/octet-stream for the rest. Pass the full type, such as "image/png".`,
          DOCS.responses,
        )
        break
      }
      case 'set':
      case 'header':
      case 'setHeader':
      case 'append': {
        const header = literalText(args[0])?.toLowerCase()
        if (header === 'content-length') setsContentLength = true
        if (header === 'content-type') {
          contentTypeValue(access, args[1])
        } else {
          contentLengthIn(args[0])
          const property = propertyNamed(args[0], 'content-type')
          if (property !== undefined && ts.isPropertyAssignment(property)) {
            contentTypeValue(access, property.initializer)
          }
        }
        break
      }
      default:
        break
    }
  }

  /** What is done with one mention of `req` or `res`. */
  const onObjectReference = (which: 'req' | 'res', id: TS.Identifier): void => {
    let current: TS.Node = id
    while (
      current.parent !== undefined &&
      (ts.isParenthesizedExpression(current.parent) ||
        ts.isNonNullExpression(current.parent) ||
        ts.isAsExpression(current.parent))
    ) {
      current = current.parent
    }
    const parent = current.parent
    if (parent === undefined) return
    const member = which === 'req' ? onRequestMember : onResponseMember
    if (ts.isPropertyAccessExpression(parent) && parent.expression === current) {
      member(parent.name.text, parent)
      // `res.status(404).render('x')`: what follows a call that returns res is a member of res as well.
      let access: TS.PropertyAccessExpression = parent
      while (which === 'res' && RES_CHAINABLE.has(access.name.text)) {
        const call = access.parent
        if (call === undefined || !ts.isCallExpression(call) || call.expression !== access) break
        const following = call.parent
        if (
          following === undefined ||
          !ts.isPropertyAccessExpression(following) ||
          following.expression !== call
        )
          break
        member(following.name.text, following)
        access = following
      }
      return
    }
    if (ts.isElementAccessExpression(parent) && parent.expression === current) {
      const key = literalText(parent.argumentExpression)
      if (key !== undefined) member(key, parent)
      else
        add(
          'review',
          'DYNAMIC_MEMBER',
          parent,
          `${which}[...] is read with a computed name; the tool cannot tell whether the shim has it.`,
          DOCS.compat,
        )
      return
    }
    if (
      ts.isVariableDeclaration(parent) &&
      parent.initializer === current &&
      ts.isObjectBindingPattern(parent.name)
    ) {
      onPattern(which, parent.name)
      return
    }
    // Harmless mentions: `if (res)`, `typeof req`, `res === x`.
    if (ts.isTypeOfExpression(parent) || ts.isIfStatement(parent) || ts.isPrefixUnaryExpression(parent))
      return
    if (ts.isBinaryExpression(parent)) {
      const op = parent.operatorToken.kind
      if (op < ts.SyntaxKind.FirstAssignment || op > ts.SyntaxKind.LastAssignment) return
    }
    const where =
      ts.isCallExpression(parent) && parent.expression !== current
        ? `passed to ${parent.expression.getText(module.sf).slice(0, 40)}()`
        : 'used as a value'
    add(
      'review',
      which === 'req' ? 'REQ_ESCAPES' : 'RES_ESCAPES',
      id,
      `${which} is ${where}: what that code does with it was not checked against the shim.`,
      DOCS.compat,
    )
  }

  const onPattern = (which: 'req' | 'res', pattern: TS.ObjectBindingPattern): void => {
    const member = which === 'req' ? onRequestMember : onResponseMember
    for (const element of pattern.elements) {
      if (element.dotDotDotToken !== undefined) {
        add(
          'review',
          which === 'req' ? 'REQ_ESCAPES' : 'RES_ESCAPES',
          element,
          `the rest of ${which} is collected with "...": not checked against the shim.`,
          DOCS.compat,
        )
        continue
      }
      const key = element.propertyName ?? element.name
      if (ts.isIdentifier(key) || ts.isStringLiteralLike(key)) member(key.text, element)
    }
  }

  const onNextReference = (id: TS.Identifier): void => {
    const parent = id.parent
    if (ts.isCallExpression(parent) && parent.expression === id) {
      const arg = parent.arguments[0]
      const text = literalText(arg)
      if (text === 'route' || text === 'router') {
        add(
          'blocker',
          'NEXT_ROUTE',
          parent,
          `next('${text}') skips to another Express route. Ingenium runs one handler per route and has no equivalent.`,
          DOCS.gotchas,
        )
      } else if (arg === undefined) {
        if (context.role === 'terminal') {
          add(
            'difference',
            'ROUTE_NEXT',
            parent,
            'The last handler of this route calls next(). Express would try later routes and middleware that match; here the request goes straight to what is registered after the routes (or the 404).',
            DOCS.gotchas,
          )
        }
      }
      return
    }
    // `.catch(next)` forwards an error, which the shim handles like `next(err)`.
    const forwardsError =
      ts.isCallExpression(parent) &&
      ts.isPropertyAccessExpression(parent.expression) &&
      parent.expression.name.text === 'catch'
    if (!forwardsError && context.role === 'terminal') {
      add(
        'review',
        'NEXT_ESCAPES',
        id,
        'next is handed to other code; if that code calls it without an error, see ROUTE_NEXT.',
        DOCS.gotchas,
      )
    }
  }

  // Destructured parameters: `({ params, body }, res) => ...`.
  if (req.declaration !== undefined && ts.isObjectBindingPattern(req.declaration.name))
    onPattern('req', req.declaration.name)
  if (res.declaration !== undefined && ts.isObjectBindingPattern(res.declaration.name))
    onPattern('res', res.declaration.name)

  const shadows = (node: TS.Node, name: string): boolean =>
    node !== fn &&
    (ts.isArrowFunction(node) ||
      ts.isFunctionExpression(node) ||
      ts.isFunctionDeclaration(node) ||
      ts.isMethodDeclaration(node)) &&
    node.parameters.some((p) => ts.isIdentifier(p.name) && p.name.text === name)

  const walk = (node: TS.Node, live: { req: boolean; res: boolean; next: boolean }): void => {
    let scope = live
    if (
      (req.name !== undefined && shadows(node, req.name)) ||
      (res.name !== undefined && shadows(node, res.name)) ||
      (next.name !== undefined && shadows(node, next.name))
    ) {
      scope = {
        req: live.req && !(req.name !== undefined && shadows(node, req.name)),
        res: live.res && !(res.name !== undefined && shadows(node, res.name)),
        next: live.next && !(next.name !== undefined && shadows(node, next.name)),
      }
    }
    if (ts.isIdentifier(node) && isValueReference(ts, node)) {
      if (scope.req && node.text === req.name) onObjectReference('req', node)
      else if (scope.res && node.text === res.name) onObjectReference('res', node)
      else if (scope.next && node.text === next.name) onNextReference(node)
    }
    ts.forEachChild(node, (child) => walk(child, scope))
  }
  if (fn.body !== undefined) walk(fn.body, { req: true, res: true, next: true })

  if (writes !== undefined) {
    if (fn.getText(module.sf).includes('text/event-stream')) {
      add(
        'blocker',
        'ENDLESS_RESPONSE',
        writes,
        'This handler writes an event stream with res.write(). Behind the shim a response is collected until it ends (or passes 1 MiB), so a stream that stays open sends nothing. Port it to ingenium.sse().',
        DOCS.limits,
      )
    } else {
      add(
        'difference',
        'RESPONSE_BUFFERED',
        writes,
        'res.write() and res.writeHead(): behind the shim the pieces are collected and sent together when the response ends (or once they pass 1 MiB), with Content-Length instead of chunked encoding. A client that waits for the first piece waits for all of them.',
        DOCS.limits,
      )
    }
  }

  const isAsync =
    (ts.getCombinedModifierFlags(fn as unknown as TS.Declaration) & ts.ModifierFlags.Async) !== 0
  // Code the tool did not follow may use anything, so it gets everything.
  const unread = issues.some((issue) => ['REQ_ESCAPES', 'RES_ESCAPES', 'DYNAMIC_MEMBER'].includes(issue.code))
  return {
    issues,
    isAsync,
    readsQuery,
    needsBridge: needsBridge || unread,
    redirects,
    setsContentLength,
  }
}

/** An identifier that reads a variable, as opposed to naming a property or declaring something. */
export function isValueReference(ts: TypeScript, id: TS.Identifier): boolean {
  const parent = id.parent
  if (parent === undefined) return false
  if (ts.isPropertyAccessExpression(parent)) return parent.expression === id
  if (ts.isPropertyAssignment(parent)) return parent.initializer === id
  if (ts.isBindingElement(parent)) return parent.initializer === id
  if (ts.isParameter(parent) || ts.isVariableDeclaration(parent)) return parent.initializer === id
  if (ts.isFunctionDeclaration(parent) || ts.isFunctionExpression(parent) || ts.isMethodDeclaration(parent))
    return false
  if (ts.isImportSpecifier(parent) || ts.isImportClause(parent) || ts.isNamespaceImport(parent)) return false
  if (ts.isExportSpecifier(parent)) return (parent.propertyName ?? parent.name) === id
  if (ts.isLabeledStatement(parent) || ts.isBreakOrContinueStatement(parent)) return false
  if (ts.isPropertySignature(parent) || ts.isPropertyDeclaration(parent) || ts.isMethodSignature(parent))
    return false
  if (ts.isTypeReferenceNode(parent) || ts.isQualifiedName(parent)) return false
  return true
}
