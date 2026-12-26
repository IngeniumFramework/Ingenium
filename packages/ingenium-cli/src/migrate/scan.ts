// What a file holds besides the registrations the planner rewrites: calls that
// an earlier run already wrapped, and Express-style code the planner could not
// connect to an app.

import type * as TS from 'typescript'

import { analyzeHandler, looksLikeExpress } from './handler.ts'
import { BRIDGE_BASENAME, DOCS, NAMES, type Finding } from './model.ts'
import { expressMember, isFunctionNode, lineOf, unwrap, type ModuleInfo } from './source.ts'
import type { TypeScript } from './typescript.ts'

const REGISTERING: ReadonlySet<string> = new Set([
  'get',
  'post',
  'put',
  'patch',
  'delete',
  'head',
  'options',
  'all',
  'use',
])

/** `expressCompat`, or the name of the bridge function, when `call` is one of the wrappers this command writes. */
export function wrapperName(ts: TypeScript, module: ModuleInfo, call: TS.CallExpression): string | undefined {
  const callee = unwrap(ts, call.expression)
  if (ts.isIdentifier(callee)) {
    const imported = module.imports.get(callee.text)
    return imported?.source === 'ingenium-compat' && imported.imported === NAMES.compat
      ? NAMES.compat
      : undefined
  }
  if (ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.expression)) {
    const imported = module.imports.get(callee.expression.text)
    if (imported === undefined || !imported.source.startsWith('.')) return undefined
    const base = imported.source.slice(imported.source.lastIndexOf('/') + 1).replace(/\.[cm]?[jt]s$/, '')
    return base === BRIDGE_BASENAME ? callee.name.text : undefined
  }
  return undefined
}

/**
 * Stage 2 for code that is already wrapped: every call an earlier run (or a
 * person) put behind the shim is still on the list of things to port. This is
 * what makes the report of a second run the to-do list of the migration.
 */
