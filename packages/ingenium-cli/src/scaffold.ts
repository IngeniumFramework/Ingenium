// Template materialization. Pure node: APIs, no deps.

import { constants } from 'node:fs'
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
  /**
   * Folder the project is created in: the CLI passes its working directory.
   * Nothing from here down to the target may be a symbolic link, because a
   * link there (the target itself, or the `@scope` folder of a scoped name)
   * would send every template file somewhere else on the disk. Folders above
   * it are the caller's choice and are not checked. Defaults to the parent of
   * the target.
   */
  root?: string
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

// Windows resolves these names to devices in every folder, with or without an
// extension, and drops a trailing dot. Refused on every platform: a project is
// often created on one machine and checked out on another.
const WINDOWS_DEVICE_RE = /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\..*)?$/i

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
  // Per folder the name turns into: `@scope` and `name`.
  for (const segment of name.split('/')) {
    if (WINDOWS_DEVICE_RE.test(segment)) {
      return `"${segment}" is a reserved device name on Windows; pick another name`
    }
    if (segment.endsWith('.')) {
      return `"${segment}" ends in a dot, which Windows drops from folder names; pick another name`
    }
  }
  return undefined
}

export function errorCode(err: unknown): string | undefined {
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

export const LINK_REFUSED = 'refusing to write through a symbolic link'

/**
 * Refuses a symbolic link at the target or at any folder between `root` and
 * the target. `lstat`, not `stat`: the question is what the name is, not where
 * it leads. A dangling link is refused like any other. Stops at the first name
 * that does not exist, since nothing below it can exist either.
 */
export async function assertNoLinkOnTheWay(root: string, target: string): Promise<void> {
  const rel = relative(root, target)
  if (rel === '' || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new Error(`target is not inside ${root}: ${target}`)
  }
  let current = root
  for (const segment of rel.split(sep)) {
    current = join(current, segment)
    let stats
    try {
      stats = await lstat(current)
    } catch (err) {
      if (errorCode(err) === 'ENOENT') return
      throw err
    }
    if (stats.isSymbolicLink()) throw new Error(`${LINK_REFUSED}: ${current}`)
    if (!stats.isDirectory()) throw new Error(`not a directory: ${current}`)
  }
}

/**
 * With `--force` the target may already hold anything, including symlinks that
 * came from a cloned repo. Writing through one would overwrite a file outside
 * the project, so refuse instead of following it.
 */
export async function assertInsideTarget(target: string, file: string): Promise<void> {
  const rel = relative(await realpath(target), await realpath(dirname(file)))
  // `relative()` answers with an absolute path across Windows drives.
  let escapes = rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)
  try {
    if ((await lstat(file)).isSymbolicLink()) escapes = true
  } catch (err) {
    if (errorCode(err) !== 'ENOENT') throw err
  }
  if (escapes) throw new Error(`${LINK_REFUSED}: ${file}`)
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

  // Before the first read or write below the root, so that neither the
  // emptiness check nor `mkdir` looks through a link.
  const root = options.root ?? dirname(target)
  await assertNoLinkOnTheWay(root, target)

  const existing = await listDir(target)
  const force = options.force === true
  if (existing !== undefined && existing.length > 0 && !force) {
    throw new Error(
      `directory already exists and is not empty: ${target} (pass --force to overwrite template files)`,
    )
  }

  await mkdir(target, { recursive: true })
  // Again, now that every folder exists: a link that appeared since the first
  // look is caught before any file is written.
  await assertNoLinkOnTheWay(root, target)

  // `O_EXCL` keeps the non-force path from clobbering a file that appeared
  // after the emptiness check above, and never opens a link. `O_NOFOLLOW` does
  // the same for `--force`, where the file may exist: a link put in place of
  // a template file after the check below fails the open instead of being
  // followed. Windows has no such flag; the check below is all there is.
  const flags =
    constants.O_WRONLY |
    constants.O_CREAT |
    (force ? constants.O_TRUNC : constants.O_EXCL) |
    (constants.O_NOFOLLOW ?? 0)

  for (const [relPath, contents] of Object.entries(files)) {
    const abs = join(target, relPath)
    await mkdir(dirname(abs), { recursive: true })
    await assertInsideTarget(target, abs)
    try {
      await writeFile(abs, substitute(contents, options), { encoding: 'utf8', flag: flags })
    } catch (err) {
      // What `O_NOFOLLOW` answers for a link: ELOOP, or EMLINK on FreeBSD.
      if (errorCode(err) === 'ELOOP' || errorCode(err) === 'EMLINK') {
        throw new Error(`${LINK_REFUSED}: ${abs}`)
      }
      throw err
    }
  }
}
