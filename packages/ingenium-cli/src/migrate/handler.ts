// Reads the body of an Express-style function and decides whether it can run
// behind the compat shim as it is.
//
// The shim's `req` and `res` are a subset of Express's. A handler that stays
// inside that subset is wrapped; one that steps outside is left alone, because
// the alternative is a handler that looks migrated and answers differently.

import type * as TS from 'typescript'

import { DOCS, type Severity } from './model.ts'
import { lineOf, unwrap, type FunctionNode, type ModuleInfo } from './source.ts'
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
  /** Finds the function a call goes to, when it is one the tool can read. */
  resolve?: (
    module: ModuleInfo,
    callee: TS.Expression,
  ) => { fn: FunctionNode; module: ModuleInfo } | undefined
  /** Code the tool does not read and that is known to leave the request alone: a package of the support table. */
  trusted?: (module: ModuleInfo, callee: TS.Expression) => boolean
  /** @internal Which parameters are `req`, `res` and `next`, for a helper that a handler passes them to. */
  positions?: { req: number | undefined; res: number | undefined; next: number | undefined }
  /** @internal Functions already being read, so that two helpers that call each other end. */
  seen?: Set<TS.Node>
}

/** What a value was read from, when the form of it differs between Express and the shim. */
type Origin = 'path' | 'address' | 'hostname'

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
  /** The helpers that were read along with it, because it hands them `req` or `res`. */
  alsoRead: FunctionNode[]
  /** @internal What a helper found that only matters if the function that called it passes the request on. */
  pending: { ifPassedOn: Issue; ifLastWord: Issue | undefined }[]
  /** @internal The function, or a helper it gives `next` to, hands the request on. */
  usesNext: boolean
}

/**
 * A finding whose weight depends on what happens after the function: a change
 * to `req` or `res` is lost on whatever runs next, and loses nothing when the
 * function answers the request itself.
 */
interface Pending {
  ifPassedOn: Issue
  ifLastWord: Issue | undefined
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

/**
 * What a wrapped function gets its own copy of. A middleware that changes one
 * of these changes the copy: the handler after it still sees what the client
 * sent, and a sanitizer of `req.params` or `req.query` protects nothing.
 * `req.body` is not here: it lives in `ctx.state`, which all of them share.
 */
const REQ_COPIES: ReadonlySet<string> = new Set([
  'method',
  'url',
  'originalUrl',
  'path',
  'baseUrl',
  'query',
  'params',
  'headers',
])

/** The parts of the request that spell its path. */
const REQ_PATHS: ReadonlySet<string> = new Set(['url', 'path', 'originalUrl', 'baseUrl'])

/** String methods that ask a question about the text, and array methods that hand each part to a function. */
const DECIDING: ReadonlySet<string> = new Set([
  'startsWith',
  'endsWith',
  'includes',
  'indexOf',
  'lastIndexOf',
  'match',
  'matchAll',
  'search',
  'localeCompare',
  'some',
  'every',
  'find',
  'findIndex',
  'findLast',
  'findLastIndex',
  'filter',
  'map',
  'flatMap',
  'forEach',
  'reduce',
  'reduceRight',
  'sort',
])
/** Calls whose result is the argument in another form: what holds for the one holds for the other. */
const TRANSFORMS: ReadonlySet<string> = new Set([
  'String',
  'JSON',
  'encodeURIComponent',
  'encodeURI',
  'decodeURIComponent',
  'decodeURI',
  'escape',
  'unescape',
  'Buffer',
])
/** Method names of loggers, on whatever object. */
const LOG_METHODS = /^(log|debug|info|warn|error|trace|fatal|verbose)$/
/** Calls that put a value somewhere and decide nothing from it. */
const OUTPUT_ROOTS: ReadonlySet<string> = new Set([
  'console',
  'JSON',
  'String',
  'encodeURIComponent',
  'encodeURI',
  'decodeURIComponent',
  'decodeURI',
  'Buffer',
  'logger',
  'log',
  'debug',
])
const OUTPUT_METHODS =
  /^(log|debug|info|warn|error|trace|send|json|redirect|render|write|end|set|setHeader|header|append|push|emit|status|location)$/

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

