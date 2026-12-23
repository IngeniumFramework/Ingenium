// Template materialization. Pure node: APIs, no deps.

import { lstat, mkdir, readdir, realpath, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, sep } from 'node:path'

import { defaultTemplate } from './templates/default.ts'
import { minimalTemplate } from './templates/minimal.ts'
import { bunTemplate } from './templates/bun.ts'

export type TemplateName = 'default' | 'minimal' | 'bun'

export interface ScaffoldOptions {
  force?: boolean
  projectName: string
  /**
   * Version of the ingenium packages the generated project depends on. The CLI
   * passes its own version (all packages are released in lockstep), so a new
   * release can never hand out a stale pin the way a hardcoded one did.
   */
  ingeniumVersion: string
}

type FileMap = Record<string, string>

const TEMPLATES: Record<TemplateName, FileMap> = {
  default: defaultTemplate,
  minimal: minimalTemplate,
  bun: bunTemplate,
}

// The npm rules for new package names, minus the few legal-but-odd leading
// characters (`-`, `~`). Requiring an alphanumeric first character is also what
// rules out `.`, `..`, absolute paths and drive letters, so a valid name can
// only ever resolve to a directory below the current one.
const NAME_RE = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/
const MAX_NAME_LENGTH = 214

/** Returns a human-readable problem, or `undefined` when the name is usable. */
export function validateProjectName(name: string): string | undefined {
  if (name.length > MAX_NAME_LENGTH) {
    return `project name is longer than ${MAX_NAME_LENGTH} characters`
  }
  if (!NAME_RE.test(name)) {
    const suggestion = name
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, '-')
      .replace(/^[^a-z0-9]+|[^a-z0-9]+$/g, '')
    return (
      `invalid project name ${JSON.stringify(name)}: use lowercase letters, digits, ` +
      '"-", "_" and ".", starting with a letter or digit' +
      (suggestion.length > 0 && suggestion.length <= MAX_NAME_LENGTH
        ? ` (try "${suggestion}")`
        : '')
    )
  }
  if (name === 'node_modules' || name === 'favicon.ico') {
    return `"${name}" is a reserved package name`
  }
  return undefined
}

function errorCode(err: unknown): string | undefined {
  return (err as NodeJS.ErrnoException | undefined)?.code
}

/** `undefined` when the path does not exist; every other failure propagates. */
async function listDir(p: string): Promise<string[] | undefined> {
  try {
    return await readdir(p)
  } catch (err) {
    if (errorCode(err) === 'ENOENT') return undefined
    if (errorCode(err) === 'ENOTDIR') throw new Error(`not a directory: ${p}`)
    throw err
  }
}

function substitute(contents: string, options: ScaffoldOptions): string {
  // Function replacers: a replacement STRING would expand `$&` and friends.
  return contents
    .replace(/\$\{NAME\}/g, () => options.projectName)
    .replace(/\$\{INGENIUM_VERSION\}/g, () => options.ingeniumVersion)
}

/**
 * With `--force` the target may already hold anything, including symlinks that
 * came from a cloned repo. Writing through one would overwrite a file outside
 * the project, so refuse instead of following it.
 */
async function assertInsideTarget(target: string, file: string): Promise<void> {
  const rel = relative(await realpath(target), await realpath(dirname(file)))
  // `relative()` answers with an absolute path across Windows drives.
  let escapes = rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)
  try {
    if ((await lstat(file)).isSymbolicLink()) escapes = true
  } catch (err) {
    if (errorCode(err) !== 'ENOENT') throw err
  }
  if (escapes) throw new Error(`refusing to write through a symbolic link: ${file}`)
}

export async function scaffold(
  target: string,
  template: TemplateName,
  options: ScaffoldOptions,
): Promise<void> {
  const files = TEMPLATES[template]
  if (files === undefined) {
    throw new Error(`unknown template "${template}"`)
  }

  const problem = validateProjectName(options.projectName)
  if (problem !== undefined) throw new Error(problem)

  // npm cannot install a package into a project of the same name.
  const pkg = JSON.parse(files['package.json'] ?? '{}') as Record<string, unknown>
  const deps = { ...(pkg.dependencies as object), ...(pkg.devDependencies as object) }
  if (Object.hasOwn(deps, options.projectName)) {
    throw new Error(
      `project name "${options.projectName}" is also a dependency of the template; pick another name`,
    )
  }

  const existing = await listDir(target)
  const force = options.force === true
  if (existing !== undefined && existing.length > 0 && !force) {
    throw new Error(
      `directory already exists and is not empty: ${target} (pass --force to overwrite template files)`,
    )
  }

  await mkdir(target, { recursive: true })

  for (const [relPath, contents] of Object.entries(files)) {
    const abs = join(target, relPath)
    await mkdir(dirname(abs), { recursive: true })
    await assertInsideTarget(target, abs)
    // `wx` keeps the non-force path from clobbering a file that appeared after
    // the emptiness check above.
    await writeFile(abs, substitute(contents, options), {
      encoding: 'utf8',
      flag: force ? 'w' : 'wx',
    })
  }
}
