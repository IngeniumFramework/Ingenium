// Parses one file and records what the rest of the command needs to know about
// it: what it imports, which variables hold an Express app or router, which
// functions it defines and what it exports.

import type * as TS from 'typescript'

import { extensionOf } from './walk.ts'
import { NAMES } from './model.ts'
import type { TypeScript } from './typescript.ts'

export type FunctionNode = TS.ArrowFunction | TS.FunctionExpression | TS.FunctionDeclaration

export interface ImportBinding {
  local: string
  /** The module specifier as written. */
  source: string
  /** `default`, `*`, or the exported name. */
  imported: string
  typeOnly: boolean
  /** The whole import or `require` statement, when it is one. */
  statement: TS.Statement | undefined
  form: 'esm' | 'cjs'
}

export interface FrameworkBinding {
  name: string
  kind: 'app' | 'router'
  framework: 'express' | 'ingenium'
  creation: TS.CallExpression | TS.NewExpression
  /** Present when the binding is declared with its value, absent for a later assignment. */
  declaration: TS.VariableDeclaration | undefined
  /** Why `express()` or `Router()` here cannot become its Ingenium counterpart. */
  blocker: string | undefined
  /** `Router({ mergeParams: true })`: handlers already see the params of the mount path. */
  mergeParams: boolean
}

export interface ModuleInfo {
  rel: string
  text: string
  sf: TS.SourceFile
  isTs: boolean
  eol: string
  syntaxErrors: { line: number; message: string }[]
  /** The file parses, and the tool still could not work with it (too deep, or a failure of its own). */
  unanalysable: boolean
  imports: Map<string, ImportBinding>
  /** Every `express()`, `Router()` and their Ingenium counterparts that is given a name. */
  bindings: FrameworkBinding[]
  /**
   * The app or router an identifier stands for, by the rules of lexical scope:
   * two functions that each have a `const app` have two apps.
   */
  bindingOf(id: TS.Identifier): FrameworkBinding | undefined
  /** Whether `id` names something declared in this file other than an import. */
  isLocal(id: TS.Identifier): boolean
  functions: Map<string, FunctionNode>
  /** `const x = <expression>` declared exactly once: lets `app.use(limiter)` be read as `rateLimit()`. */
  constants: Map<string, TS.Expression>
  defaultExport: TS.Node | undefined
  namedExports: Map<string, TS.Node>
  /** Every identifier spelled in the file, to keep added imports from colliding. */
  identifiers: Set<string>
}

const TS_EXTENSIONS: ReadonlySet<string> = new Set(['.ts', '.cts', '.mts'])

export function lineOf(module: ModuleInfo, node: TS.Node): number {
  return module.sf.getLineAndCharacterOfPosition(node.getStart(module.sf)).line + 1
}

/** Looks through parentheses and the TypeScript wrappers that do not change a value. */
export function unwrap(ts: TypeScript, node: TS.Expression): TS.Expression {
  let current = node
  for (;;) {
    if (
      ts.isParenthesizedExpression(current) ||
      ts.isAsExpression(current) ||
      ts.isNonNullExpression(current) ||
      ts.isTypeAssertionExpression(current) ||
      (ts.isSatisfiesExpression !== undefined && ts.isSatisfiesExpression(current))
    ) {
      current = current.expression
    } else {
      return current
    }
  }
}

/** `require('x')` gives `x`; anything else gives `undefined`. */
export function requiredModule(ts: TypeScript, node: TS.Node): string | undefined {
  if (!ts.isCallExpression(node)) return undefined
  if (!ts.isIdentifier(node.expression) || node.expression.text !== 'require') return undefined
  const arg = node.arguments[0]
  return node.arguments.length === 1 && arg !== undefined && ts.isStringLiteralLike(arg)
    ? arg.text
    : undefined
}

export function isFunctionNode(ts: TypeScript, node: TS.Node): node is FunctionNode {
  return ts.isArrowFunction(node) || ts.isFunctionExpression(node) || ts.isFunctionDeclaration(node)
}

