// Stage 1 for one file: which registrations can be rewritten to run on
// Ingenium without changing what the app answers, and what is left.
//
// The rule throughout: a rewrite is planned only when the result is known to
// behave as before. Anything else is left as it is and reported.

import type * as TS from 'typescript'

import { analyzeHandler, isValueReference, looksLikeExpress, type HandlerRole } from './handler.ts'
import {
  DEFAULT_MAX_REQUEST_BYTES,
  DOCS,
  NAMES,
  NATIVE_EQUIVALENT,
  MIDDLEWARE_CAVEATS,
  UNSUPPORTED_MIDDLEWARE,
  VERIFIED_MIDDLEWARE,
  type Finding,
  type Severity,
} from './model.ts'
import {
  expressMember,
  isFunctionNode,
  lineOf,
  requiredModule,
  unwrap,
  type FrameworkBinding,
  type FunctionNode,
  type ModuleInfo,
} from './source.ts'
import { wrapperName } from './scan.ts'
import {
  bindingAt as findBinding,
  importedValue as findImported,
  literalPath as readLiteralPath,
  registrationsOf,
  requiredExport,
  VERBS,
  type Project,
  type Registration,
} from './survey.ts'
import type { Edit } from './text.ts'
import type { TypeScript } from './typescript.ts'

/** Stands in for the import path of the bridge until every file is planned and its place is known. */
export const BRIDGE_SPECIFIER = '\u0000express-bridge\u0000'

export type TableEntry =
  | { kind: 'route'; path: string; line: number }
  | { kind: 'mount'; path: string; line: number; module: ModuleInfo; binding: FrameworkBinding }

export interface ModulePlan {
  module: ModuleInfo
  edits: Edit[]
  findings: Finding[]
  needs: { ingenium: boolean; compat: boolean; bridge: boolean }
  /** How this file writes imports, so the added ones match. */
  importStyle: 'esm' | 'cjs'
  counts: { bindings: number; routes: number; middleware: number; errorHandlers: number; fallbacks: number }
  /** Functions whose body was judged here; the shape-based scan skips them. */
  judged: Set<TS.Node>
  /**
   * Apps and routers that are given something in `use()` the tool cannot
   * read. What is behind it may be an Express router. Left on a converted app
   * it would be called as Ingenium middleware and run its own guards and
   * handlers against a context they were not written for, so the app is not
   * converted at all. The caller plans again with these kept Express.
   */
  pins: { binding: FrameworkBinding; reason: string }[]
  /** Names this file registers routes or middleware on. */
  receivers: Set<string>
  /** A `use()` after the routes that always answers: the app's own 404. */
  hasCatchAll: boolean
  /** npm packages wrapped as middleware. */
  packages: Set<string>
  /** Routes and router mounts per app or router, with the paths as written. */
  table: Map<FrameworkBinding, TableEntry[]>
  facts: {
    poweredByOff: boolean
    etagOff: boolean
    hasFallback: boolean
    hasErrorHandler: boolean
    asyncHandler: boolean
    readsQuery: boolean
    convertedApp: boolean
    /** A handler calls `res.redirect()`. */
    redirects: boolean
    /** A handler sets `Content-Length` itself, which matters on a 204. */
    setsContentLength: boolean
  }
}

/** Packages whose one export wraps a handler and does nothing but forward its rejection to `next()`. */
const TRANSPARENT_WRAPPERS: ReadonlySet<string> = new Set(['express-async-handler'])
const BODY_PARSERS: ReadonlySet<string> = new Set(['json', 'urlencoded', 'raw', 'text'])
const BUILTINS: ReadonlySet<string> = new Set([...BODY_PARSERS, 'static'])

const PLAIN_ROUTE_PATH = /^\/$|^(?:\/(?:[A-Za-z0-9_.~-]+|:[A-Za-z_][A-Za-z0-9_]*))+\/?$/
const PLAIN_MOUNT_PATH = /^\/$|^(?:\/[A-Za-z0-9_.~-]+)+\/?$/

type Classified =
  | { kind: 'router'; module: ModuleInfo; binding: FrameworkBinding }
  | { kind: 'blocked'; reason: string }
  | { kind: 'function'; fn: FunctionNode; module: ModuleInfo }
  | { kind: 'package'; name: string }
  | { kind: 'builtin'; name: string; call: TS.CallExpression }
  | { kind: 'wrapped'; wrapper: string }
  /** `...handlers`: how many there are is only known at run time. */
  | { kind: 'spread' }
  /** A list of handlers behind a name: the tool wraps what it can see in the call. */
  | { kind: 'array' }
  | { kind: 'opaque'; why: string }

interface Item {
  node: TS.Expression
  classified: Classified
}

interface Entry {
  reg: Registration
  type: 'route' | 'use' | 'other'
  /** The literal path. `undefined` with `pathNode` set means it could not be read. */
  path: string | undefined
  pathNode: TS.Expression | undefined
  items: Item[]
}

type UseDecision = 'keep' | 'mountRoot' | 'compat' | 'handler' | 'mount' | 'fallback' | 'error'

function segments(path: string): string[] {
  return path
    .split('/')
    .filter((s) => s !== '')
    .map((s) => s.toLowerCase())
}

/** Could a request for this route also be a request below `prefix`? */
function routeUnder(routePath: string | undefined, prefix: string): boolean {
  if (routePath === undefined) return true
  const route = segments(routePath)
  const scope = segments(prefix)
  if (route.length < scope.length) return false
  return scope.every(
    (segment, i) => segment.startsWith(':') || route[i]!.startsWith(':') || route[i] === segment,
  )
}

function mountsOverlap(a: string | undefined, b: string): boolean {
  if (a === undefined) return true
  const [x, y] = [segments(a), segments(b)]
  for (let i = 0; i < Math.min(x.length, y.length); i++) {
    if (x[i] !== y[i] && !x[i]!.startsWith(':') && !y[i]!.startsWith(':')) return false
  }
  return true
}

function parseBytes(node: TS.Expression | undefined, ts: TypeScript): number | undefined {
  if (node === undefined) return undefined
  if (ts.isNumericLiteral(node)) return Number(node.text)
  if (!ts.isStringLiteralLike(node)) return undefined
  const match = /^(\d+(?:\.\d+)?)\s*(b|kb|mb|gb)?$/i.exec(node.text.trim())
  if (match === null) return undefined
  const unit = { b: 1, kb: 1024, mb: 1024 ** 2, gb: 1024 ** 3 }[(match[2] ?? 'b').toLowerCase()]!
  return Number(match[1]) * unit
}

