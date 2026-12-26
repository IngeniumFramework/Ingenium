// What has to be known about the whole project before any file is rewritten:
// which apps and routers can be converted at all, and which routes Ingenium
// would match differently from Express.
//
// The rule this file enforces: the migrated app may be stricter than the
// original, never more permissive. Express decides what runs for a request by
// the order of registration. Ingenium runs all `use()` middleware before the
// route, and picks the route by path. A rewrite is only sound where the order
// of registration can be read off the source, so everything here answers one
// question: can it?

import type * as TS from 'typescript'

import { DOCS } from './model.ts'
import { lineOf, requiredModule, unwrap, type FrameworkBinding, type ModuleInfo } from './source.ts'
import type { TypeScript } from './typescript.ts'

export interface RouteBlock {
  code: string
  message: string
  doc: string
}

export interface Project {
  ts: TypeScript
  modules: Map<string, ModuleInfo>
  /** Maps a relative import to a file of the project, or `'outside'` when it leaves the target folder. */
  resolve(fromRel: string, specifier: string): string | 'outside' | undefined
  expressMajor: number | undefined
  /** Route registrations that must stay as they are, by their call. Filled by `settleProject`. */
  routeBlocks: Map<TS.CallExpression, RouteBlock>
  /** @internal Per-file registrations, found once. */
  registrations: Map<ModuleInfo, RegistrationIndex>
  /**
   * Apps and routers that the planner found a `use()` on which it cannot
   * read, with the reason. They stay Express as a whole: see `settleProject`.
   */
  pinned: Map<FrameworkBinding, string>
}

export interface Registration {
  binding: FrameworkBinding
  /** The file the app or router is created in. */
  home: ModuleInfo
  /** The binding lives in another file and is imported here. */
  imported: boolean
  method: string
  call: TS.CallExpression
  /** For `app.route('/x').get(...)`: the argument of `route()`. */
  routePath: TS.Expression | undefined
  inRoute: boolean
  viaChain: boolean
}

export interface RegistrationIndex {
  /** In source order of the method name: in `app.use(a).use(b)` the inner call comes first. */
  list: Registration[]
  of(call: TS.CallExpression): Registration | undefined
}

export const VERBS: ReadonlySet<string> = new Set([
  'get',
  'post',
  'put',
  'patch',
  'delete',
  'head',
  'options',
])
/** Calls that return the app or router in both frameworks, so a chain can continue. */
const CHAINABLE: ReadonlySet<string> = new Set([...VERBS, 'use'])

/** The export of another project file that a local name stands for. */
export function importedValue(
  project: Project,
  from: ModuleInfo,
  name: string,
): { module: ModuleInfo; node: TS.Node } | 'outside' | undefined {
  const binding = from.imports.get(name)
  if (binding === undefined || !binding.source.startsWith('.')) return undefined
  return exportOf(project, from, binding.source, binding.imported)
}

/** What `require('./x')` or `import ... from './x'` gives: the default export, or a named one. */
export function exportOf(
  project: Project,
  from: ModuleInfo,
  specifier: string,
  imported: string,
): { module: ModuleInfo; node: TS.Node } | 'outside' | undefined {
  const target = project.resolve(from.rel, specifier)
  if (target === 'outside') return 'outside'
  const other = target === undefined ? undefined : project.modules.get(target)
  if (other === undefined) return undefined
  const node =
    imported === 'default'
      ? other.defaultExport
      : imported === '*'
        ? undefined
        : other.namedExports.get(imported)
  return node === undefined ? undefined : { module: other, node }
}

/**
 * The app or router a name stands for, here or in the file it is imported
 * from. A local declaration of the same name hides an import.
 */
export function bindingAt(
  project: Project,
  from: ModuleInfo,
  id: TS.Identifier,
  depth = 0,
): { binding: FrameworkBinding; module: ModuleInfo } | undefined {
  const local = from.bindingOf(id)
  if (local !== undefined) return { binding: local, module: from }
  if (depth > 4 || from.isLocal(id)) return undefined
  const value = importedValue(project, from, id.text)
  if (value === undefined || value === 'outside' || !project.ts.isIdentifier(value.node)) return undefined
  return bindingAt(project, value.module, value.node, depth + 1)
}