/**
 * The statement to treat as "the import": only a top-level `const x =
 * require('y')` with a single declaration counts, because that is the only
 * shape that can be rewritten or removed as a whole.
 */
function requireStatement(ts: TypeScript, declaration: TS.VariableDeclaration): TS.Statement | undefined {
  const list = declaration.parent
  if (!ts.isVariableDeclarationList(list) || list.declarations.length !== 1) return undefined
  const statement = list.parent
  return ts.isVariableStatement(statement) && ts.isSourceFile(statement.parent) ? statement : undefined
}

/**
 * How deep the syntax tree of a file may go. Every walk in this command is
 * recursive; `'a' + 'a' + ...` with two thousand terms is two thousand levels
 * and ends in a stack overflow. Hand-written code stays far below this.
 */
const MAX_DEPTH = 600

class TooDeep extends Error {}

/**
 * Stands in for a file that could not be read into a tree. It carries a
 * "syntax error", which is what makes every later step leave the file alone
 * and makes files that import from it treat what they import as unknown.
 */
export function unreadable(ts: TypeScript, rel: string, text: string, why: string): ModuleInfo {
  return {
    rel,
    text,
    sf: ts.createSourceFile(rel, '', ts.ScriptTarget.Latest, true),
    isTs: TS_EXTENSIONS.has(extensionOf(rel)),
    eol: '\n',
    syntaxErrors: [{ line: 1, message: why }],
    unanalysable: true,
    imports: new Map(),
    bindings: [],
    bindingOf: () => undefined,
    isLocal: () => false,
    functions: new Map(),
    constants: new Map(),
    defaultExport: undefined,
    namedExports: new Map(),
    identifiers: new Set(),
  }
}

