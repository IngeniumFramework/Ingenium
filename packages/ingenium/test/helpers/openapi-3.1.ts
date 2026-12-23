/**
 * Structural check of an OpenAPI 3.1 document: the MUST-level rules that apply
 * to what the generator emits. Hand-written because the official JSON Schema
 * can't express the cross-field rules (path templates vs. parameters, unique
 * parameters, equivalent templates), which are the ones a generator breaks.
 *
 * Returns a list of problems, empty for a valid document.
 */
export function openApiProblems(input: unknown): string[] {
  const problems: string[] = []
  const bad = (where: string, what: string): void => { problems.push(`${where}: ${what}`) }
  const isObj = (v: unknown): v is Record<string, unknown> =>
    v !== null && typeof v === 'object' && !Array.isArray(v)

  // Validate what a client receives, not the in-memory object.
  const doc = JSON.parse(JSON.stringify(input)) as Record<string, unknown>

  if (!/^3\.1\.\d+$/.test(String(doc.openapi))) bad('openapi', 'must be 3.1.x')
  const info = doc.info
  if (!isObj(info) || typeof info.title !== 'string' || typeof info.version !== 'string') {
    bad('info', 'title and version are required strings')
  }
  if (!isObj(doc.paths)) return [...problems, 'paths: must be an object']

  const METHODS = new Set(['get', 'put', 'post', 'delete', 'options', 'head', 'patch', 'trace'])
  const ITEM_FIELDS = new Set(['summary', 'description', 'servers', 'parameters', '$ref'])
  const shapes = new Map<string, string>()
  const operationIds = new Set<string>()

  const checkSchema = (where: string, schema: unknown): void => {
    if (typeof schema === 'boolean') return
    if (!isObj(schema)) return bad(where, 'schema must be an object or boolean')
    const type = schema.type
    const TYPES = ['string', 'number', 'integer', 'boolean', 'object', 'array', 'null']
    if (type !== undefined && ![type].flat().every((t) => TYPES.includes(t as string))) {
      bad(where, `unknown schema type ${JSON.stringify(type)}`)
    }
    if (schema.pattern !== undefined) new RegExp(schema.pattern as string, 'u')
    if ('~standard' in schema || '_def' in schema || '_zod' in schema) bad(where, 'leaked validator instance')
  }
  const checkContent = (where: string, content: unknown): void => {
    if (!isObj(content)) return bad(where, 'content must be an object')
    for (const [type, media] of Object.entries(content)) {
      if (!isObj(media)) bad(`${where}.${type}`, 'media type must be an object')
      else if (media.schema !== undefined) checkSchema(`${where}.${type}.schema`, media.schema)
    }
  }

  for (const [path, item] of Object.entries(doc.paths)) {
    if (!path.startsWith('/')) bad(path, 'path must start with /')
    if (/[?#()]/.test(path)) bad(path, 'path contains route syntax or query characters')
    const names = [...path.matchAll(/\{([^{}]*)\}/g)].map((m) => m[1]!)
    if (names.some((n) => n === '')) bad(path, 'empty template expression')
    if (new Set(names).size !== names.length) bad(path, 'template expression appears twice')
    const shape = path.replace(/\{[^{}]*\}/g, '{}')
    if (shapes.has(shape)) bad(path, `equivalent to ${shapes.get(shape)}`)
    shapes.set(shape, path)
    if (!isObj(item)) { bad(path, 'path item must be an object'); continue }

    for (const [key, op] of Object.entries(item)) {
      const where = `${key.toUpperCase()} ${path}`
      if (!METHODS.has(key)) {
        if (!ITEM_FIELDS.has(key) && !key.startsWith('x-')) bad(where, 'unknown path item field')
        continue
      }
      if (!isObj(op)) { bad(where, 'operation must be an object'); continue }

      const seen = new Set<string>()
      const declared = new Set<string>()
      for (const p of (op.parameters ?? []) as Record<string, unknown>[]) {
        if (p.$ref) continue
        const id = `${String(p.in)}:${String(p.name)}`
        if (typeof p.name !== 'string' || p.name === '') bad(where, `parameter ${id} has no name`)
        if (!['query', 'header', 'path', 'cookie'].includes(String(p.in))) bad(where, `parameter ${id}: bad "in"`)
        if (seen.has(id)) bad(where, `duplicate parameter ${id}`)
        seen.add(id)
        if (p.in === 'path') {
          declared.add(p.name as string)
          if (p.required !== true) bad(where, `path parameter ${id} must be required: true`)
          if (!names.includes(p.name as string)) bad(where, `path parameter ${id} is not in the template`)
        }
        if ((p.schema === undefined) === (p.content === undefined)) {
          bad(where, `parameter ${id} needs exactly one of schema and content`)
        }
        if (p.schema !== undefined) checkSchema(`${where} ${id}`, p.schema)
      }
      for (const n of names) if (!declared.has(n)) bad(where, `template {${n}} has no parameter`)

      if (typeof op.operationId === 'string') {
        if (operationIds.has(op.operationId)) bad(where, `duplicate operationId ${op.operationId}`)
        operationIds.add(op.operationId)
      }
      if (op.requestBody !== undefined && !(op.requestBody as { $ref?: string }).$ref) {
        checkContent(`${where} requestBody`, (op.requestBody as { content?: unknown }).content)
      }
      if (!isObj(op.responses) || Object.keys(op.responses).length === 0) {
        bad(where, 'at least one response is required')
        continue
      }
      for (const [status, res] of Object.entries(op.responses)) {
        if (!/^(default|[1-5]\d\d|[1-5]XX)$/.test(status) && !status.startsWith('x-')) bad(where, `bad response key ${status}`)
        if (!isObj(res)) { bad(where, `response ${status} must be an object`); continue }
        if (res.$ref) continue
        if (typeof res.description !== 'string') bad(where, `response ${status} needs a description`)
        if (res.content !== undefined) checkContent(`${where} ${status}`, res.content)
      }
    }
  }

  const schemas = (doc.components as { schemas?: Record<string, unknown> } | undefined)?.schemas ?? {}
  for (const [name, schema] of Object.entries(schemas)) checkSchema(`components.schemas.${name}`, schema)
  return problems
}