/**
 * The app or router an expression stands for: a name, or a file required in
 * place, as in `app.use('/users', require('./routes/users'))`.
 */
export function bindingOfExpression(
  project: Project,
  from: ModuleInfo,
  node: TS.Expression,
): { binding: FrameworkBinding; module: ModuleInfo } | undefined {
  const { ts } = project
  const value = unwrap(ts, node)
  if (ts.isIdentifier(value)) return bindingAt(project, from, value)
  const exported = requiredExport(project, from, value)
  if (exported === undefined || exported === 'outside' || !ts.isIdentifier(exported.node)) return undefined
  return bindingAt(project, exported.module, exported.node)
}

/** For `require('./x')` and `require('./x').name`: what that file exports under it. */
export function requiredExport(
  project: Project,
  from: ModuleInfo,
  value: TS.Expression,
): { module: ModuleInfo; node: TS.Node } | 'outside' | undefined {
  const { ts } = project
  const whole = requiredModule(ts, value)
  if (whole !== undefined)
    return whole.startsWith('.') ? exportOf(project, from, whole, 'default') : undefined
  if (ts.isPropertyAccessExpression(value)) {
    const inner = requiredModule(ts, unwrap(ts, value.expression))
    if (inner !== undefined && inner.startsWith('.')) return exportOf(project, from, inner, value.name.text)
  }
  return undefined
}

/** The literal a path argument holds, directly or through a `const`. */
export function literalPath(
  ts: TypeScript,
  module: ModuleInfo,
  node: TS.Expression | undefined,
): string | undefined {
  if (node === undefined) return undefined
  const value = unwrap(ts, node)
  if (ts.isStringLiteralLike(value)) return value.text
  if (ts.isIdentifier(value)) {
    const constant = module.constants.get(value.text)
    if (constant !== undefined && ts.isStringLiteralLike(unwrap(ts, constant))) {
      return (unwrap(ts, constant) as TS.StringLiteralLike).text
    }
  }
  return undefined
}

/** The function a node runs in, or the file. Registrations in one of these run in source order. */
export function functionScope(ts: TypeScript, node: TS.Node): TS.Node {
  let current: TS.Node | undefined = node.parent
  while (current !== undefined) {
    if (
      ts.isSourceFile(current) ||
      ts.isFunctionDeclaration(current) ||
      ts.isFunctionExpression(current) ||
      ts.isArrowFunction(current) ||
      ts.isMethodDeclaration(current) ||
      ts.isConstructorDeclaration(current) ||
      ts.isGetAccessorDeclaration(current) ||
      ts.isSetAccessorDeclaration(current)
    ) {
      return current
    }
    current = current.parent
  }
  return node
}

export function registrationsOf(project: Project, module: ModuleInfo): RegistrationIndex {
  const known = project.registrations.get(module)
  if (known !== undefined) return known
  const { ts } = project
  const cache = new Map<TS.CallExpression, Registration | undefined>()
  const of = (call: TS.CallExpression): Registration | undefined => {
    if (cache.has(call)) return cache.get(call)
    let found: Registration | undefined
    const callee = call.expression
    if (ts.isPropertyAccessExpression(callee)) {
      const object = unwrap(ts, callee.expression)
      const method = callee.name.text
      if (ts.isIdentifier(object)) {
        const owner = bindingAt(project, module, object)
        if (owner !== undefined) {
          found = {
            binding: owner.binding,
            home: owner.module,
            imported: owner.module !== module,
            method,
            call,
            routePath: undefined,
            inRoute: false,
            viaChain: false,
          }
        }
      } else if (ts.isCallExpression(object)) {
        const inner = of(object)
        if (inner !== undefined && inner.method === 'route' && !inner.inRoute) {
          found = { ...inner, method, call, routePath: object.arguments[0], inRoute: true, viaChain: true }
        } else if (inner !== undefined && inner.inRoute) {
          found = { ...inner, method, call, viaChain: true }
        } else if (inner !== undefined && CHAINABLE.has(inner.method)) {
          found = { ...inner, method, call, routePath: undefined, inRoute: false, viaChain: true }
        }
      }
    }
    cache.set(call, found)
    return found
  }

  const list: Registration[] = []
  if (module.syntaxErrors.length === 0) {
    const collect = (node: TS.Node): void => {
      if (ts.isCallExpression(node)) {
        const reg = of(node)
        if (reg !== undefined) list.push(reg)
      }
      ts.forEachChild(node, collect)
    }
    collect(module.sf)
    const position = (reg: Registration): number =>
      (reg.call.expression as TS.PropertyAccessExpression).name.getStart(module.sf)
    list.sort((a, b) => position(a) - position(b))
  }
  const index: RegistrationIndex = { list, of }
  project.registrations.set(module, index)
  return index
}