export function parseModule(ts: TypeScript, rel: string, text: string): ModuleInfo {
  const ext = extensionOf(rel)
  const isTs = TS_EXTENSIONS.has(ext)
  const sf = ts.createSourceFile(
    rel,
    text,
    ts.ScriptTarget.Latest,
    true,
    isTs ? ts.ScriptKind.TS : ts.ScriptKind.JS,
  )
  // Not in the public typings, but it is where every parser error ends up, and
  // has been since TypeScript 1.x. A missing field reads as "no errors".
  const diagnostics =
    (sf as unknown as { parseDiagnostics?: TS.DiagnosticWithLocation[] }).parseDiagnostics ?? []
  const module: ModuleInfo = {
    rel,
    text,
    sf,
    isTs,
    eol: text.includes('\r\n') ? '\r\n' : '\n',
    syntaxErrors: diagnostics.map((d) => ({
      line: sf.getLineAndCharacterOfPosition(d.start).line + 1,
      message: ts.flattenDiagnosticMessageText(d.messageText, ' '),
    })),
    unanalysable: false,
    imports: new Map(),
    bindings: [],
    bindingOf: () => undefined,
    isLocal: () => false,
    functions: new Map(),
    constants: new Map(),
    defaultExport: undefined,
    namedExports: new Map(),
    identifiers: new Set(),
  }
  if (module.syntaxErrors.length > 0) return module

  const declaredTwice = new Set<string>()
  const reassigned = new Set<string>()
  const pendingCreations: {
    id: TS.Identifier
    value: TS.Expression
    declaration: TS.VariableDeclaration | undefined
  }[] = []

  // Names per scope, enough to tell which `app` an `app.get()` refers to.
  const scopes = new Map<TS.Node, Map<string, TS.Node>>()
  const isFunctionScope = (node: TS.Node): boolean =>
    ts.isSourceFile(node) ||
    ts.isFunctionDeclaration(node) ||
    ts.isFunctionExpression(node) ||
    ts.isArrowFunction(node) ||
    ts.isMethodDeclaration(node) ||
    ts.isConstructorDeclaration(node) ||
    ts.isGetAccessorDeclaration(node) ||
    ts.isSetAccessorDeclaration(node)
  const isBlockScope = (node: TS.Node): boolean =>
    isFunctionScope(node) ||
    ts.isBlock(node) ||
    ts.isModuleBlock(node) ||
    ts.isCaseBlock(node) ||
    ts.isForStatement(node) ||
    ts.isForInStatement(node) ||
    ts.isForOfStatement(node) ||
    ts.isCatchClause(node)
  const declare = (name: TS.Node, declaration: TS.Node, hoisted: boolean): void => {
    if (!ts.isIdentifier(name)) {
      // Destructuring: every name in the pattern is declared in the same place.
      if (ts.isObjectBindingPattern(name) || ts.isArrayBindingPattern(name)) {
        for (const element of name.elements)
          if (ts.isBindingElement(element)) declare(element.name, element, hoisted)
      }
      return
    }
    let scope: TS.Node | undefined = declaration.parent
    while (scope !== undefined && !(hoisted ? isFunctionScope(scope) : isBlockScope(scope)))
      scope = scope.parent
    if (scope === undefined) return
    let names = scopes.get(scope)
    if (names === undefined) scopes.set(scope, (names = new Map()))
    if (!names.has(name.text)) names.set(name.text, declaration)
  }
  const declarationOf = (id: TS.Identifier): TS.Node | undefined => {
    for (let scope: TS.Node | undefined = id.parent; scope !== undefined; scope = scope.parent) {
      const found = scopes.get(scope)?.get(id.text)
      if (found !== undefined) return found
    }
    return undefined
  }

  const addImport = (binding: ImportBinding): void => {
    module.imports.set(binding.local, binding)
  }

  let depth = 0
  const visit = (node: TS.Node): void => {
    if (depth > MAX_DEPTH) throw new TooDeep()
    if (ts.isIdentifier(node)) module.identifiers.add(node.text)
    // `x = ...`, `x += ...`, `x++`: what the name holds later is not what it was declared with.
    if (ts.isBinaryExpression(node) && ts.isIdentifier(node.left)) {
      const op = node.operatorToken.kind
      if (op >= ts.SyntaxKind.FirstAssignment && op <= ts.SyntaxKind.LastAssignment)
        reassigned.add(node.left.text)
    } else if (
      (ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node)) &&
      ts.isIdentifier(node.operand)
    ) {
      reassigned.add(node.operand.text)
    }

    if (ts.isVariableDeclaration(node)) {
      const list = node.parent
      const hoisted = ts.isVariableDeclarationList(list) && (list.flags & ts.NodeFlags.BlockScoped) === 0
      declare(node.name, node, hoisted)
    } else if (ts.isParameter(node)) {
      declare(node.name, node, true)
    } else if ((ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node)) && node.name !== undefined) {
      declare(node.name, node, false)
    } else if (ts.isImportClause(node) && node.name !== undefined) {
      declare(node.name, node, true)
    } else if (
      ts.isNamespaceImport(node) ||
      ts.isImportSpecifier(node) ||
      ts.isImportEqualsDeclaration(node)
    ) {
      declare(node.name, node, true)
    }

    if (ts.isImportDeclaration(node) && ts.isStringLiteralLike(node.moduleSpecifier)) {
      const source = node.moduleSpecifier.text
      const clause = node.importClause
      if (clause !== undefined) {
        const typeOnly = clause.isTypeOnly
        if (clause.name !== undefined) {
          addImport({
            local: clause.name.text,
            source,
            imported: 'default',
            typeOnly,
            statement: node,
            form: 'esm',
          })
        }
        const named = clause.namedBindings
        if (named !== undefined && ts.isNamespaceImport(named)) {
          addImport({ local: named.name.text, source, imported: '*', typeOnly, statement: node, form: 'esm' })
        } else if (named !== undefined) {
          for (const element of named.elements) {
            addImport({
              local: element.name.text,
              source,
              imported: (element.propertyName ?? element.name).text,
              typeOnly: typeOnly || element.isTypeOnly,
              statement: node,
              form: 'esm',
            })
          }
        }
      }
    } else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
      const expression = node.moduleReference.expression
      if (ts.isStringLiteralLike(expression)) {
        addImport({
          local: node.name.text,
          source: expression.text,
          imported: 'default',
          typeOnly: node.isTypeOnly,
          statement: node,
          form: 'esm',
        })
      }
    } else if (ts.isVariableDeclaration(node) && node.initializer !== undefined) {
      const value = unwrap(ts, node.initializer)
      const source = requiredModule(ts, value)
      const member =
        ts.isPropertyAccessExpression(value) && requiredModule(ts, value.expression) !== undefined
          ? value
          : undefined
      if (source !== undefined) {
        const statement = requireStatement(ts, node)
        if (ts.isIdentifier(node.name)) {
          addImport({
            local: node.name.text,
            source,
            imported: 'default',
            typeOnly: false,
            statement,
            form: 'cjs',
          })
        } else if (ts.isObjectBindingPattern(node.name)) {
          for (const element of node.name.elements) {
            if (!ts.isIdentifier(element.name) || element.dotDotDotToken !== undefined) continue
            const property = element.propertyName
            const imported =
              property === undefined
                ? element.name.text
                : ts.isIdentifier(property)
                  ? property.text
                  : undefined
            if (imported === undefined) continue
            addImport({ local: element.name.text, source, imported, typeOnly: false, statement, form: 'cjs' })
          }
        }
      } else if (member !== undefined && ts.isIdentifier(node.name)) {
        // `const Router = require('express').Router`
        addImport({
          local: node.name.text,
          source: requiredModule(ts, member.expression)!,
          imported: member.name.text,
          typeOnly: false,
          statement: requireStatement(ts, node),
          form: 'cjs',
        })
      } else if (ts.isIdentifier(node.name)) {
        const name = node.name.text
        if (module.functions.has(name) || module.constants.has(name)) declaredTwice.add(name)
        if (isFunctionNode(ts, value)) module.functions.set(name, value)
        else module.constants.set(name, value)
        pendingCreations.push({ id: node.name, value, declaration: node })
      }
    } else if (ts.isFunctionDeclaration(node) && node.name !== undefined) {
      if (module.functions.has(node.name.text) || module.constants.has(node.name.text))
        declaredTwice.add(node.name.text)
      module.functions.set(node.name.text, node)
    } else if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      ts.isIdentifier(node.left)
    ) {
      // `let app; app = express()`
      pendingCreations.push({ id: node.left, value: unwrap(ts, node.right), declaration: undefined })
    }

    collectExport(ts, module, node)
    depth++
    ts.forEachChild(node, visit)
    depth--
  }
  try {
    visit(sf)
  } catch (err) {
    // Too deep for the walks of this command (a generated file, a thousand
    // strings added up). The stack may also give out before the count does.
    if (!(err instanceof TooDeep) && !(err instanceof RangeError)) throw err
    return unreadable(ts, rel, text, `it is nested more than ${MAX_DEPTH} levels deep`)
  }

  // A function or value behind a name that is assigned again is not known by that name.
  for (const name of [...declaredTwice, ...reassigned]) {
    module.functions.delete(name)
    module.constants.delete(name)
  }
  const byDeclaration = new Map<TS.Node, FrameworkBinding>()
  for (const { id, value, declaration } of pendingCreations) {
    const created = creationOf(ts, module, value)
    if (created === undefined) continue
    const name = id.text
    // `let app; app = express()` hangs the app on the `let`. A name that is
    // never declared is a global, which nothing else here could refer to safely.
    const declared = declaration ?? declarationOf(id)
    if (declared === undefined) continue
    // Two creations under one declaration: which one a later `app.get()` means cannot be told.
    const previous = byDeclaration.get(declared)
    const blocker =
      previous !== undefined ? `"${name}" is assigned an app or router more than once` : created.blocker
    const binding: FrameworkBinding = {
      name,
      kind: created.kind,
      framework: created.framework,
      creation: created.node,
      declaration,
      blocker,
      mergeParams: created.mergeParams,
    }
    if (previous !== undefined) previous.blocker = blocker
    else byDeclaration.set(declared, binding)
    module.bindings.push(binding)
    module.constants.delete(name)
  }
  module.bindingOf = (id) => {
    const declared = declarationOf(id)
    return declared === undefined ? undefined : byDeclaration.get(declared)
  }
  module.isLocal = (id) => {
    const declared = declarationOf(id)
    if (declared === undefined) return false
    if (ts.isImportClause(declared) || ts.isNamespaceImport(declared) || ts.isImportSpecifier(declared))
      return false
    if (ts.isImportEqualsDeclaration(declared)) return false
    // `const x = require('y')` and `const { a } = require('y')` are imports too.
    const holder = ts.isBindingElement(declared) ? declared.parent.parent : declared
    if (ts.isVariableDeclaration(holder) && holder.initializer !== undefined) {
      const value = unwrap(ts, holder.initializer)
      const from = ts.isPropertyAccessExpression(value) ? value.expression : value
      if (requiredModule(ts, from) !== undefined) return false
    }
    return true
  }
  return module
}