export function planModule(project: Project, module: ModuleInfo): ModulePlan {
  const { ts } = project
  const plan: ModulePlan = {
    module,
    edits: [],
    findings: [],
    needs: { ingenium: false, compat: false, bridge: false },
    importStyle: 'cjs',
    counts: { bindings: 0, routes: 0, middleware: 0, errorHandlers: 0, fallbacks: 0 },
    judged: new Set(),
    pins: [],
    receivers: new Set(),
    hasCatchAll: false,
    packages: new Set(),
    table: new Map(),
    facts: {
      poweredByOff: false,
      etagOff: false,
      hasFallback: false,
      hasErrorHandler: false,
      asyncHandler: false,
      readsQuery: false,
      convertedApp: false,
      redirects: false,
      setsContentLength: false,
    },
  }
  if (module.syntaxErrors.length > 0) return plan

  const text = module.text
  const source = (node: TS.Node): string => text.slice(node.getStart(module.sf), node.end)
  const find = (severity: Severity, code: string, node: TS.Node, message: string, doc: string): Finding => ({
    code,
    severity,
    file: module.rel,
    line: lineOf(module, node),
    message,
    doc,
  })
  const report = (severity: Severity, code: string, node: TS.Node, message: string, doc: string): void => {
    plan.findings.push(find(severity, code, node, message, doc))
  }
  const insert = (at: number, value: string): void => {
    plan.edits.push({ start: at, end: at, text: value })
  }
  const replace = (start: number, end: number, value: string): void => {
    plan.edits.push({ start, end, text: value })
  }

  /** Whole lines to drop. Collected first, because neighbouring ones share their blank lines. */
  const removedLines: { start: number; end: number }[] = []
  const flushRemovedLines = (): void => {
    removedLines.sort((a, b) => a.start - b.start)
    const runs: { start: number; end: number }[] = []
    for (const line of removedLines) {
      const last = runs[runs.length - 1]
      if (last !== undefined && last.end === line.start) last.end = line.end
      else runs.push({ ...line })
    }
    for (const run of runs) {
      // Between two blank lines, take one of them along: no double gap is left behind.
      const previousStart = text.lastIndexOf('\n', run.start - 2) + 1
      const blankBefore = run.start > 0 && text.slice(previousStart, run.start).trim() === ''
      const nextNewline = text.indexOf('\n', run.end)
      const blankAfter = nextNewline !== -1 && text.slice(run.end, nextNewline).trim() === ''
      replace(run.start, blankBefore && blankAfter ? nextNewline + 1 : run.end, '')
    }
  }

  // ───── Style of the file ─────────────────────────────────────────────────

  const expressImport = [...module.imports.values()].find((i) => i.source === 'express' && !i.typeOnly)
  const anyImport = expressImport ?? [...module.imports.values()][0]
  plan.importStyle = anyImport?.form ?? (/\brequire\s*\(/.test(text) ? 'cjs' : 'esm')
  const quote = ((): string => {
    const statement = expressImport?.statement
    const match = statement === undefined ? null : /(['"])express\1/.exec(source(statement))
    return match?.[1] ?? "'"
  })()
  const q = (value: string): string => `${quote}${value}${quote}`

  // ───── Who is what ───────────────────────────────────────────────────────

  const importedValue = (from: ModuleInfo, name: string): ReturnType<typeof findImported> =>
    findImported(project, from, name)

  /** The file a relative import leads to, when that file has syntax errors. */
  const brokenImport = (from: ModuleInfo, specifier: string): string | undefined => {
    const target = project.resolve(from.rel, specifier)
    if (target === undefined || target === 'outside') return undefined
    return (project.modules.get(target)?.syntaxErrors.length ?? 0) > 0 ? target : undefined
  }

  const bindingAt = (from: ModuleInfo, id: TS.Identifier): ReturnType<typeof findBinding> =>
    findBinding(project, from, id)

  /** The npm package an expression is rooted at: `multer()` for `upload.single('x')`. */
  const packageOf = (from: ModuleInfo, node: TS.Expression, depth = 0): string | undefined => {
    let current = unwrap(ts, node)
    for (;;) {
      const required = requiredModule(ts, current)
      if (required !== undefined) return required.startsWith('.') ? undefined : required
      if (ts.isCallExpression(current) || ts.isPropertyAccessExpression(current)) {
        current = unwrap(ts, current.expression)
        continue
      }
      break
    }
    if (!ts.isIdentifier(current) || depth > 4) return undefined
    const imported = from.imports.get(current.text)
    if (imported !== undefined) return imported.source.startsWith('.') ? undefined : imported.source
    const constant = from.constants.get(current.text)
    return constant === undefined ? undefined : packageOf(from, constant, depth + 1)
  }

  const classify = (from: ModuleInfo, node: TS.Node, depth = 0): Classified => {
    if (depth > 4) return { kind: 'opaque', why: 'it is defined too many steps away' }
    if (ts.isSpreadElement(node)) return { kind: 'spread' }
    if (isFunctionNode(ts, node)) return { kind: 'function', fn: node, module: from }
    if (!ts.isExpression(node as TS.Expression))
      return { kind: 'opaque', why: 'it is not an expression the tool can read' }
    const value = unwrap(ts, node as TS.Expression)
    if (isFunctionNode(ts, value)) return { kind: 'function', fn: value, module: from }
    if (ts.isArrayLiteralExpression(value)) return { kind: 'array' }

    // `app.use('/users', require('./routes/users'))`: the file, required in place.
    const inPlace = requiredExport(project, from, value)
    if (inPlace === 'outside')
      return { kind: 'opaque', why: 'it is required from outside the folder being migrated' }
    if (inPlace !== undefined) return classify(inPlace.module, inPlace.node, depth + 1)

    if (ts.isCallExpression(value)) {
      const wrapper = wrapperName(ts, from, value)
      if (wrapper !== undefined) return { kind: 'wrapped', wrapper }
      // asyncHandler(fn) calls fn and passes a rejection to next(): the function inside is what runs.
      const inner = value.arguments[0]
      if (
        value.arguments.length === 1 &&
        inner !== undefined &&
        TRANSPARENT_WRAPPERS.has(packageOf(from, unwrap(ts, value.expression)) ?? '')
      ) {
        const wrapped = classify(from, inner, depth + 1)
        if (wrapped.kind === 'function') return wrapped
      }
      const member = expressMember(ts, from, unwrap(ts, value.expression))
      if (member !== undefined && BUILTINS.has(member)) return { kind: 'builtin', name: member, call: value }
      if (member !== undefined) return { kind: 'opaque', why: `express.${member}() is called in place` }
      const pkg = packageOf(from, value)
      if (pkg !== undefined && pkg !== 'express') return { kind: 'package', name: pkg }
      return { kind: 'opaque', why: 'it is the result of a call the tool did not follow' }
    }

    if (ts.isIdentifier(value)) {
      const name = value.text
      const local = from.bindingOf(value)
      if (local !== undefined) return classifyBinding(from, local)
      const fn = from.functions.get(name)
      if (fn !== undefined) return { kind: 'function', fn, module: from }
      const constant = from.constants.get(name)
      if (constant !== undefined) return classify(from, constant, depth + 1)
      const imported = from.imports.get(name)
      if (imported !== undefined) {
        if (!imported.source.startsWith('.')) {
          return imported.source === 'express'
            ? { kind: 'opaque', why: 'it is part of express itself' }
            : { kind: 'package', name: imported.source }
        }
        const broken = brokenImport(from, imported.source)
        if (broken !== undefined) return { kind: 'blocked', reason: `${broken} could not be parsed` }
        const target = importedValue(from, name)
        if (target === 'outside')
          return { kind: 'opaque', why: `${imported.source} is outside the folder being migrated` }
        if (target !== undefined) return classify(target.module, target.node, depth + 1)
        return { kind: 'opaque', why: `the tool could not tell what ${imported.source} exports` }
      }
      return { kind: 'opaque', why: `"${name}" is not defined where the tool can see it` }
    }

    if (ts.isPropertyAccessExpression(value)) {
      const object = unwrap(ts, value.expression)
      if (ts.isIdentifier(object)) {
        const imported = from.imports.get(object.text)
        if (imported !== undefined && imported.source.startsWith('.')) {
          const target = project.resolve(from.rel, imported.source)
          const other = target === undefined || target === 'outside' ? undefined : project.modules.get(target)
          const exported = other?.namedExports.get(value.name.text)
          if (other !== undefined && exported !== undefined) return classify(other, exported, depth + 1)
          return { kind: 'opaque', why: `the tool could not find "${value.name.text}" in ${imported.source}` }
        }
      }
      const pkg = packageOf(from, value)
      if (pkg !== undefined && pkg !== 'express') return { kind: 'package', name: pkg }
    }
    return { kind: 'opaque', why: 'the tool cannot tell what it is' }
  }

  const classifyBinding = (from: ModuleInfo, binding: FrameworkBinding): Classified => {
    if (binding.kind === 'app') return { kind: 'blocked', reason: 'it is an app mounted inside another app' }
    if (binding.framework === 'express' && binding.blocker !== undefined) {
      return {
        kind: 'blocked',
        reason: `router "${binding.name}" stays an Express router (${binding.blocker})`,
      }
    }
    return { kind: 'router', module: from, binding }
  }

  // ───── Registrations ─────────────────────────────────────────────────────

  const index = registrationsOf(project, module)
  const registrationOf = index.of
  const registrations = index.list
  for (const reg of registrations) {
    let root: TS.Expression = reg.call.expression
    while (ts.isCallExpression(root) || ts.isPropertyAccessExpression(root))
      root = unwrap(ts, root.expression)
    if (ts.isIdentifier(root)) plan.receivers.add(root.text)
  }

  const literalPath = (node: TS.Expression | undefined): string | undefined =>
    readLiteralPath(ts, module, node)

  /** Is the first argument of `use()` a path rather than a middleware? */
  const looksLikePath = (node: TS.Expression, argCount: number): boolean => {
    const value = unwrap(ts, node)
    if (ts.isStringLiteralLike(value) || ts.isTemplateExpression(value)) return true
    if (ts.isArrayLiteralExpression(value))
      return value.elements.every((e) => ts.isStringLiteralLike(e) || ts.isRegularExpressionLiteral(e))
    if (ts.isRegularExpressionLiteral(value)) return true
    if (literalPath(value) !== undefined) return true
    if (argCount < 2) return false
    // `app.use(config.prefix, router)`: with something after it, an unknown value is a path.
    if (isFunctionNode(ts, value) || ts.isCallExpression(value)) return false
    return classify(module, value).kind === 'opaque'
  }

  const toEntry = (reg: Registration): Entry => {
    const args = [...reg.call.arguments]
    if (reg.method === 'use') {
      const first = args[0]
      const hasPath = first !== undefined && looksLikePath(first, args.length)
      const rest = hasPath ? args.slice(1) : args
      return {
        reg,
        type: 'use',
        path: hasPath ? literalPath(first) : undefined,
        pathNode: hasPath ? first : undefined,
        items: rest.map((node) => ({ node, classified: classify(module, node) })),
      }
    }
    if (VERBS.has(reg.method) || reg.method === 'all' || reg.method === 'del') {
      const pathNode = reg.inRoute ? reg.routePath : args[0]
      const handlers = reg.inRoute ? args : args.slice(1)
      const items: Item[] = []
      for (const node of handlers) {
        const value = unwrap(ts, node)
        if (ts.isArrayLiteralExpression(value)) {
          for (const element of value.elements)
            items.push({ node: element, classified: classify(module, element) })
        } else {
          items.push({ node, classified: classify(module, node) })
        }
      }
      // `app.get('view engine')` reads a setting; it is not a route.
      if (reg.method === 'get' && !reg.inRoute && args.length === 1 && reg.binding.kind === 'app') {
        return { reg, type: 'other', path: undefined, pathNode: undefined, items: [] }
      }
      return { reg, type: 'route', path: literalPath(pathNode), pathNode, items }
    }
    return { reg, type: 'other', path: undefined, pathNode: undefined, items: [] }
  }

  /** Middleware that looks files or routes up by `req.url`. */
  const readsRequestPath = (c: Classified): boolean =>
    (c.kind === 'builtin' && c.name === 'static') || (c.kind === 'package' && c.name === 'serve-static')

  const inStatementList = (statement: TS.Statement): boolean => isListOfStatements(ts, statement.parent)

  const isErrorItem = (item: Item): boolean =>
    item.classified.kind === 'function' && item.classified.fn.parameters.length === 4
  const isRouterItem = (item: Item): boolean => item.classified.kind === 'router'

  // ───── Judging functions ─────────────────────────────────────────────────

  /**
   * Reads a function the tool can see. Returns whether it has to go through
   * the bridge. Middleware that only uses what `expressCompat()` provides is
   * wrapped with that alone, as the compat docs show. The last function of a
   * route always goes through the bridge: `expressCompat()` returns a
   * middleware, which Ingenium's types do not accept in that position, and it
   * calls a `next` that a route handler is not given. The bridge's wrapper is
   * typed as a handler and ends a `next()` the way Express does, at the 404.
   */
  const judge = (
    item: Item,
    role: HandlerRole,
    onRouter: boolean,
    problems: Finding[],
    notes: Finding[],
  ): boolean => {
    const classified = item.classified
    // Unread code may use anything; a package's own middleware uses none of the bridge.
    if (classified.kind !== 'function') return classified.kind === 'opaque' || role === 'terminal'
    const verdict = analyzeHandler(ts, classified.module, classified.fn, {
      role,
      onRouter,
      expressMajor: project.expressMajor,
      resolve: (from, callee) => {
        const target = classify(from, callee)
        return target.kind === 'function' ? { fn: target.fn, module: target.module } : undefined
      },
      trusted: (from, callee) => VERIFIED_MIDDLEWARE.has(packageOf(from, callee) ?? ''),
    })
    plan.judged.add(classified.fn)
    for (const helper of verdict.alsoRead) plan.judged.add(helper)
    if (verdict.isAsync) plan.facts.asyncHandler = true
    if (verdict.readsQuery) plan.facts.readsQuery = true
    if (verdict.redirects) plan.facts.redirects = true
    if (verdict.setsContentLength) plan.facts.setsContentLength = true
    for (const issue of verdict.issues) (issue.severity === 'blocker' ? problems : notes).push(issue)
    return verdict.needsBridge || role === 'terminal'
  }
  const describeItem = (item: Item): string => {
    const c = item.classified
    if (c.kind === 'builtin') return `express.${c.name}()`
    if (c.kind === 'package') return c.name
    if (isFunctionNode(ts, unwrap(ts, item.node))) return 'An inline function'
    return source(item.node).split('\n')[0]!.slice(0, 48)
  }

  /**
   * Functions among the options of a middleware factory run with the request
   * too: `rateLimit({ skip: (req) => !req.path.startsWith('/login') })`. The
   * package is trusted to behave behind the shim; what the project hands it
   * is the project's own code and is read like a handler, for the things
   * that are not safe to carry over: a decision by the path or the address,
   * and a change to the request.
   *
   * Which parameter is the request is not known (`setHeaders: (res, path)`),
   * so each of the first three is tried.
   */
  const OPTION_CODES = new Set(['PATH_DECISION', 'ADDRESS_DECISION', 'HOSTNAME_DECISION', 'REQ_REWRITE'])
  const readOptionCallbacks = (item: Item, problems: Finding[]): void => {
    const read = new Set<TS.Node>()
    const found = new Set<string>()
    const callback = (from: ModuleInfo, fn: FunctionNode): void => {
      if (read.has(fn)) return
      read.add(fn)
      for (let position = 0; position < Math.min(fn.parameters.length, 3); position++) {
        const verdict = analyzeHandler(ts, from, fn, {
          role: 'middleware',
          onRouter: false,
          expressMajor: project.expressMajor,
          resolve: (inner, callee) => {
            const target = classify(inner, callee)
            return target.kind === 'function' ? { fn: target.fn, module: target.module } : undefined
          },
          trusted: (inner, callee) => VERIFIED_MIDDLEWARE.has(packageOf(inner, callee) ?? ''),
          positions: { req: position, res: undefined, next: undefined },
        })
        for (const issue of [...verdict.issues, ...verdict.pending.map((entry) => entry.ifPassedOn)]) {
          const key = `${issue.code} ${issue.file}:${issue.line}`
          if (!OPTION_CODES.has(issue.code) || found.has(key)) continue
          found.add(key)
          problems.push({ ...issue, severity: 'blocker' })
        }
      }
    }
    const visit = (node: TS.Node, depth: number): void => {
      if (isFunctionNode(ts, node)) {
        callback(module, node)
        return
      }
      if (ts.isIdentifier(node) && isValueReference(ts, node)) {
        const target = classify(module, node)
        if (target.kind === 'function') callback(target.module, target.fn)
        else if (depth < 4) {
          // `const options = { skip: ... }; app.use(rateLimit(options))`
          const value = module.constants.get(node.text)
          if (value !== undefined) visit(value, depth + 1)
        }
        return
      }
      ts.forEachChild(node, (child) => visit(child, depth))
    }
    visit(item.node, 0)
  }

  const noteThirdParty = (item: Item, problems: Finding[], notes: Finding[]): void => {
    const c = item.classified
    if (c.kind === 'package' || c.kind === 'builtin') readOptionCallbacks(item, problems)
    if (c.kind === 'package') {
      plan.packages.add(c.name)
      const unsupported = UNSUPPORTED_MIDDLEWARE[c.name]
      const caveat = MIDDLEWARE_CAVEATS[c.name]
      if (unsupported !== undefined) {
        problems.push(
          find('blocker', 'UNSUPPORTED_MIDDLEWARE', item.node, `${c.name} ${unsupported}`, DOCS.supportTable),
        )
      } else if (caveat !== undefined) {
        notes.push(
          find('difference', 'MIDDLEWARE_CAVEAT', item.node, `${c.name}: ${caveat}`, DOCS.supportTable),
        )
      } else if (!VERIFIED_MIDDLEWARE.has(c.name)) {
        problems.push(
          find(
            'blocker',
            'UNVERIFIED_MIDDLEWARE',
            item.node,
            `${c.name} is not in the support table of Express middleware, so nobody has compared what it does behind the shim with what it does in Express. It is left as it is. If you have checked it, wrap it yourself: expressCompat(${describeItem(item) === c.name ? `${c.name}()` : '...'}).`,
            DOCS.supportTable,
          ),
        )
      } else if (c.name === 'multer') {
        notes.push(
          find(
            'difference',
            'BODY_LIMIT',
            item.node,
            'multer: Ingenium refuses request bodies over 2 MiB with a 413 unless the app is created with ingenium({ maxRequestBytes }). Express has no such cap.',
            DOCS.body,
          ),
        )
      }
    } else if (c.kind === 'builtin' && BODY_PARSERS.has(c.name)) {
      const options = c.call.arguments[0]
      const limit =
        options !== undefined && ts.isObjectLiteralExpression(options)
          ? options.properties.find(
              (p) => p.name !== undefined && ts.isIdentifier(p.name) && p.name.text === 'limit',
            )
          : undefined
      if (limit !== undefined) {
        const bytes = ts.isPropertyAssignment(limit) ? parseBytes(limit.initializer, ts) : undefined
        if (bytes === undefined || bytes > DEFAULT_MAX_REQUEST_BYTES) {
          notes.push(
            find(
              'difference',
              'BODY_LIMIT',
              item.node,
              `express.${c.name}() allows bodies above 2 MiB here. Ingenium refuses them with a 413 before the parser sees them, unless the app is created with ingenium({ maxRequestBytes }).`,
              DOCS.body,
            ),
          )
        }
      }
    } else if (c.kind === 'opaque') {
      problems.push(
        find(
          'blocker',
          'UNVERIFIED_HANDLER',
          item.node,
          `${describeItem(item)}: the tool could not read this code (${c.why}), so it cannot tell whether it rewrites the request, decides by the path, or uses a part of req or res the shim lacks. It is left as it is.`,
          DOCS.compat,
        ),
      )
    } else if (c.kind === 'spread' || c.kind === 'array') {
      problems.push(
        find(
          'blocker',
          'HANDLER_LIST',
          item.node,
          c.kind === 'spread'
            ? `${describeItem(item)}: a spread list of handlers. How many there are is only known at run time, and each needs its own wrapper. Write them out in the call.`
            : `${describeItem(item)} is an array of handlers behind a name. Write the handlers out in the call.`,
          DOCS.middleware,
        ),
      )
    }
  }

  const todo = (item: Item, what: 'route' | 'middleware' | 'fallback' | 'error', label: string): void => {
    const c = item.classified
    const native = c.kind === 'package' ? NATIVE_EQUIVALENT[c.name] : undefined
    if (what === 'route') {
      report(
        'todo',
        'PORT_HANDLER',
        item.node,
        `${label}: Express-style handler behind the shim. Port it to a native (ctx) handler.`,
        DOCS.handlers,
      )
    } else if (what === 'error') {
      report(
        'todo',
        'PORT_ERROR_HANDLER',
        item.node,
        'Express error middleware, run from app.onError by the bridge. Port it to app.onError((err, ctx) => ...).',
        DOCS.errors,
      )
    } else if (what === 'fallback') {
      report(
        'todo',
        'PORT_FALLBACK',
        item.node,
        `${describeItem(item)} runs when no route answered. Port it to app.onError with IngeniumNotFoundError.`,
        DOCS.notFound,
      )
    } else if (c.kind === 'builtin' && c.name === 'static') {
      report(
        'todo',
        'PORT_STATIC',
        item.node,
        'express.static() runs through the shim. Native: ingenium.static() (needs `prefix` under a mount path).',
        DOCS.static,
      )
    } else if (c.kind === 'builtin') {
      report(
        'todo',
        'PORT_BODY_PARSER',
        item.node,
        `express.${c.name}() runs through the shim so that req.body exists. Remove it once the handlers read ctx.body.`,
        DOCS.body,
      )
    } else if (c.kind === 'package') {
      report(
        'todo',
        'PORT_MIDDLEWARE',
        item.node,
        native === undefined
          ? `${c.name} runs through the shim.`
          : `${c.name} runs through the shim. Native: ${native}.`,
        DOCS.compat,
      )
    } else {
      report(
        'todo',
        'PORT_MIDDLEWARE',
        item.node,
        `${label}: Express-style middleware behind the shim. Port it to (ctx, next).`,
        DOCS.middleware,
      )
    }
  }

  // ───── One binding at a time ─────────────────────────────────────────────

  const byBinding = new Map<FrameworkBinding, Entry[]>()
  for (const reg of registrations) {
    const list = byBinding.get(reg.binding) ?? []
    list.push(toEntry(reg))
    byBinding.set(reg.binding, list)
  }

  /** Does a router run middleware of its own? Then mounting it widens what that middleware covers. */
  const routerHasMiddleware = (from: ModuleInfo, binding: FrameworkBinding, depth = 0): boolean => {
    if (depth > 4) return true
    const other = from === module ? undefined : planRegistrations(from)
    const entries = from === module ? (byBinding.get(binding) ?? []) : (other?.get(binding) ?? [])
    return entries.some(
      (entry) =>
        entry.type === 'use' &&
        entry.items.some((item) =>
          item.classified.kind === 'router'
            ? routerHasMiddleware(item.classified.module, item.classified.binding, depth + 1)
            : true,
        ),
    )
  }
  /** The registrations of another file, read with a throwaway plan of that file. */
  const foreign = new Map<ModuleInfo, Map<FrameworkBinding, Entry[]>>()
  const planRegistrations = (other: ModuleInfo): Map<FrameworkBinding, Entry[]> => {
    let known = foreign.get(other)
    if (known === undefined) {
      known = registrationsOfModule(project, other)
      foreign.set(other, known)
    }
    return known
  }

  for (const [binding, entries] of byBinding) {
    if (!module.bindings.includes(binding)) continue
    const rows: TableEntry[] = []
    for (const entry of entries) {
      const line = lineOf(module, entry.reg.call)
      if (entry.type === 'route' && entry.path !== undefined)
        rows.push({ kind: 'route', path: entry.path, line })
      if (entry.type !== 'use' || (entry.pathNode !== undefined && entry.path === undefined)) continue
      for (const item of entry.items) {
        const c = item.classified
        if (c.kind === 'router')
          rows.push({ kind: 'mount', path: entry.path ?? '/', line, module: c.module, binding: c.binding })
      }
    }
    plan.table.set(binding, rows)
  }

  for (const [binding, entries] of byBinding) {
    const local = module.bindings.includes(binding)
    const convert = binding.framework === 'express' && binding.blocker === undefined
    if (binding.framework === 'express' && binding.blocker !== undefined) continue

    const onRouter = binding.kind === 'router'
    // Where each argument of each use() sits among the routes, in the order
    // the calls run. `app.use('/api', api, notFound)` is three steps, not one.
    type Phase =
      /** No route or router it could come after: it runs before the routes in both frameworks. */
      | 'before'
      /** After routes, and nothing after it can answer a request: Express only reaches it when no route did. */
      | 'after'
      /** After some routes and before something else that answers: Ingenium has no place for it. */
      | 'between'
    const phaseOf = new Map<Item, Phase>()
    /** Error middleware with nothing but error middleware after it. */
    const lastInLine = new Map<Item, boolean>()
    /** A router mounted where earlier routes or routers share its path. */
    const mountedLate = new Map<Item, boolean>()
    {
      interface Step {
        kind: 'route' | 'mount' | 'middleware' | 'error'
        /** `undefined`: the path could not be read, so it may be anywhere. */
        path: string | undefined
        item: Item | undefined
      }
      const steps: Step[] = []
      for (const entry of entries) {
        if (entry.type === 'route') steps.push({ kind: 'route', path: entry.path, item: undefined })
        if (entry.type !== 'use') continue
        const path = entry.pathNode === undefined ? '' : entry.path
        for (const item of entry.items) {
          const c = item.classified
          // A router that stays Express is still something that answers requests.
          const kind =
            c.kind === 'router' || c.kind === 'blocked' ? 'mount' : isErrorItem(item) ? 'error' : 'middleware'
          steps.push({ kind, path, item })
        }
      }
      const overlapsEarlier = (position: number, prefix: string | undefined): boolean =>
        prefix === undefined ||
        steps.slice(0, position).some((step) => {
          if (step.kind === 'route') return routeUnder(step.path, prefix)
          return step.kind === 'mount' && mountsOverlap(step.path, prefix)
        })
      // From the end: a middleware may only wait for "no route answered" when
      // everything after it waits for the same thing, or is error middleware.
      let onlyFallbacksAfter = true
      let onlyErrorsAfter = true
      for (let position = steps.length - 1; position >= 0; position--) {
        const step = steps[position]!
        if (step.kind === 'error') {
          lastInLine.set(step.item!, onlyErrorsAfter)
          continue
        }
        onlyErrorsAfter = false
        if (step.kind === 'middleware') {
          const phase: Phase = !overlapsEarlier(position, step.path)
            ? 'before'
            : onlyFallbacksAfter
              ? 'after'
              : 'between'
          phaseOf.set(step.item!, phase)
          if (phase !== 'after') onlyFallbacksAfter = false
          continue
        }
        if (step.kind === 'mount') mountedLate.set(step.item!, overlapsEarlier(position, step.path))
        onlyFallbacksAfter = false
      }
    }

    /**
     * A registration under a path that is not a plain string cannot be left
     * on a converted app the way other code can. Ingenium reads `*`, a
     * pattern or an array as text that no request matches, so the functions
     * registered there would never run, without an error: a guard written as
     * `app.get('/admin/*', requireAuth)` would be gone. The app stays Express.
     */
    const pinForPath = (at: TS.Node, what: string): void => {
      if (!convert) return
      plan.pins.push({
        binding,
        reason: `${what} at ${module.rel}:${lineOf(module, at)} has a path that is not a plain string (a wildcard, a pattern, an array, a regular expression, a param in a use() path, or a value the tool cannot read). Express, Ingenium and the two major versions of Express each read these differently, and on Ingenium the functions registered there would silently never run. Write the path out as plain strings and run again`,
      })
    }

    entries.forEach((entry) => {
      const { reg } = entry
      const call = reg.call
      const callee = call.expression as TS.PropertyAccessExpression
      const receiver = source(callee.expression)

      // An app that is already Ingenium: only what still looks like Express is of interest.
      if (!convert) {
        const leftovers = entry.items.filter(
          (item) =>
            (item.classified.kind === 'function' && looksLikeExpress(ts, item.classified.fn)) ||
            item.classified.kind === 'builtin' ||
            (item.classified.kind === 'package' &&
              (VERIFIED_MIDDLEWARE.has(item.classified.name) ||
                item.classified.name in UNSUPPORTED_MIDDLEWARE)),
        )
        const expressOnly = [
          'set',
          'enable',
          'disable',
          'enabled',
          'disabled',
          'engine',
          'param',
          'all',
          'del',
        ].includes(reg.method)
        if (reg.method === 'listen') {
          // The one leftover that fails without a sound: Ingenium takes the
          // second argument for a host name and never calls it.
          const last = call.arguments[call.arguments.length - 1]
          const value = last === undefined ? undefined : unwrap(ts, last)
          const callback =
            call.arguments.length > 1 &&
            value !== undefined &&
            (isFunctionNode(ts, value) || (ts.isIdentifier(value) && module.functions.has(value.text)))
          if (callback) {
            report(
              'blocker',
              'LISTEN_RESULT_USED',
              call,
              `${receiver}.listen() is given a callback. Ingenium does not call it: listen() returns a promise of { port, host, close }. Use ${receiver}.listen(port).then(...).`,
              DOCS.shutdown,
            )
          }
          return
        }
        if (leftovers.length === 0 && !expressOnly) return
        // Say why it was left, when the reason is in the handler itself.
        const problems: Finding[] = []
        leftovers.forEach((item, i) => {
          const role: HandlerRole =
            entry.type !== 'route' ? 'middleware' : i === leftovers.length - 1 ? 'terminal' : 'inline'
          judge(item, isErrorItem(item) ? 'error' : role, binding.kind === 'router', problems, [])
        })
        plan.findings.push(...problems)
        if (problems.length === 0) {
          report(
            'blocker',
            'LEFT_UNCONVERTED',
            leftovers[0]?.node ?? call,
            `${receiver}.${reg.method}() is still Express code on an Ingenium ${binding.kind}. An earlier run left it for a reason that still holds (see the migration guide); port it by hand.`,
            DOCS.migrate,
          )
        }
        return
      }

      // Anything but listen() on an app from another file blocks the app as a whole (survey.ts).
      if (!local && reg.method !== 'listen') return

      if (entry.type === 'use') return planUse(entry)
      if (entry.type === 'route') return planRoute(entry)
      return planOther(entry)
    })

    function planUse(entry: Entry): void {
      const { reg, items } = entry
      const call = reg.call
      const callee = call.expression as TS.PropertyAccessExpression
      const receiver = source(callee.expression)
      const problems: Finding[] = []
      const notes: Finding[] = []
      const block = (code: string, node: TS.Node, message: string, doc: string = DOCS.middleware): void => {
        problems.push(find('blocker', code, node, message, doc))
      }

      if (items.length === 0)
        block('USE_SHAPE', call, `${receiver}.use() has no middleware argument the tool can read.`)
      if (entry.pathNode !== undefined && entry.path === undefined) {
        pinForPath(entry.pathNode, `${receiver}.use()`)
      } else if (entry.path !== undefined && !PLAIN_MOUNT_PATH.test(entry.path)) {
        // Ingenium mounts a router under a param path and passes the params
        // on. For middleware the bridge would have to strip a prefix it cannot
        // spell, and patterns mean different things to the two routers.
        const paramsOnly = PLAIN_ROUTE_PATH.test(entry.path)
        if (!paramsOnly || !items.every(isRouterItem)) {
          pinForPath(entry.pathNode!, `${receiver}.use()`)
        }
      }
      const paramPath = entry.path !== undefined && entry.path.includes(':')
      const hasPath = entry.pathNode !== undefined
      const prefix = entry.path ?? ''
      const pathText = entry.pathNode === undefined ? q('/') : source(entry.pathNode)

      const decisions: UseDecision[] = []
      for (const item of items) {
        const c = item.classified
        const unread =
          c.kind === 'spread' ||
          c.kind === 'array' ||
          c.kind === 'opaque' ||
          c.kind === 'blocked' ||
          (c.kind === 'package' &&
            !VERIFIED_MIDDLEWARE.has(c.name) &&
            UNSUPPORTED_MIDDLEWARE[c.name] === undefined)
        if (unread && convert) {
          const what =
            c.kind === 'spread' || c.kind === 'array'
              ? `${describeItem(item)}, a list whose length is only known when the code runs`
              : c.kind === 'blocked'
                ? `${describeItem(item)}, which stays Express (${c.reason})`
                : c.kind === 'package'
                  ? `${c.name}, a package that is not in the support table of Express middleware`
                  : c.kind === 'opaque'
                    ? `${describeItem(item)} (${c.why})`
                    : describeItem(item)
          plan.pins.push({
            binding,
            reason: `${receiver}.use() at ${module.rel}:${lineOf(module, item.node)} is given ${what}. The tool cannot read what is behind it. It may be an Express router, which would run its own middleware and handlers against an Ingenium context. If it is a plain (req, res, next) function that you have checked, wrap it yourself with expressCompat() and run again`,
          })
        }
        if (c.kind === 'spread' || c.kind === 'array') {
          noteThirdParty(item, problems, notes)
          decisions.push('keep')
          continue
        }
        if (c.kind === 'wrapped') {
          decisions.push('keep')
          continue
        }
        if (c.kind === 'blocked') {
          block(
            'MOUNT_UNCONVERTED',
            item.node,
            `${describeItem(item)} cannot be mounted: ${c.reason}.`,
            DOCS.routers,
          )
          decisions.push('keep')
          continue
        }
        if (c.kind === 'router') {
          if (routerHasMiddleware(c.module, c.binding) && mountedLate.get(item) === true) {
            // Middleware that runs for more requests than before is not safe
            // either: it may be one that grants something (a CORS header, a
            // req.user for a webhook) and was meant for the router's own
            // routes only.
            plan.pins.push({
              binding,
              reason: `router ${describeItem(item)} has middleware of its own and is mounted at ${module.rel}:${lineOf(module, item.node)}, after routes or routers under the same path. In Express that middleware runs only for requests the earlier ones did not answer; in Ingenium it would run for every request below ${prefix === '' ? '/' : prefix}, the earlier routes included. Mount the router before them, or move its middleware onto its routes, and run again`,
            })
          }
          if (paramPath && !c.binding.mergeParams) {
            notes.push(
              find(
                'difference',
                'MERGE_PARAMS',
                item.node,
                `Router ${describeItem(item)} is mounted under "${entry.path}" without mergeParams. Express hides the params of the mount path from its handlers (req.params has only the router's own); Ingenium passes them all.`,
                DOCS.routers,
              ),
            )
          }
          decisions.push(hasPath ? 'keep' : 'mountRoot')
          continue
        }
        if (isErrorItem(item)) {
          if (onRouter)
            block(
              'ROUTER_ERROR_MIDDLEWARE',
              item.node,
              'Error middleware on a router: Ingenium has one error handler, on the app. Move it to the app.',
              DOCS.errors,
            )
          else if (hasPath)
            block(
              'ERROR_MIDDLEWARE_PATH',
              item.node,
              'Error middleware under a path has no Ingenium counterpart.',
              DOCS.errors,
            )
          else if (lastInLine.get(item) !== true) {
            block(
              'ERROR_MIDDLEWARE_POSITION',
              item.node,
              'Error middleware with routes or middleware registered after it: Express would not send their errors here, app.onError would. Move it to the end.',
              DOCS.errors,
            )
          }
          judge(item, 'error', false, problems, notes)
          decisions.push('error')
          continue
        }

        // Plain middleware. Where it sits among the routes decides what it becomes.
        const phase = phaseOf.get(item) ?? 'between'
        if (phase === 'between') {
          block(
            'MIDDLEWARE_AFTER_ROUTES',
            item.node,
            `${describeItem(item)} is registered after some routes and before other routes, routers or middleware. Express runs it for what comes after it only. Ingenium runs app.use() middleware before every route, and what is registered "after the routes" only when no route answered, so neither keeps both halves. Move it above the routes it should not cover, or pass it to the routes that need it.`,
          )
        } else if (phase === 'after' && onRouter) {
          block(
            'MIDDLEWARE_AFTER_ROUTES',
            item.node,
            `${describeItem(item)} is registered after the routes of a router. On Ingenium it would run before them. Only the app can have "no route answered" handlers.`,
          )
        }
        const bridged = judge(item, 'middleware', onRouter, problems, notes)
        noteThirdParty(item, problems, notes)
        if (onRouter && c.kind !== 'function' && readsRequestPath(c)) {
          block(
            'ROUTER_MOUNTED_MIDDLEWARE',
            item.node,
            `${describeItem(item)} inside a router: Express hands it the path below the router's mount point, the bridge cannot. Register it on the app (with the full path), or use ingenium.static({ prefix }).`,
            DOCS.static,
          )
        }

        if (phase === 'after') decisions.push('fallback')
        else if (!hasPath) decisions.push(bridged ? 'handler' : 'compat')
        else if (!onRouter) decisions.push('mount')
        else if (c.kind === 'function') decisions.push(bridged ? 'handler' : 'compat')
        else {
          block(
            'ROUTER_MOUNTED_MIDDLEWARE',
            item.node,
            `${describeItem(item)} under a path inside a router: Express would strip the mount path of the router and this path from req.url, which the bridge cannot do from here. Register it on the app, or port it.`,
          )
          decisions.push('keep')
        }
      }

      const statementLevel = decisions.some((d) => d === 'fallback' || d === 'error')
      const statement =
        call.parent !== undefined && ts.isExpressionStatement(call.parent) ? call.parent : undefined
      const direct = !reg.viaChain && ts.isIdentifier(unwrap(ts, callee.expression))
      if ((statementLevel || items.length > 1) && (statement === undefined || !direct)) {
        block(
          'USE_SHAPE',
          call,
          `${receiver}.use(): this call is part of a larger expression; the tool only splits or moves a call that is a statement of its own.`,
        )
      }
      if (items.length > 1) {
        const between = text.slice(
          call.arguments[0]!.getStart(module.sf),
          call.arguments[call.arguments.length - 1]!.getStart(module.sf),
        )
        const withoutArgs = call.arguments.reduce((rest, arg) => rest.replace(source(arg), ''), between)
        if (/\/\/|\/\*/.test(withoutArgs))
          block(
            'USE_SHAPE',
            call,
            `${receiver}.use() takes several handlers with comments between them; split it by hand so the comments are kept.`,
          )
      }

      if (problems.length > 0) {
        plan.findings.push(...problems)
        return
      }
      plan.findings.push(...notes)

      const wrapText = (decision: UseDecision, inner: string): string => {
        switch (decision) {
          case 'keep':
            return `${receiver}.use(${pathText}, ${inner})`
          case 'mountRoot':
            return `${receiver}.use(${q('/')}, ${inner})`
          case 'compat':
            return `${receiver}.use(${hasPath ? `${pathText}, ` : ''}${NAMES.compat}(${inner}))`
          case 'handler':
            return `${receiver}.use(${hasPath ? `${pathText}, ` : ''}${NAMES.bridge}.handler(${inner}))`
          case 'mount':
            return `${receiver}.use(${pathText}, ${NAMES.bridge}.mount(${pathText}, ${inner}))`
          case 'fallback':
            return `${NAMES.bridge}.fallback(${receiver}, ${hasPath ? `${pathText}, ` : ''}${inner})`
          case 'error':
            return `${NAMES.bridge}.onError(${receiver}, ${inner})`
        }
      }

      decisions.forEach((decision, i) => {
        const item = items[i]!
        if (decision === 'compat') plan.needs.compat = true
        else if (decision !== 'keep' && decision !== 'mountRoot') plan.needs.bridge = true
        if (decision === 'fallback') {
          plan.counts.fallbacks++
          plan.facts.hasFallback = true
          const c = item.classified
          if (!hasPath && c.kind === 'function' && c.fn.parameters.length < 3) plan.hasCatchAll = true
          todo(item, 'fallback', describeItem(item))
        } else if (decision === 'error') {
          plan.counts.errorHandlers++
          plan.facts.hasErrorHandler = true
          todo(item, 'error', describeItem(item))
        } else if (decision === 'compat' || decision === 'handler' || decision === 'mount') {
          plan.counts.middleware++
          todo(item, 'middleware', describeItem(item))
        }
      })

      if (items.length > 1) {
        const semicolon = source(statement!).trimEnd().endsWith(';') ? ';' : ''
        const lineStart = text.lastIndexOf('\n', statement!.getStart(module.sf) - 1) + 1
        const indent = /^[ \t]*/.exec(text.slice(lineStart))![0]
        const lines = decisions.map((decision, i) => wrapText(decision, source(items[i]!.node)) + semicolon)
        // One statement becomes several. As the unbraced body of an `if`, an
        // `else` or a loop, only the first would stay inside: they get a block.
        const text2 = inStatementList(statement!)
          ? lines.join(module.eol + indent)
          : `{${module.eol}${lines.map((line) => `${indent}  ${line}${module.eol}`).join('')}${indent}}`
        replace(statement!.getStart(module.sf), statement!.end, text2)
        return
      }

      const item = items[0]!
      const decision = decisions[0]!
      const start = item.node.getStart(module.sf)
      switch (decision) {
        case 'keep':
          break
        case 'mountRoot':
          insert(start, `${q('/')}, `)
          break
        case 'compat':
          insert(start, `${NAMES.compat}(`)
          insert(item.node.end, ')')
          break
        case 'handler':
          insert(start, `${NAMES.bridge}.handler(`)
          insert(item.node.end, ')')
          break
        case 'mount':
          insert(
            start,
            hasPath ? `${NAMES.bridge}.mount(${pathText}, ` : `${q('/')}, ${NAMES.bridge}.mount(${q('/')}, `,
          )
          insert(item.node.end, ')')
          break
        case 'fallback':
        case 'error':
          replace(
            callee.getStart(module.sf),
            callee.end,
            `${NAMES.bridge}.${decision === 'error' ? 'onError' : 'fallback'}`,
          )
          insert(call.arguments[0]!.getStart(module.sf), `${receiver}, `)
          break
      }
    }

    function planRoute(entry: Entry): void {
      const { reg, items } = entry
      const call = reg.call
      const callee = call.expression as TS.PropertyAccessExpression
      const receiver = source(callee.expression)
      const problems: Finding[] = []
      const notes: Finding[] = []
      const block = (code: string, node: TS.Node, message: string, doc: string = DOCS.handlers): void => {
        problems.push(find('blocker', code, node, message, doc))
      }
      const method = reg.method

      const chainUsesAll =
        reg.inRoute &&
        entries.some(
          (other) => other.reg.inRoute && other.reg.routePath === reg.routePath && other.reg.method === 'all',
        )
      if (chainUsesAll && method !== 'all') {
        // Converting the verbs and leaving `.all(auth)` would register the
        // verbs without it: the last registration wins on Ingenium.
        block(
          'ROUTE_ALL',
          call,
          `This route() chain also calls .all(), which cannot be converted, so none of the chain is.`,
          DOCS.gotchas,
        )
      }
      if (method === 'all') {
        block(
          'ROUTE_ALL',
          call,
          `${receiver}.all(): Ingenium has no route for every method. Register the methods you serve, or use a middleware.`,
          DOCS.gotchas,
        )
      } else if (method === 'del') {
        block('ROUTE_METHOD', call, `${receiver}.del() is the Express 3 name of delete().`)
      }
      if (entry.pathNode === undefined || entry.path === undefined) {
        pinForPath(entry.pathNode ?? call, `${receiver}.${method}()`)
      } else if (!PLAIN_ROUTE_PATH.test(entry.path)) {
        pinForPath(entry.pathNode, `${receiver}.${method}()`)
      }
      if (items.length === 0) block('ROUTE_SHAPE', call, 'The route has no handler the tool can read.')

      const bridgedItems = new Map<Item, boolean>()
      items.forEach((item, i) => {
        const c = item.classified
        const last = i === items.length - 1
        if (c.kind === 'wrapped') return
        if (c.kind === 'router' || c.kind === 'blocked') {
          block('ROUTE_SHAPE', item.node, `${describeItem(item)} is a router or an app, not a handler.`)
        } else if (isErrorItem(item)) {
          block(
            'ROUTE_ERROR_HANDLER',
            item.node,
            'Error middleware inside a route has no Ingenium counterpart. Catch the error in the handler, or use app.onError.',
            DOCS.errors,
          )
        } else {
          bridgedItems.set(item, judge(item, last ? 'terminal' : 'inline', onRouter, problems, notes))
          if (c.kind !== 'function') noteThirdParty(item, problems, notes)
        }
      })

      // Decided for the whole app, across files and routers (survey.ts).
      const verdict = project.routeBlocks.get(call)
      if (verdict !== undefined) block(verdict.code, call, verdict.message, verdict.doc)

      if (problems.length > 0) {
        plan.findings.push(...problems)
        return
      }
      plan.findings.push(...notes)

      const label = `${method.toUpperCase()} ${entry.path!}`
      // Ingenium takes the handlers as separate arguments, not as an array.
      for (const arg of reg.inRoute ? call.arguments : call.arguments.slice(1)) {
        const value = unwrap(ts, arg)
        if (!ts.isArrayLiteralExpression(value) || value.elements.length === 0) continue
        const first = value.elements[0]!
        const lastElement = value.elements[value.elements.length - 1]!
        replace(arg.getStart(module.sf), first.getStart(module.sf), '')
        replace(lastElement.end, arg.end, '')
      }
      let wrappedAny = false
      for (const item of items) {
        if (item.classified.kind === 'wrapped') continue
        const bridged = bridgedItems.get(item) === true
        insert(item.node.getStart(module.sf), bridged ? `${NAMES.bridge}.handler(` : `${NAMES.compat}(`)
        insert(item.node.end, ')')
        if (bridged) plan.needs.bridge = true
        else plan.needs.compat = true
        wrappedAny = true
      }
      if (wrappedAny) {
        plan.counts.routes++
        todo(items[items.length - 1]!, 'route', label)
      }
    }

    function planOther(entry: Entry): void {
      const { reg } = entry
      const call = reg.call
      const callee = call.expression as TS.PropertyAccessExpression
      const receiver = source(callee.expression)
      const args = call.arguments
      const method = reg.method
      const statement =
        call.parent !== undefined && ts.isExpressionStatement(call.parent) ? call.parent : undefined
      const name =
        args[0] !== undefined && ts.isStringLiteralLike(args[0]) ? args[0].text.toLowerCase() : undefined

      if (method === 'route') return
      if (method === 'listen') return planListen(entry)

      if (method === 'set' || method === 'enable' || method === 'disable') {
        const off = method === 'disable' || (method === 'set' && args[1]?.kind === ts.SyntaxKind.FalseKeyword)
        if (off && (name === 'x-powered-by' || name === 'etag') && statement !== undefined && !reg.viaChain) {
          // Ingenium sends neither header, so the setting has nothing left to switch off.
          if (inStatementList(statement)) {
            removeStatement(statement)
          } else {
            // The whole body of an `if` or a loop without braces: taking it
            // out would hand the statement after it to that `if`. An empty
            // block keeps the shape.
            replace(statement.getStart(module.sf), statement.end, '{}')
          }
          // Only when it is switched off for certain is there no difference to report.
          const container = statement.parent
          const unconditional =
            ts.isSourceFile(container) ||
            (ts.isBlock(container) && container.parent !== undefined && ts.isFunctionLike(container.parent))
          if (unconditional && name === 'etag') plan.facts.etagOff = true
          else if (unconditional) plan.facts.poweredByOff = true
          return
        }
        report(
          'blocker',
          'APP_SETTING',
          call,
          name === 'trust proxy'
            ? `${receiver}.${method}('trust proxy'): Ingenium takes this as ingenium({ trustProxy }). The values are not the same; set it by hand.`
            : `${receiver}.${method}(${name === undefined ? '...' : `'${name}'`}): Ingenium apps have no settings table. Left as it is; it throws at startup until removed.`,
          DOCS.app,
        )
        return
      }
      if (method === 'get' && binding.kind === 'app') {
        report(
          'blocker',
          'APP_SETTING',
          call,
          `${receiver}.get(${name === undefined ? '...' : `'${name}'`}) reads an Express setting. Ingenium apps have no settings table.`,
          DOCS.app,
        )
        return
      }
      report(
        'blocker',
        'APP_MEMBER',
        call,
        `${receiver}.${method}() has no Ingenium counterpart. Left as it is; it throws until ported.`,
        method === 'param' ? DOCS.params : DOCS.app,
      )
    }

    function planListen(entry: Entry): void {
      const { reg } = entry
      const call = reg.call
      const callee = call.expression as TS.PropertyAccessExpression
      const receiver = source(callee.expression)
      if (binding.kind !== 'app') return
      const args = [...call.arguments]
      const block = (code: string, message: string): void =>
        report('blocker', code, call, message, DOCS.shutdown)

      // `await app.listen(port)` awaits nothing in Express and the listening
      // server in Ingenium: the statement means the same in both.
      const site =
        call.parent !== undefined && ts.isAwaitExpression(call.parent) ? call.parent.parent : call.parent
      if (site === undefined || !ts.isExpressionStatement(site) || reg.viaChain) {
        block(
          'LISTEN_RESULT_USED',
          `The result of ${receiver}.listen() is used. Express returns an http.Server at once; Ingenium returns a promise of { port, host, close }, and ignores a callback. Left as it is.`,
        )
        return
      }
      const last = args[args.length - 1]
      const lastValue = last === undefined ? undefined : unwrap(ts, last)
      const callback =
        lastValue !== undefined &&
        (isFunctionNode(ts, lastValue) ||
          (ts.isIdentifier(lastValue) && module.functions.has(lastValue.text)))
          ? last
          : undefined
      const rest = callback === undefined ? args : args.slice(0, -1)
      const port = rest[0] === undefined ? undefined : unwrap(ts, rest[0])
      const host = rest[1] === undefined ? undefined : unwrap(ts, rest[1])
      if (
        rest.length === 0 ||
        rest.length > 2 ||
        port === undefined ||
        ts.isObjectLiteralExpression(port) ||
        (ts.isStringLiteralLike(port) && !/^\d+$/.test(port.text)) ||
        (host !== undefined && (ts.isNumericLiteral(host) || isFunctionNode(ts, host)))
      ) {
        block(
          'LISTEN_ARGS',
          `${receiver}.listen(): Ingenium takes (port, host?). A missing port, a socket path, a backlog or an options object needs a manual change.`,
        )
        return
      }
      if (host === undefined) {
        report(
          'difference',
          'LISTEN_HOST',
          call,
          `${receiver}.listen() names no host. Express then listens on every interface; Ingenium listens on 127.0.0.1 only, so other machines (and the port mapping of a container) no longer reach the app. To keep serving them, pass the host: ${receiver}.listen(port, '0.0.0.0'), or '::' for IPv6 as well.`,
          DOCS.shutdown,
        )
      }
      if (callback === undefined) return

      const value = unwrap(ts, callback)
      if (ts.isFunctionExpression(value) && usesThis(ts, value)) {
        block(
          'LISTEN_CALLBACK',
          `The callback of ${receiver}.listen() uses "this" (the http.Server). Ingenium resolves with { port, host, close } instead.`,
        )
        return
      }
      // `.then()` would pass the listening server as the first argument, where
      // Express passes nothing. A callback that declares one must not get it.
      const takesNothing = isFunctionNode(ts, value) && value.parameters.length === 0
      const then = takesNothing
        ? source(callback)
        : ts.isIdentifier(value)
          ? `() => ${value.text}()`
          : `() => (${source(callback)})()`
      replace(rest[rest.length - 1]!.end, call.end, `).then(${then})`)
    }

    function removeStatement(statement: TS.Statement): void {
      const start = statement.getStart(module.sf)
      const lineStart = text.lastIndexOf('\n', start - 1) + 1
      const newline = text.indexOf('\n', statement.end)
      const lineEnd = newline === -1 ? text.length : newline + 1
      const alone =
        text.slice(lineStart, start).trim() === '' && text.slice(statement.end, lineEnd).trim() === ''
      if (!alone) {
        replace(start, statement.end, '')
        return
      }
      removedLines.push({ start: lineStart, end: lineEnd })
    }

    // The app or router itself.
    if (convert && local) {
      const creation = binding.creation
      const replacement = binding.kind === 'app' ? `${NAMES.ingenium}()` : `${NAMES.ingenium}.Router()`
      replace(creation.getStart(module.sf), creation.end, replacement)
      // `const app: Express = ...` would no longer type-check; the inferred type is the right one.
      const declared = binding.declaration
      if (declared?.type !== undefined) replace(declared.name.end, declared.type.end, '')
      plan.needs.ingenium = true
      plan.counts.bindings++
      if (binding.kind === 'app') plan.facts.convertedApp = true
    }
  }

  // Bindings that are created but never registered on still have to change.
  for (const binding of module.bindings) {
    if (binding.framework !== 'express') continue
    if (binding.blocker !== undefined) {
      report(
        'blocker',
        'CREATION',
        binding.creation,
        `${binding.name}: ${binding.blocker}. This ${binding.kind} and everything registered on it stays Express code.`,
        binding.kind === 'app' ? DOCS.app : DOCS.routers,
      )
      continue
    }
    if (byBinding.has(binding)) continue
    const creation = binding.creation
    replace(
      creation.getStart(module.sf),
      creation.end,
      binding.kind === 'app' ? `${NAMES.ingenium}()` : `${NAMES.ingenium}.Router()`,
    )
    if (binding.declaration?.type !== undefined)
      replace(binding.declaration.name.end, binding.declaration.type.end, '')
    plan.needs.ingenium = true
    plan.counts.bindings++
    if (binding.kind === 'app') plan.facts.convertedApp = true
  }

  flushRemovedLines()
  planEscapes()
  planImports()
  return plan

  /** Other things done with an app or router that the rewrite does not cover. */
  function planEscapes(): void {
    const visit = (node: TS.Node): void => {
      if (ts.isIdentifier(node) && isValueReference(ts, node)) {
        const owner = bindingAt(module, node)
        if (
          owner !== undefined &&
          owner.binding.framework === 'express' &&
          owner.binding.blocker === undefined
        ) {
          escapeOf(node, owner.binding)
        }
      }
      ts.forEachChild(node, visit)
    }
    visit(module.sf)
  }

  function escapeOf(id: TS.Identifier, binding: FrameworkBinding): void {
    const parent = id.parent
    if (ts.isPropertyAccessExpression(parent)) {
      const isCall = ts.isCallExpression(parent.parent) && parent.parent.expression === parent
      if (isCall) return // every method call is a registration, handled above
      report(
        'blocker',
        'APP_MEMBER',
        parent,
        `${id.text}.${parent.name.text} has no Ingenium counterpart. Left as it is.`,
        DOCS.app,
      )
      return
    }
    if (ts.isCallExpression(parent) && parent.arguments.includes(id)) {
      if (registrationOf(parent) !== undefined) return // mounted with use()
      const target = source(parent.expression).slice(0, 40)
      if (binding.kind === 'app') {
        report(
          'blocker',
          'APP_ESCAPES',
          parent,
          `${id.text} is passed to ${target}(). An Ingenium app is not a (req, res) function, so http.createServer(app), supertest(app) and the like no longer work. Use app.listen(), or app.inject() in tests.`,
          DOCS.app,
        )
      } else {
        report(
          'review',
          'ROUTER_ESCAPES',
          parent,
          `${id.text} is passed to ${target}(); routes added to it there were not converted.`,
          DOCS.routers,
        )
      }
      return
    }
    // Exporting, returning and assigning the creation are all fine.
    if (ts.isExportAssignment(parent) || ts.isExportSpecifier(parent) || ts.isReturnStatement(parent)) return
    if (ts.isShorthandPropertyAssignment(parent) || ts.isPropertyAssignment(parent)) return
    if (ts.isBinaryExpression(parent) && parent.operatorToken.kind === ts.SyntaxKind.EqualsToken) return
    if (ts.isTypeQueryNode(parent)) return
    if (binding.kind === 'app') {
      report(
        'blocker',
        'APP_ESCAPES',
        id,
        `${id.text} is used as a value here; whatever receives it gets an Ingenium app, not an Express one.`,
        DOCS.app,
      )
    }
  }

  /** Adds the imports the rewritten code refers to, next to the Express import and in its style. */
  function planImports(): void {
    if (!plan.needs.ingenium && !plan.needs.compat && !plan.needs.bridge) return
    const wanted: {
      name: string
      line: (style: 'esm' | 'cjs', keyword: string) => string
      from: string
      imported: string
    }[] = []
    if (plan.needs.ingenium) {
      wanted.push({
        name: NAMES.ingenium,
        from: 'ingenium',
        imported: NAMES.ingenium,
        line: (style, keyword) =>
          style === 'esm'
            ? `import { ${NAMES.ingenium} } from ${q('ingenium')}`
            : `${keyword} { ${NAMES.ingenium} } = require(${q('ingenium')})`,
      })
    }
    if (plan.needs.compat) {
      wanted.push({
        name: NAMES.compat,
        from: 'ingenium-compat',
        imported: NAMES.compat,
        line: (style, keyword) =>
          style === 'esm'
            ? `import { ${NAMES.compat} } from ${q('ingenium-compat')}`
            : `${keyword} { ${NAMES.compat} } = require(${q('ingenium-compat')})`,
      })
    }
    if (plan.needs.bridge) {
      wanted.push({
        name: NAMES.bridge,
        from: BRIDGE_SPECIFIER,
        imported: '*',
        // The ESM form is finished once the flavor of the bridge is known: a
        // CommonJS bridge has to be imported as a default.
        line: (style, keyword) =>
          style === 'esm'
            ? `import * as ${NAMES.bridge} from ${q(BRIDGE_SPECIFIER)}`
            : `${keyword} ${NAMES.bridge} = require(${q(BRIDGE_SPECIFIER)})`,
      })
    }

    const missing = wanted.filter((want) => {
      const existing = module.imports.get(want.name)
      if (existing === undefined) return true
      const sameSource =
        want.from === BRIDGE_SPECIFIER ? existing.source.startsWith('.') : existing.source === want.from
      return !sameSource
    })
    if (missing.length === 0) return

    const statement = expressImport?.statement
    const semicolon = statement !== undefined && source(statement).trimEnd().endsWith(';') ? ';' : ''
    const keyword = statement !== undefined && /^\s*var\b/.test(source(statement)) ? 'var' : 'const'
    const lines = missing.map((want) => want.line(plan.importStyle, keyword) + semicolon)
    if (statement !== undefined) {
      insert(statement.end, lines.map((line) => module.eol + line).join(''))
      return
    }
    // No import statement to sit next to (`require('express')()` in place):
    // the top of the file, below a shebang and any directives.
    let at = 0
    for (const first of module.sf.statements) {
      if (ts.isExpressionStatement(first) && ts.isStringLiteralLike(first.expression)) {
        at = first.end
        continue
      }
      break
    }
    if (at === 0) {
      const shebang = /^#![^\n]*\n/.exec(text)
      const head = shebang === null ? 0 : shebang[0].length
      insert(head, lines.map((line) => line + module.eol).join(''))
    } else {
      insert(at, lines.map((line) => module.eol + line).join(''))
    }
  }
}

/**
 * Is the statement one of a list, so that it can be removed or become several
 * without changing what the statements around it belong to? The body of an
 * `if`, `else`, `for` or `while` written without braces is not.
 */
function isListOfStatements(ts: TypeScript, parent: TS.Node | undefined): boolean {
  return (
    parent !== undefined &&
    (ts.isSourceFile(parent) ||
      ts.isBlock(parent) ||
      ts.isModuleBlock(parent) ||
      ts.isCaseClause(parent) ||
      ts.isDefaultClause(parent))
  )
}

function usesThis(ts: TypeScript, fn: TS.FunctionExpression): boolean {
  let found = false
  const visit = (node: TS.Node): void => {
    if (found) return
    if (node.kind === ts.SyntaxKind.ThisKeyword) found = true
    // A nested function has a `this` of its own.
    else if (!ts.isFunctionExpression(node) && !ts.isFunctionDeclaration(node)) ts.forEachChild(node, visit)
  }
  ts.forEachChild(fn.body, visit)
  return found
}

/**
 * The `use()` calls of another file, per binding: enough to answer "does this
 * router have middleware", which is all a file needs to know about a router
 * it mounts.
 */
function registrationsOfModule(project: Project, other: ModuleInfo): Map<FrameworkBinding, Entry[]> {
  const { ts } = project
  const out = new Map<FrameworkBinding, Entry[]>()
  const visit = (node: TS.Node): void => {
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === 'use' &&
      ts.isIdentifier(node.expression.expression)
    ) {
      const binding = other.bindingOf(node.expression.expression)
      if (binding !== undefined) {
        const list = out.get(binding) ?? []
        list.push({
          reg: {
            binding,
            home: other,
            imported: false,
            method: 'use',
            call: node,
            routePath: undefined,
            inRoute: false,
            viaChain: false,
          },
          type: 'use',
          path: undefined,
          pathNode: undefined,
          // Not classified: any `use()` in a mounted router is taken as middleware.
          items: [{ node: node.arguments[0] ?? node, classified: { kind: 'opaque', why: '' } } as Item],
        })
        out.set(binding, list)
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(other.sf)
  return out
}