export function scanWrapped(ts: TypeScript, module: ModuleInfo, judged: Set<TS.Node>): Finding[] {
  const findings: Finding[] = []
  const visit = (node: TS.Node): void => {
    if (ts.isCallExpression(node)) {
      const wrapper = wrapperName(ts, module, node)
      const wrapped = node.arguments[node.arguments.length - 1]
      if (wrapper !== undefined && wrapped !== undefined) {
        const inner = unwrap(ts, wrapped)
        if (isFunctionNode(ts, inner)) judged.add(inner)
        // One entry per route, as when the route is first converted: its
        // inline middleware is ported together with the handler.
        const route = node.parent
        const inline =
          route !== undefined &&
          ts.isCallExpression(route) &&
          ts.isPropertyAccessExpression(route.expression) &&
          route.expression.name.text !== 'use' &&
          REGISTERING.has(route.expression.name.text) &&
          route.arguments[route.arguments.length - 1] !== node
        if (!inline) findings.push(describeWrapped(ts, module, node, wrapper, inner))
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(module.sf)
  return findings
}

function describeWrapped(
  ts: TypeScript,
  module: ModuleInfo,
  call: TS.CallExpression,
  wrapper: string,
  inner: TS.Expression,
): Finding {
  const at = { file: module.rel, line: lineOf(module, call), severity: 'todo' as const }
  if (wrapper === 'onError') {
    return {
      ...at,
      code: 'PORT_ERROR_HANDLER',
      message:
        'Express error middleware, run from app.onError by the bridge. Port it to app.onError((err, ctx) => ...).',
      doc: DOCS.errors,
    }
  }
  if (wrapper === 'fallback') {
    return {
      ...at,
      code: 'PORT_FALLBACK',
      message: 'Runs when no route answered. Port it to app.onError with IngeniumNotFoundError.',
      doc: DOCS.notFound,
    }
  }
  const builtin = ts.isCallExpression(inner)
    ? expressMember(ts, module, unwrap(ts, inner.expression))
    : undefined
  if (builtin === 'static') {
    return {
      ...at,
      code: 'PORT_STATIC',
      message:
        'express.static() runs through the shim. Native: ingenium.static() (needs `prefix` under a mount path).',
      doc: DOCS.static,
    }
  }
  if (builtin !== undefined) {
    return {
      ...at,
      code: 'PORT_BODY_PARSER',
      message: `express.${builtin}() runs through the shim so that req.body exists. Remove it once the handlers read ctx.body.`,
      doc: DOCS.body,
    }
  }
  // `app.get('/x', expressBridge.handler(fn))`: name the route.
  const parent = call.parent
  if (
    parent !== undefined &&
    ts.isCallExpression(parent) &&
    ts.isPropertyAccessExpression(parent.expression)
  ) {
    const method = parent.expression.name.text
    const first = parent.arguments[0]
    if (method !== 'use' && REGISTERING.has(method)) {
      const path = first !== undefined && ts.isStringLiteralLike(first) ? first.text : '?'
      return {
        ...at,
        code: 'PORT_HANDLER',
        message: `${method.toUpperCase()} ${path}: Express-style handler behind the shim. Port it to a native (ctx) handler.`,
        doc: DOCS.handlers,
      }
    }
  }
  const label = inner.getText(module.sf).split('\n')[0]!.slice(0, 48)
  return wrapper === NAMES.compat
    ? { ...at, code: 'PORT_MIDDLEWARE', message: `${label} runs through the shim.`, doc: DOCS.compat }
    : {
        ...at,
        code: 'PORT_MIDDLEWARE',
        message: `${label}: Express-style middleware behind the shim. Port it to (ctx, next).`,
        doc: DOCS.middleware,
      }
}

/**
 * Express-style code nobody claimed.
 *
 * Two shapes. `routes(app)` style files register handlers on a parameter, which
 * the planner cannot trace back to `express()`: those calls are reported as not
 * converted. And a function with `(req, res)` parameters that no registration
 * was matched to (a controller imported through a path the tool did not
 * follow) is read anyway, so that a `res.render()` in it is in the report
 * rather than a surprise at the first request.
 */
export function scanLoose(
  ts: TypeScript,
  module: ModuleInfo,
  judged: Set<TS.Node>,
  knownReceivers: ReadonlySet<string>,
  expressMajor: number | undefined,
): Finding[] {
  const findings: Finding[] = []
  const rootOf = (node: TS.Expression): TS.Expression => {
    let current = unwrap(ts, node)
    while (ts.isCallExpression(current) || ts.isPropertyAccessExpression(current))
      current = unwrap(ts, current.expression)
    return current
  }

  const visit = (node: TS.Node): void => {
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      REGISTERING.has(node.expression.name.text)
    ) {
      const root = rootOf(node.expression.expression)
      const known = ts.isIdentifier(root) && knownReceivers.has(root.text)
      const handlers = node.arguments.map((arg) => unwrap(ts, arg)).filter((arg) => isFunctionNode(ts, arg))
      const express = handlers.filter(
        (fn) => isFunctionNode(ts, fn) && !judged.has(fn) && looksLikeExpress(ts, fn),
      )
      if (!known && express.length > 0) {
        for (const fn of express) judged.add(fn)
        findings.push({
          code: 'UNKNOWN_RECEIVER',
          severity: 'blocker',
          file: module.rel,
          line: lineOf(module, node),
          message: `${node.expression.getText(module.sf).slice(0, 40)}() registers an Express handler on something the tool could not trace to express() or express.Router() in this file (a parameter, a property, a class field). Not converted.`,
          doc: DOCS.migrate,
        })
      }
    }
    if (isFunctionNode(ts, node) && !judged.has(node) && looksLikeExpress(ts, node)) {
      judged.add(node)
      const verdict = analyzeHandler(ts, module, node, { role: 'detached', onRouter: false, expressMajor })
      for (const issue of verdict.issues) {
        if (issue.severity === 'difference') continue // app-wide entries cover these
        findings.push({
          ...issue,
          message:
            issue.severity === 'blocker'
              ? `${issue.message} (The tool did not connect this function to a route. If it is registered through a wrapped call, it fails here at the first request.)`
              : issue.message,
        })
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(module.sf)
  return findings
}