function collectExport(ts: TypeScript, module: ModuleInfo, node: TS.Node): void {
  if (ts.isExportAssignment(node)) {
    module.defaultExport = node.expression
    return
  }
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
    const left = node.left
    if (!ts.isPropertyAccessExpression(left)) return
    const isModuleExports =
      ts.isIdentifier(left.expression) && left.expression.text === 'module' && left.name.text === 'exports'
    if (isModuleExports) {
      const value = unwrap(ts, node.right)
      module.defaultExport = value
      if (ts.isObjectLiteralExpression(value)) {
        for (const property of value.properties) {
          if (ts.isShorthandPropertyAssignment(property))
            module.namedExports.set(property.name.text, property.name)
          else if (
            ts.isPropertyAssignment(property) &&
            (ts.isIdentifier(property.name) || ts.isStringLiteralLike(property.name))
          ) {
            module.namedExports.set(property.name.text, property.initializer)
          }
        }
      }
      return
    }
    const target = left.expression
    const onExports =
      (ts.isIdentifier(target) && target.text === 'exports') ||
      (ts.isPropertyAccessExpression(target) &&
        ts.isIdentifier(target.expression) &&
        target.expression.text === 'module' &&
        target.name.text === 'exports')
    if (onExports) module.namedExports.set(left.name.text, node.right)
    return
  }
  if (ts.isExportDeclaration(node) && node.moduleSpecifier === undefined && node.exportClause !== undefined) {
    if (!ts.isNamedExports(node.exportClause)) return
    for (const element of node.exportClause.elements) {
      const local = element.propertyName ?? element.name
      if (element.name.text === 'default') module.defaultExport = local
      else module.namedExports.set(element.name.text, local)
    }
    return
  }
  if (ts.isFunctionDeclaration(node)) {
    const flags = ts.getCombinedModifierFlags(node)
    if ((flags & ts.ModifierFlags.Export) === 0) return
    if ((flags & ts.ModifierFlags.Default) !== 0) module.defaultExport = node
    else if (node.name !== undefined) module.namedExports.set(node.name.text, node)
    return
  }
  if (ts.isVariableStatement(node)) {
    for (const declaration of node.declarationList.declarations) {
      if ((ts.getCombinedModifierFlags(declaration) & ts.ModifierFlags.Export) === 0) continue
      if (ts.isIdentifier(declaration.name)) module.namedExports.set(declaration.name.text, declaration.name)
    }
  }
}

