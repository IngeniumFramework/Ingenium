// The target's package.json: which Express it has, and the two dependencies a
// migrated app needs.

export interface Manifest {
  text: string
  /** The `express` range as written, from dependencies or devDependencies. */
  expressRange: string | undefined
  expressMajor: number | undefined
  /** `"type": "module"`. */
  isModule: boolean
  json: Record<string, unknown>
}

export function readManifest(text: string): Manifest | undefined {
  let json: unknown
  try {
    json = JSON.parse(text)
  } catch {
    return undefined
  }
  if (json === null || typeof json !== 'object' || Array.isArray(json)) return undefined
  const record = json as Record<string, unknown>
  const range = (field: string): string | undefined => {
    const deps = record[field]
    const value =
      deps !== null && typeof deps === 'object' ? (deps as Record<string, unknown>)['express'] : undefined
    return typeof value === 'string' ? value : undefined
  }
  const expressRange = range('dependencies') ?? range('devDependencies')
  // `^4.21.0`, `~5.0.0`, `5`, `npm:express@^5.1.0`: the first number is the major.
  const major =
    expressRange === undefined ? null : /(\d+)(?:\.|$|\s|-)/.exec(expressRange.replace(/^npm:[^@]*@/, ''))
  const parsed = major === null ? undefined : Number(major[1])
  return {
    text,
    expressRange,
    expressMajor: parsed === 4 || parsed === 5 ? parsed : undefined,
    isModule: record['type'] === 'module',
    json: record,
  }
}

/**
 * Returns the new text, or `undefined` when both packages are already there.
 *
 * `express` is never removed: after stage 1 the app still calls
 * `express.json()` and friends through the shim, and the report says when it
 * can go. Nothing is installed either; the report says to run the install.
 */
export function addDependencies(
  manifest: Manifest,
  version: string,
  needsCompat: boolean,
): string | undefined {
  const has = (name: string): boolean =>
    ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies'].some((field) => {
      const deps = manifest.json[field]
      return deps !== null && typeof deps === 'object' && name in (deps as object)
    })
  const wanted = ['ingenium', ...(needsCompat ? ['ingenium-compat'] : [])].filter((name) => !has(name))
  if (wanted.length === 0) return undefined

  const current = manifest.json['dependencies']
  const dependencies: Record<string, unknown> =
    current !== null && typeof current === 'object' && !Array.isArray(current)
      ? { ...(current as object) }
      : {}
  // The same range the scaffolder writes: the packages are released together.
  for (const name of wanted) dependencies[name] = `~${version}`
  const sorted = Object.fromEntries(
    Object.entries(dependencies).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
  )

  const next: Record<string, unknown> = {}
  let placed = false
  for (const [key, value] of Object.entries(manifest.json)) {
    next[key] = key === 'dependencies' ? sorted : value
    if (key === 'dependencies') placed = true
  }
  if (!placed) next['dependencies'] = sorted

  const indent = /^([ \t]+)"/m.exec(manifest.text)?.[1] ?? '  '
  const eol = manifest.text.includes('\r\n') ? '\r\n' : '\n'
  let out = JSON.stringify(next, null, indent)
  if (eol !== '\n') out = out.replace(/\n/g, eol)
  return /\r?\n$/.test(manifest.text) ? out + eol : out
}