function segments(path: string): string[] {
  return path
    .split('/')
    .filter((s) => s !== '')
    .map((s) => s.toLowerCase())
}

/** `/users/:id/` and `/Users/:userId` are the same route to both routers. */
export function routeKey(method: string, path: string): string {
  return `${method.toUpperCase()} /${segments(path)
    .map((s) => (s.startsWith(':') ? ':' : s))
    .join('/')}`
}

/**
 * Two routes that some request matches both, where Express answers with the
 * one registered first and Ingenium with the other.
 *
 * Ingenium tries a literal segment before a param at every position. So the
 * first position where the two differ decides: if the earlier route has the
 * param there, Ingenium goes to the later one. `/admin/:page` followed by
 * `/admin/secrets` is the case that matters: the first is often a guard.
 */
export function overtakes(earlier: string, later: string): boolean {
  const [a, b] = [segments(earlier), segments(later)]
  if (a.length !== b.length) return false
  let decided: boolean | undefined
  for (let i = 0; i < a.length; i++) {
    const [x, y] = [a[i]!, b[i]!]
    const [xParam, yParam] = [x.startsWith(':'), y.startsWith(':')]
    if (!xParam && !yParam) {
      if (x !== y) return false // no request matches both
      continue
    }
    if (xParam !== yParam && decided === undefined) decided = xParam
  }
  return decided === true
}

/** Blockers that this pass put on a binding, so that a second pass starts clean. */
const SETTLED = new WeakSet<FrameworkBinding>()

/**
 * Decides, for the project as a whole, what cannot be converted.
 *
 * 1. An app or router whose registrations do not all run in one function body,
 *    in source order, keeps its Express form entirely: the order in which
 *    `app.use(guard)` and `app.get(...)` run cannot be read off the source
 *    when one of them sits in a function that is called somewhere else, or in
 *    another file.
 *    The same goes for an app or router that a file imports which could not
 *    be read at all.
 * 2. A router is only converted when every place it goes to is known. One that
 *    is returned from a function, handed to other code, or never mounted where
 *    the tool can see it stays an Express router. This is what makes it safe to
 *    leave an `app.use(x)` the tool cannot read as it is: `x` can then never be
 *    an Ingenium router that mounts itself in an order nobody checked.
 * 3. A router mounted on something that stays Express stays Express, and so
 *    does an app or router that mounts one that stays Express, or that is
 *    given something in `use()` the planner cannot read (`project.pinned`).
 * 4. A route that Ingenium would answer where Express answers with an earlier
 *    one is left as it is.
 */