/** Is this expression the Express module itself: `express`, or `require('express')` in place? */
export function isExpressModule(ts: TypeScript, module: ModuleInfo, node: TS.Expression): boolean {
  if (requiredModule(ts, node) === 'express') return true
  if (!ts.isIdentifier(node)) return false
  const binding = module.imports.get(node.text)
  return (
    binding !== undefined &&
    binding.source === 'express' &&
    !binding.typeOnly &&
    (binding.imported === 'default' || binding.imported === '*')
  )
}

/** The member of the Express module an expression names: `express.json` and an imported `json` both give `json`. */
export function expressMember(ts: TypeScript, module: ModuleInfo, node: TS.Expression): string | undefined {
  if (ts.isPropertyAccessExpression(node) && isExpressModule(ts, module, node.expression))
    return node.name.text
  if (!ts.isIdentifier(node)) return undefined
  const binding = module.imports.get(node.text)
  if (binding === undefined || binding.source !== 'express' || binding.typeOnly) return undefined
  return binding.imported === 'default' || binding.imported === '*' ? undefined : binding.imported
}

function isIngeniumFactory(ts: TypeScript, module: ModuleInfo, node: TS.Expression): boolean {
  if (!ts.isIdentifier(node)) return false
  const binding = module.imports.get(node.text)
  return (
    binding !== undefined &&
    binding.source === 'ingenium' &&
    (binding.imported === NAMES.ingenium || binding.imported === 'default')
  )
}

