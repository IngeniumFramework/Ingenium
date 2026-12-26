// Second pass over a rewritten file: drops what is no longer used from the
// Express import, so the result does not carry dead bindings.

import type * as TS from 'typescript'

import { isValueReference } from './handler.ts'
import { parseModule, requiredModule, unwrap } from './source.ts'
import { applyEdits, type Edit } from './text.ts'
import type { TypeScript } from './typescript.ts'

/**
 * Removes Express import bindings that the rewrite left without a reader.
 *
 * WHY a second parse instead of counting during planning: whether `express`
 * is still used depends on every edit in the file (`express.json()` stays,
 * `express()` goes), and reading the finished text is the one way to be sure.
 * A name that is still mentioned anywhere, in a type or shadowed in a nested
 * scope, is kept: an unused import is harmless, a missing one is not.
 */
export function pruneExpressImports(ts: TypeScript, rel: string, text: string): string {
  const module = parseModule(ts, rel, text)
  if (module.syntaxErrors.length > 0) return text

  const used = new Set<string>()
  const visit = (node: TS.Node): void => {
    if (ts.isIdentifier(node) && !isDeclarationOfImport(ts, node)) {
      const parent = node.parent
      const isType =
        parent !== undefined &&
        (ts.isTypeReferenceNode(parent) ||
          ts.isQualifiedName(parent) ||
          ts.isExpressionWithTypeArguments(parent))
      if (isType || isValueReference(ts, node)) used.add(node.text)
    }
    ts.forEachChild(node, visit)
  }
  visit(module.sf)

  const edits: Edit[] = []
  const source = (node: TS.Node): string => text.slice(node.getStart(module.sf), node.end)
  const removeStatement = (statement: TS.Statement): void => {
    const start = statement.getStart(module.sf)
    const newline = text.indexOf('\n', statement.end)
    const lineEnd = newline === -1 ? text.length : newline + 1
    const alone = text.slice(statement.end, lineEnd).trim() === ''
    edits.push({ start, end: alone ? lineEnd : statement.end, text: '' })
  }

  for (const statement of module.sf.statements) {
    if (ts.isImportDeclaration(statement)) {
      if (!ts.isStringLiteralLike(statement.moduleSpecifier) || statement.moduleSpecifier.text !== 'express')
        continue
      const clause = statement.importClause
      if (clause === undefined) continue
      const named = clause.namedBindings
      const keepDefault = clause.name !== undefined && used.has(clause.name.text)
      const keepNamespace = named !== undefined && ts.isNamespaceImport(named) && used.has(named.name.text)
      const elements = named !== undefined && ts.isNamedImports(named) ? [...named.elements] : []
      const kept = elements.filter((element) => used.has(element.name.text))
      const before =
        (clause.name !== undefined ? 1 : 0) +
        (named !== undefined && ts.isNamespaceImport(named) ? 1 : 0) +
        elements.length
      const after = (keepDefault ? 1 : 0) + (keepNamespace ? 1 : 0) + kept.length
      if (after === before) continue
      if (after === 0) {
        removeStatement(statement)
        continue
      }
      // Only types left: say so, or the import would still load express at run time.
      const typesOnly =
        !clause.isTypeOnly && !keepDefault && !keepNamespace && kept.every((element) => element.isTypeOnly)
      const names = kept.map((element) =>
        typesOnly ? source(element).replace(/^type\s+/, '') : source(element),
      )
      const parts: string[] = []
      if (keepDefault) parts.push(clause.name!.text)
      if (keepNamespace) parts.push(source(named!))
      if (names.length > 0) parts.push(`{ ${names.join(', ')} }`)
      const semicolon = source(statement).trimEnd().endsWith(';') ? ';' : ''
      const keyword = clause.isTypeOnly || typesOnly ? 'import type' : 'import'
      edits.push({
        start: statement.getStart(module.sf),
        end: statement.end,
        text: `${keyword} ${parts.join(', ')} from ${source(statement.moduleSpecifier)}${semicolon}`,
      })
    } else if (ts.isImportEqualsDeclaration(statement)) {
      const reference = statement.moduleReference
      const isExpress =
        ts.isExternalModuleReference(reference) &&
        ts.isStringLiteralLike(reference.expression) &&
        reference.expression.text === 'express'
      if (isExpress && !used.has(statement.name.text)) removeStatement(statement)
    } else if (ts.isVariableStatement(statement) && statement.declarationList.declarations.length === 1) {
      const declaration = statement.declarationList.declarations[0]!
      if (declaration.initializer === undefined) continue
      if (requiredModule(ts, unwrap(ts, declaration.initializer)) !== 'express') continue
      if (ts.isIdentifier(declaration.name)) {
        if (!used.has(declaration.name.text)) removeStatement(statement)
      } else if (ts.isObjectBindingPattern(declaration.name)) {
        const elements = [...declaration.name.elements]
        const kept = elements.filter(
          (element) => !ts.isIdentifier(element.name) || used.has(element.name.text),
        )
        if (kept.length === elements.length) continue
        if (kept.length === 0) removeStatement(statement)
        else {
          edits.push({
            start: declaration.name.getStart(module.sf),
            end: declaration.name.end,
            text: `{ ${kept.map(source).join(', ')} }`,
          })
        }
      }
    }
  }
  return edits.length === 0 ? text : applyEdits(text, edits)
}

/** The name an import introduces, which is not a use of it. */
function isDeclarationOfImport(ts: TypeScript, id: TS.Identifier): boolean {
  const parent = id.parent
  if (parent === undefined) return false
  if (ts.isImportClause(parent) || ts.isNamespaceImport(parent) || ts.isImportSpecifier(parent)) return true
  if (ts.isImportEqualsDeclaration(parent)) return parent.name === id
  if (ts.isBindingElement(parent) || ts.isVariableDeclaration(parent)) return parent.name === id
  return false
}