  let usesNext = false
  const alsoRead: FunctionNode[] = []
  const seen = context.seen ?? new Set<TS.Node>()
  seen.add(fn)
  /** Changes to `req` and `res`, judged once it is known whether `next` is used. */
  const pending: Pending[] = []
  const issue = (severity: Severity, code: string, node: TS.Node, message: string, doc: string): Issue => ({
    code,
    severity,
    file: module.rel,
    line: lineOf(module, node),
    message,
    doc,
  })
  /**
   * Local names that hold the request path, the client address or the host
   * name, or something made from one: `const { path } = req`,
   * `const where = decodeURIComponent(req.url).toLowerCase()`.
   */
  const aliases = new Map<string, Origin>()
  const bind = (name: TS.BindingName, kind: Origin): void => {
    if (ts.isIdentifier(name)) {
      if (!aliases.has(name.text)) aliases.set(name.text, kind)
      return
    }
    for (const element of name.elements) if (ts.isBindingElement(element)) bind(element.name, kind)
  }

  const offset =
    context.role === 'error' || (context.role === 'detached' && fn.parameters.length === 4) ? 1 : 0
  const track = (index: number): Tracked => {
    const position =
      context.positions === undefined
        ? index + offset
        : [context.positions.req, context.positions.res, context.positions.next][index]
    const declaration = position === undefined ? undefined : fn.parameters[position]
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

  /** `Object.assign(req.query, clean)` and the like change the object without an assignment. */
  const isMutatedByCall = (access: TS.Node): boolean => {
    const call = access.parent
    if (call === undefined || !ts.isCallExpression(call) || call.arguments[0] !== access) return false
    return /^Object\.(assign|defineProperty|defineProperties|setPrototypeOf)$/.test(
      call.expression.getText(module.sf),
    )
  }

  const isOutput = (callee: TS.Expression): boolean => {
    let root: TS.Expression = callee
    while (ts.isPropertyAccessExpression(root) || ts.isCallExpression(root)) root = root.expression
    if (ts.isIdentifier(root) && (OUTPUT_ROOTS.has(root.text) || root.text === res.name)) return true
    return ts.isPropertyAccessExpression(callee) && OUTPUT_METHODS.test(callee.name.text)
  }

  /** A call that prints or sends its arguments and gives nothing back to decide with. */
  const isSink = (callee: TS.Expression): boolean => {
    let root: TS.Expression = callee
    while (ts.isPropertyAccessExpression(root) || ts.isCallExpression(root)) root = root.expression
    if (ts.isIdentifier(root)) {
      if (root.text === 'console' || root.text === res.name || root.text === next.name) return true
      if (root === callee) return root.text === 'debug' || root.text === 'log'
    }
    return ts.isPropertyAccessExpression(callee) && LOG_METHODS.test(callee.name.text)
  }
  const isTransform = (callee: TS.Expression): boolean => {
    let root: TS.Expression = callee
    while (ts.isPropertyAccessExpression(root)) root = root.expression
    return ts.isIdentifier(root) && (TRANSFORMS.has(root.text) || /Error$/.test(root.text))
  }

  /**
   * Follows a value that holds the request path (or the address, or the host
   * name) to where it ends up, and returns the place if something is decided
   * there: a comparison, a test, a `switch`, a call into code that may be any
   * of those, or a place where the tool loses sight of it. A name the value is
   * given is remembered and followed in turn.
   *
   * WHY it errs towards "decided": the cost of a wrong yes is a line of the
   * report that somebody reads. The cost of a wrong no is a check on
   * `/admin` that `//admin` walks around.
   */
  const whereItGoes = (start: TS.Node, kind: Origin): TS.Node | undefined => {
    // `const { path } = req`, `({ path }, res) => ...`
    if (ts.isBindingElement(start)) {
      bind(start.name, kind)
      return undefined
    }
    let current = start
    for (;;) {
      const parent = current.parent
      if (parent === undefined) return undefined
      if (
        ts.isParenthesizedExpression(parent) ||
        ts.isNonNullExpression(parent) ||
        ts.isAsExpression(parent) ||
        ts.isAwaitExpression(parent) ||
        ts.isSpreadElement(parent) ||
        ts.isSpreadAssignment(parent) ||
        ts.isTemplateSpan(parent) ||
        ts.isTemplateExpression(parent) ||
        ts.isArrayLiteralExpression(parent) ||
        ts.isObjectLiteralExpression(parent)
      ) {
        current = parent
        continue
      }
      if (ts.isConditionalExpression(parent)) {
        if (parent.condition === current) return undefined
        current = parent
        continue
      }
      if (ts.isPropertyAssignment(parent)) {
        if (parent.initializer !== current) return undefined
        current = parent
        continue
      }
      if (ts.isShorthandPropertyAssignment(parent)) {
        current = parent
        continue
      }
      if (ts.isPropertyAccessExpression(parent) && parent.expression === current) {
        const call =
          parent.parent !== undefined &&
          ts.isCallExpression(parent.parent) &&
          parent.parent.expression === parent
            ? parent.parent
            : undefined
        if (call === undefined) {
          current = parent // `.length`, `.pathname`
          continue
        }
        if (DECIDING.has(parent.name.text)) return call
        // `.toLowerCase()`, `.split('/')`, `.replace(...)`: the same text in another form.
        current = call
        continue
      }
      if (ts.isElementAccessExpression(parent)) {
        // `routes[req.path]` looks something up by it.
        if (parent.argumentExpression === current) return parent
        current = parent
        continue
      }
      if (ts.isBinaryExpression(parent)) {
        const op = parent.operatorToken.kind
        if (
          op === ts.SyntaxKind.EqualsEqualsToken ||
          op === ts.SyntaxKind.EqualsEqualsEqualsToken ||
          op === ts.SyntaxKind.ExclamationEqualsToken ||
          op === ts.SyntaxKind.ExclamationEqualsEqualsToken ||
          op === ts.SyntaxKind.LessThanToken ||
          op === ts.SyntaxKind.GreaterThanToken ||
          op === ts.SyntaxKind.LessThanEqualsToken ||
          op === ts.SyntaxKind.GreaterThanEqualsToken ||
          op === ts.SyntaxKind.InKeyword
        ) {
          return parent
        }
        if (
          op === ts.SyntaxKind.PlusToken ||
          op === ts.SyntaxKind.BarBarToken ||
          op === ts.SyntaxKind.QuestionQuestionToken ||
          op === ts.SyntaxKind.AmpersandAmpersandToken ||
          op === ts.SyntaxKind.CommaToken
        ) {
          current = parent
          continue
        }
        if (op >= ts.SyntaxKind.FirstAssignment && op <= ts.SyntaxKind.LastAssignment) {
          if (parent.right !== current) return undefined
          const target = unwrap(ts, parent.left)
          if (ts.isIdentifier(target)) {
            if (!aliases.has(target.text)) aliases.set(target.text, kind)
            return undefined
          }
          // Put on an object (`req.where = req.path`): whoever reads it there is out of sight.
          return parent
        }
        return undefined
      }
      if (ts.isVariableDeclaration(parent)) {
        if (parent.initializer === current) bind(parent.name, kind)
        return undefined
      }
      if ((ts.isForOfStatement(parent) || ts.isForInStatement(parent)) && parent.expression === current) {
        if (ts.isVariableDeclarationList(parent.initializer)) {
          for (const declaration of parent.initializer.declarations) bind(declaration.name, kind)
        }
        return undefined
      }
      if (ts.isSwitchStatement(parent) && parent.expression === current) return parent
      if (ts.isCaseClause(parent)) return parent
      if (
        (ts.isCallExpression(parent) || ts.isNewExpression(parent)) &&
        ([...(parent.arguments ?? [])] as TS.Node[]).includes(current)
      ) {
        if (ts.isCallExpression(parent) && isSink(parent.expression)) return undefined
        if (isTransform(parent.expression)) {
          current = parent
          continue
        }
        // `regex.test(req.path)`, `publicPaths.includes(req.path)`, `isPublic(req.url)`, `new URL(req.url, base)`.
        return parent
      }
      // A helper that gives the value back: what its caller does with it is not followed.
      if (ts.isReturnStatement(parent)) return context.positions !== undefined ? parent : undefined
      if (ts.isArrowFunction(parent) && parent.body === current) {
        return parent !== fn || context.positions !== undefined ? parent : undefined
      }
      return undefined
    }
  }

  const decided = new Set<TS.Node>()
  const pathDecision = (at: TS.Node, what: string): void => {
    if (decided.has(at)) return
    decided.add(at)
    add(
      'blocker',
      'PATH_DECISION',
      at,
      `This code decides something from ${what}. Ingenium's router also takes //admin/x, a trailing slash and percent-encoded spellings to the route for /admin/x, and a check written by hand sees the text as the client sent it, so it can be walked around. Mount the middleware on the prefix instead (app.use('/admin', guard)), which is matched the way routes are, or compare ctx.params in a native handler.`,
      DOCS.gotchas,
    )
  }

  /** `req.hostname === 'example.com'`: a well-formed Host header gives the same name under both. */
  const comparesWithPlainName = (decision: TS.Node, access: TS.Node): boolean => {
    if (!ts.isBinaryExpression(decision)) return false
    const equality =
      decision.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken ||
      decision.operatorToken.kind === ts.SyntaxKind.EqualsEqualsToken ||
      decision.operatorToken.kind === ts.SyntaxKind.ExclamationEqualsEqualsToken ||
      decision.operatorToken.kind === ts.SyntaxKind.ExclamationEqualsToken
    if (!equality) return false
    const own = (side: TS.Expression): boolean => unwrap(ts, side) === access
    const other = own(decision.left) ? decision.right : own(decision.right) ? decision.left : undefined
    if (other === undefined) return false
    const value = unwrap(ts, other)
    return ts.isStringLiteralLike(value) && !/[[\]:]/.test(value.text)
  }

  const hostnameDecision = (at: TS.Node, value: TS.Node): void => {
    if (comparesWithPlainName(at, value) || decided.has(at)) return
    decided.add(at)
    add(
      'blocker',
      'HOSTNAME_DECISION',
      at,
      'This code decides something from req.hostname in a way the tool cannot follow. Express and the shim give the same name for an ordinary Host header, and [::1], with the brackets, for an IPv6 address. They differ for a malformed header: an IPv6 address without brackets, or a name with two colons, is cut at a different colon, so a name on a list can match under one and not the other. A comparison with one plain name (req.hostname === "example.com") is converted; a list, a pattern or a function is left to you. Port this check to ctx and decide what those requests should get.',
      DOCS.gotchas,
    )
  }

  const addressDecision = (at: TS.Node, what: string): void => {
    if (decided.has(at)) return
    decided.add(at)
    add(
      'blocker',
      'ADDRESS_DECISION',
      at,
      `This code decides something from ${what}. The address is not spelled the same after the move: Express listens on every interface and reports an IPv4 client as ::ffff:203.0.113.7, Ingenium listens on 127.0.0.1 unless listen() is given a host and reports 203.0.113.7 there. A list of addresses written for one form lets the other through, or stops it. Port this check to ctx.ip and compare addresses in one form.`,
      DOCS.gotchas,
    )
  }

  /** The first `res.write()` or `res.writeHead()` call, if any: the response is produced in pieces. */
  let writes: TS.Node | undefined

  const onRequestMember = (name: string, access: TS.Node): void => {
    if (BRIDGE_ONLY.has(`req.${name}`)) needsBridge = true
    if (name === 'ip' || name === 'ips') {
      const decision = whereItGoes(access, 'address')
      if (decision !== undefined) addressDecision(decision, `req.${name}`)
      else if (name === 'ip') {
        add(
          'difference',
          'REQ_ADDRESS_FORM',
          access,
          'req.ip: Express, listening on every interface, gives an IPv4 client as ::ffff:203.0.113.7. Ingenium listens on 127.0.0.1 unless listen() is given a host, and gives 203.0.113.7 there. Logs and keys made from the address change with it.',
          DOCS.differences,
        )
      }
    }
    if (name === 'hostname') {
      const decision = whereItGoes(access, 'hostname')
      if (decision !== undefined) hostnameDecision(decision, access)
      else {
        add(
          'difference',
          'REQ_HOSTNAME_FORM',
          access,
          'req.hostname: a malformed Host header (an IPv6 address without brackets, or a name with two colons) is cut at a different colon than under Express. A well-formed one gives the same name.',
          DOCS.differences,
        )
      }
    }
    if (name === 'socket' || name === 'connection') {
      const next = access.parent
      if (
        next !== undefined &&
        ts.isPropertyAccessExpression(next) &&
        next.expression === access &&
        /^(remote|local)(Address|Family)$/.test(next.name.text)
      ) {
        const decision = whereItGoes(next, 'address')
        if (decision !== undefined) addressDecision(decision, `req.${name}.${next.name.text}`)
      }
    }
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
    if (REQ_COPIES.has(name) && (isWritten(access) || isMutatedByCall(access))) {
      pending.push({
        ifPassedOn: issue(
          'blocker',
          'REQ_REWRITE',
          access,
          `req.${name} is changed here. Behind the shim every wrapped function gets its own copy of it, so what runs after this one still sees what the client sent: a sanitizer or a rewrite is lost. Port this to a native middleware, or do the work in the handler.`,
          DOCS.limits,
        ),
        ifLastWord: undefined,
      })
      return
    }
    if (REQ_PATHS.has(name)) {
      const decision = whereItGoes(access, 'path')
      if (decision !== undefined) pathDecision(decision, `req.${name}`)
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
    // `res.statusCode = 404` sets the status. Anything else that is assigned
    // replaces a part of res: `res.json = (body) => original(redact(body))`.
    if (name !== 'statusCode' && name !== 'statusMessage' && (isWritten(access) || isMutatedByCall(access))) {
      pending.push({
        ifPassedOn: issue(
          'blocker',
          'RES_REWRITE',
          access,
          `res.${name} is replaced here. Behind the shim every wrapped function gets its own res, so the code that runs after this one calls the original: whatever the replacement adds (a filter on what is sent, a header, a log line) is lost. Port this to a native middleware that works on the response after "await next()".`,
          DOCS.limits,
        ),
        ifLastWord: undefined,
      })
      return
    }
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
          which === 'req' ? 'blocker' : 'review',
          'DYNAMIC_MEMBER',
          parent,
          which === 'req'
            ? 'req[...] is read with a computed name; the tool cannot tell whether it is the path, or a part of the request that the shim copies.'
            : 'res[...] is called with a computed name; the tool cannot tell whether the shim has it.',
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
    if (ts.isCallExpression(parent) && parent.expression !== current) {
      const callee = parent.expression
      if (isOutput(callee) || context.trusted?.(module, callee) === true) return
      // A helper the tool can read is read as part of this function.
      const target = context.resolve?.(module, callee)
      if (target !== undefined) {
        if (seen.has(target.fn)) return
        const indexOf = (name: string | undefined): number | undefined => {
          const at = parent.arguments.findIndex((arg) => ts.isIdentifier(arg) && arg.text === name)
          return name === undefined || at === -1 ? undefined : at
        }
        const inner = analyzeHandler(ts, target.module, target.fn, {
          ...context,
          positions: { req: indexOf(req.name), res: indexOf(res.name), next: indexOf(next.name) },
          seen,
        })
        issues.push(...inner.issues)
        pending.push(...inner.pending)
        usesNext ||= inner.usesNext
        alsoRead.push(target.fn, ...inner.alsoRead)
        readsQuery ||= inner.readsQuery
        needsBridge ||= inner.needsBridge
        redirects ||= inner.redirects
        setsContentLength ||= inner.setsContentLength
        return
      }
    }
    const where =
      ts.isCallExpression(parent) && parent.expression !== current
        ? `passed to ${parent.expression.getText(module.sf).slice(0, 40)}()`
        : 'used as a value'
    if (which === 'req') {
      add(
        'blocker',
        'REQ_ESCAPES',
        id,
        `req is ${where}, into code the tool cannot read. That code may rewrite the request or decide by its path, neither of which survives the move as it is.`,
        DOCS.compat,
      )
    } else {
      pending.push({
        ifPassedOn: issue(
          'blocker',
          'RES_ESCAPES',
          id,
          `res is ${where}, into code the tool cannot read, and the request goes on from here. If that code replaces a part of res (to filter or log what is sent), the replacement is lost: behind the shim the next function gets a res of its own.`,
          DOCS.compat,
        ),
        ifLastWord: issue(
          'review',
          'RES_ESCAPES',
          id,
          `res is ${where}: what that code calls on it was not checked against the shim. A method the shim lacks fails with an error at the first request.`,
          DOCS.compat,
        ),
      })
    }
  }

  const onPattern = (which: 'req' | 'res', pattern: TS.ObjectBindingPattern): void => {
    const member = which === 'req' ? onRequestMember : onResponseMember
    for (const element of pattern.elements) {
      if (element.dotDotDotToken !== undefined) {
        add(
          which === 'req' ? 'blocker' : 'review',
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
    usesNext = true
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

  // `const { path } = req; const where = path.toLowerCase(); if (where.startsWith('/admin')) ...`
  // Following one name can turn up the next, so this runs until no new name is found.
  if (fn.body !== undefined) {
    const follow = (node: TS.Node): void => {
      const kind = ts.isIdentifier(node) && isValueReference(ts, node) ? aliases.get(node.text) : undefined
      if (kind !== undefined) {
        const decision = whereItGoes(node, kind)
        if (decision !== undefined) {
          const name = (node as TS.Identifier).text
          if (kind === 'path') pathDecision(decision, `the request path (${name})`)
          else if (kind === 'address') addressDecision(decision, `the address of the client (${name})`)
          else hostnameDecision(decision, node)
        }
      }
      ts.forEachChild(node, follow)
    }
    for (let known = -1; known !== aliases.size;) {
      known = aliases.size
      follow(fn.body)
    }
  }

  // A handler that changes its own copy and then answers has lost nothing.
  // Anything that runs after this function has: it gets a fresh copy. A helper
  // cannot tell which of the two it is; the function that called it can.
  const helper = context.positions !== undefined
  if (!helper) {
    // Without next() the request ends here, whatever the function was registered as.
    const lastWord = !usesNext
    for (const entry of pending) {
      const found = lastWord ? entry.ifLastWord : entry.ifPassedOn
      if (found !== undefined) issues.push(found)
    }
  }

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
    alsoRead,
    pending: helper ? pending : [],
    usesNext,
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