function creationOf(
  ts: TypeScript,
  module: ModuleInfo,
  value: TS.Expression,
):
  | (Pick<FrameworkBinding, 'kind' | 'framework' | 'blocker' | 'mergeParams'> & {
      node: TS.CallExpression | TS.NewExpression
    })
  | undefined {
  if (!ts.isCallExpression(value) && !ts.isNewExpression(value)) return undefined
  const callee = unwrap(ts, value.expression)
  const args = value.arguments ?? []

  if (ts.isCallExpression(value) && isExpressModule(ts, module, callee)) {
    return {
      node: value,
      kind: 'app',
      framework: 'express',
      blocker: args.length === 0 ? undefined : 'express() is called with arguments',
      mergeParams: true,
    }
  }
  if (expressMember(ts, module, callee) === 'Router') {
    const options = args[0]
    const merge =
      options !== undefined &&
      ts.isObjectLiteralExpression(options) &&
      options.properties.some(
        (p) =>
          ts.isPropertyAssignment(p) &&
          ts.isIdentifier(p.name) &&
          p.name.text === 'mergeParams' &&
          p.initializer.kind === ts.SyntaxKind.TrueKeyword,
      )
    return {
      node: value,
      kind: 'router',
      framework: 'express',
      blocker: routerOptionsBlocker(ts, args),
      mergeParams: merge,
    }
  }
  if (ts.isCallExpression(value) && isIngeniumFactory(ts, module, callee)) {
    return { node: value, kind: 'app', framework: 'ingenium', blocker: undefined, mergeParams: true }
  }
  const ingeniumRouter =
    (ts.isPropertyAccessExpression(callee) &&
      callee.name.text === 'Router' &&
      isIngeniumFactory(ts, module, callee.expression)) ||
    (ts.isIdentifier(callee) &&
      module.imports.get(callee.text)?.source === 'ingenium' &&
      module.imports.get(callee.text)?.imported === 'Router')
  if (ingeniumRouter)
    return { node: value, kind: 'router', framework: 'ingenium', blocker: undefined, mergeParams: true }
  return undefined
}

/**
 * `mergeParams` is the one router option that can be dropped: Ingenium always
 * hands a handler every param of the matched path, which is what the option
 * asks for. (A router mounted under a param path WITHOUT it is reported where
 * it is mounted.) `caseSensitive` and `strict` change which requests match.
 */
function routerOptionsBlocker(ts: TypeScript, args: readonly TS.Expression[]): string | undefined {
  if (args.length === 0) return undefined
  const options = args[0]!
  if (args.length === 1 && ts.isObjectLiteralExpression(options)) {
    const names = options.properties.map((p) =>
      p.name !== undefined && ts.isIdentifier(p.name) ? p.name.text : '',
    )
    if (names.every((name) => name === 'mergeParams')) return undefined
    return `Router options ${names.filter((n) => n !== 'mergeParams').join(', ')} have no Ingenium counterpart`
  }
  return 'Router() is called with options the tool cannot read'
}