export function settleProject(project: Project): void {
  const { ts } = project
  project.routeBlocks = new Map()
  project.registrations = new Map()
  for (const module of project.modules.values()) {
    for (const binding of module.bindings) {
      if (SETTLED.has(binding)) {
        binding.blocker = undefined
        SETTLED.delete(binding)
      }
    }
  }
  const block = (binding: FrameworkBinding, reason: string): void => {
    if (binding.framework !== 'express' || binding.blocker !== undefined) return
    binding.blocker = reason
    SETTLED.add(binding)
  }

  // 0. What an earlier planning round could not read.
  for (const [binding, reason] of project.pinned) block(binding, reason)

  // 1. Registrations that do not run where the app is created.
  for (const module of project.modules.values()) {
    for (const reg of registrationsOf(project, module).list) {
      const where = `${module.rel}:${lineOf(module, reg.call)}`
      if (reg.imported) {
        if (reg.method !== 'listen') {
          block(
            reg.binding,
            `${reg.binding.name}.${reg.method}() is called on it from another file (${where}), and the tool cannot tell in which order the two files register`,
          )
        }
        continue
      }
      // listen() registers nothing, so when it runs does not matter here.
      if (
        reg.method !== 'listen' &&
        functionScope(ts, reg.call) !== functionScope(ts, reg.binding.creation)
      ) {
        block(
          reg.binding,
          `${reg.binding.name}.${reg.method}() at ${where} is inside a function, and the tool cannot tell when that runs relative to the other registrations`,
        )
      }
    }
  }

  // 1b. A file that could not be read may register on whatever it imports.
  // Its text is still there: every relative path spelled in it is taken for
  // an import.
  for (const module of project.modules.values()) {
    if (module.syntaxErrors.length === 0 && !module.unanalysable) continue
    for (const match of module.text.matchAll(/['"`](\.{1,2}\/[^'"`\n]*)['"`]/g)) {
      const target = project.resolve(module.rel, match[1]!)
      const other = target === undefined || target === 'outside' ? undefined : project.modules.get(target)
      if (other === undefined || other === module) continue
      for (const binding of other.bindings) {
        block(
          binding,
          `${module.rel} could not be read and imports ${other.rel}: what it registers on ${binding.name}, and when, is unknown`,
        )
      }
    }
  }

  // 2. Where each router goes.
  const mounts: { router: FrameworkBinding; on: FrameworkBinding; where: string }[] = []
  const mounted = new Set<FrameworkBinding>()
  for (const module of project.modules.values()) {
    if (module.syntaxErrors.length > 0) continue
    const index = registrationsOf(project, module)
    const visit = (node: TS.Node): void => {
      const owner = ts.isIdentifier(node) && isRead(ts, node) ? bindingAt(project, module, node) : undefined
      if (owner !== undefined && owner.binding.kind === 'router') {
        const escape = escapeOf(ts, node as TS.Identifier, index)
        if (escape !== undefined && escape.kind === 'mount') {
          mounts.push({
            router: owner.binding,
            on: escape.on,
            where: `${module.rel}:${lineOf(module, node)}`,
          })
          mounted.add(owner.binding)
        } else if (escape !== undefined) {
          block(
            owner.binding,
            `${escape.why} (${module.rel}:${lineOf(module, node)}), so the tool cannot see where it is mounted`,
          )
        }
      }
      // An app that goes somewhere under another name, or into code the tool
      // does not read, can get middleware and routes there. In which order
      // they run relative to the ones here is then unknown, so nothing on the
      // app is converted. Handing it to a server (http.createServer(app),
      // supertest(app)) registers nothing: that is reported where it happens.
      if (owner !== undefined && owner.binding.kind === 'app') {
        const escape = escapeOf(ts, node as TS.Identifier, index)
        if (escape !== undefined && escape.kind === 'mount') {
          block(
            owner.binding,
            `it is mounted on ${escape.on.name} with use() (${module.rel}:${lineOf(module, node)}). Ingenium mounts routers, not apps: make it a Router`,
          )
        }
        if (escape !== undefined && escape.kind === 'lost' && !isServerCall(ts, module, escape.call)) {
          block(
            owner.binding,
            `${escape.why} (${module.rel}:${lineOf(module, node)}), and the tool cannot see what is registered on it from there, or in which order`,
          )
        }
      }
      // `app.use('/users', require('./routes/users'))` mounts without naming the router.
      if (ts.isCallExpression(node)) {
        const reg = index.of(node)
        if (reg !== undefined && reg.method === 'use') {
          for (const arg of node.arguments) {
            const inPlace = ts.isIdentifier(unwrap(ts, arg))
              ? undefined
              : bindingOfExpression(project, module, arg)
            if (inPlace !== undefined && inPlace.binding.kind === 'router') {
              mounts.push({
                router: inPlace.binding,
                on: reg.binding,
                where: `${module.rel}:${lineOf(module, arg)}`,
              })
              mounted.add(inPlace.binding)
            }
          }
        }
      }
      ts.forEachChild(node, visit)
    }
    visit(module.sf)
  }
  for (const module of project.modules.values()) {
    for (const binding of module.bindings) {
      if (binding.kind === 'router' && !mounted.has(binding)) {
        block(binding, 'the tool found no use() that mounts it; it may be loaded by name at run time')
      }
    }
  }

  // 3. A router goes where its app goes, and the other way round. An Express
  // router left on an Ingenium app would be called as middleware and run its
  // own guards and handlers against an Ingenium context, which nobody checked.
  for (let changed = true; changed;) {
    changed = false
    for (const { router, on, where } of mounts) {
      if (router.framework !== 'express' || on.framework !== 'express') continue
      if (router.blocker === undefined && on.blocker !== undefined) {
        block(router, `it is mounted on ${on.name} (${where}), which stays Express`)
        changed = true
      } else if (router.blocker !== undefined && on.blocker === undefined) {
        block(on, `it mounts ${router.name} (${where}), which stays Express: ${router.blocker}`)
        changed = true
      }
    }
  }

  // 4. Routes that the two routers would answer differently.
  const convertible = (binding: FrameworkBinding): boolean =>
    binding.framework === 'ingenium' || binding.blocker === undefined
  const ownerModule = new Map<FrameworkBinding, ModuleInfo>()
  for (const module of project.modules.values())
    for (const binding of module.bindings) ownerModule.set(binding, module)

  interface Row {
    method: string
    path: string
    call: TS.CallExpression
    where: string
  }
  const walk = (binding: FrameworkBinding, prefix: string, rows: Row[], depth: number): void => {
    const module = ownerModule.get(binding)
    if (module === undefined || depth > 8) return
    for (const reg of registrationsOf(project, module).list) {
      if (reg.binding !== binding) continue
      const args = reg.call.arguments
      if (VERBS.has(reg.method)) {
        const path = literalPath(ts, module, reg.inRoute ? reg.routePath : args[0])
        if (path === undefined || !path.startsWith('/')) continue
        rows.push({
          method: reg.method,
          path: prefix + (path === '/' ? '' : path.replace(/\/$/, '')),
          call: reg.call,
          where: `${module.rel}:${lineOf(module, reg.call)}`,
        })
      } else if (reg.method === 'use') {
        const first = args[0]
        const mountPath = first === undefined ? undefined : literalPath(ts, module, first)
        const under =
          prefix + (mountPath === undefined || mountPath === '/' ? '' : mountPath.replace(/\/$/, ''))
        for (const arg of mountPath === undefined ? args : args.slice(1)) {
          const target = bindingOfExpression(project, module, arg)
          if (target !== undefined && target.binding.kind === 'router' && convertible(target.binding)) {
            walk(target.binding, under, rows, depth + 1)
          }
        }
      }
    }
  }
  for (const module of project.modules.values()) {
    for (const app of module.bindings) {
      if (app.kind !== 'app' || !convertible(app)) continue
      const rows: Row[] = []
      walk(app, '', rows, 0)
      for (let later = 1; later < rows.length; later++) {
        const b = rows[later]!
        if (project.routeBlocks.has(b.call)) continue
        for (let earlier = 0; earlier < later; earlier++) {
          const a = rows[earlier]!
          if (a.method !== b.method || a.call === b.call) continue
          const display = `${b.method.toUpperCase()} ${b.path === '' ? '/' : b.path}`
          if (routeKey(a.method, a.path) === routeKey(b.method, b.path)) {
            project.routeBlocks.set(b.call, {
              code: 'DUPLICATE_ROUTE',
              message: `${display} is also registered at ${a.where}. Express answers with the first and goes on to this one only when the first calls next(); Ingenium answers with the last. Merge the two into one route.`,
              doc: DOCS.gotchas,
            })
            break
          }
          if (overtakes(a.path, b.path)) {
            project.routeBlocks.set(b.call, {
              code: 'ROUTE_PRECEDENCE',
              message: `${display} is also matched by ${a.path} at ${a.where}, which is registered first. Express runs that one first (it may be a guard that calls next()); Ingenium prefers the literal path and would answer here without it. Give this route the guard itself, or mount the guard with use() on the prefix.`,
              doc: DOCS.gotchas,
            })
            break
          }
        }
      }
    }
  }
}

/** An identifier that stands for a value, as opposed to naming a property or a declaration. */
function isRead(ts: TypeScript, id: TS.Identifier): boolean {
  const parent = id.parent
  if (parent === undefined) return false
  if (ts.isPropertyAccessExpression(parent)) return parent.expression === id
  if (ts.isPropertyAssignment(parent)) return parent.initializer === id
  if (ts.isBindingElement(parent) || ts.isParameter(parent) || ts.isVariableDeclaration(parent)) {
    return parent.initializer === id
  }
  if (ts.isImportSpecifier(parent) || ts.isImportClause(parent) || ts.isNamespaceImport(parent)) return false
  if (ts.isFunctionDeclaration(parent) || ts.isFunctionExpression(parent) || ts.isMethodDeclaration(parent))
    return false
  if (ts.isPropertySignature(parent) || ts.isPropertyDeclaration(parent) || ts.isMethodSignature(parent))
    return false
  if (ts.isTypeReferenceNode(parent) || ts.isQualifiedName(parent) || ts.isTypeQueryNode(parent)) return false
  return true
}

/**
 * Packages whose functions take an app to serve it and add nothing to it.
 * Deliberately short: a package that is not here may call app.use().
 */
const SERVERS = new Set([
  'http',
  'https',
  'http2',
  'node:http',
  'node:https',
  'node:http2',
  'supertest',
  'serverless-http',
  '@vendia/serverless-express',
])

/** `http.createServer(app)`, `request(app)` with `request` imported from supertest. */
function isServerCall(ts: TypeScript, module: ModuleInfo, call: TS.CallExpression | undefined): boolean {
  if (call === undefined) return false
  let root: TS.Expression = call.expression
  while (ts.isPropertyAccessExpression(root)) root = root.expression
  if (!ts.isIdentifier(root) || module.isLocal(root)) return false
  const source = module.imports.get(root.text)?.source
  return source !== undefined && SERVERS.has(source)
}

/**
 * What a mention of an app or router does with it. `undefined`: nothing that moves it
 * (a registration on it, an export, a type). `mount`: a `use()` the tool
 * follows. Anything else takes the router somewhere the tool cannot follow.
 */
function escapeOf(
  ts: TypeScript,
  id: TS.Identifier,
  index: RegistrationIndex,
):
  | { kind: 'mount'; on: FrameworkBinding }
  | { kind: 'lost'; why: string; call?: TS.CallExpression }
  | undefined {
  let current: TS.Node = id
  while (
    current.parent !== undefined &&
    (ts.isParenthesizedExpression(current.parent) ||
      ts.isAsExpression(current.parent) ||
      ts.isNonNullExpression(current.parent))
  ) {
    current = current.parent
  }
  const parent = current.parent
  if (parent === undefined) return undefined
  if (ts.isPropertyAccessExpression(parent)) return undefined
  if (ts.isCallExpression(parent) && parent.arguments.includes(current as TS.Expression)) {
    const reg = index.of(parent)
    if (reg !== undefined && reg.method === 'use') return { kind: 'mount', on: reg.binding }
    return {
      kind: 'lost',
      why: `it is passed to ${parent.expression.getText().slice(0, 40)}()`,
      call: parent,
    }
  }
  if (ts.isExportAssignment(parent) || ts.isExportSpecifier(parent)) return undefined
  if (ts.isBinaryExpression(parent) && parent.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
    if (parent.left === current) return undefined
    // `module.exports = router`, `exports.router = router`
    const left = parent.left.getText()
    if (/^(module\.)?exports(\.|$)/.test(left)) return undefined
    return { kind: 'lost', why: `it is assigned to ${left.slice(0, 40)}` }
  }
  if (ts.isShorthandPropertyAssignment(parent) || ts.isPropertyAssignment(parent)) {
    // `module.exports = { router }`
    const literal = parent.parent
    const holder = literal.parent
    const exported =
      holder !== undefined &&
      ((ts.isBinaryExpression(holder) && /^(module\.)?exports$/.test(holder.left.getText())) ||
        ts.isExportAssignment(holder))
    return exported ? undefined : { kind: 'lost', why: 'it is put into an object' }
  }
  if (ts.isReturnStatement(parent)) return { kind: 'lost', why: 'it is returned from a function' }
  if (ts.isVariableDeclaration(parent)) return { kind: 'lost', why: 'it is given another name' }
  if (ts.isSpreadElement(parent) || ts.isArrayLiteralExpression(parent)) {
    return { kind: 'lost', why: 'it is put into an array' }
  }
  return { kind: 'lost', why: 'it is used as a value' }
}
