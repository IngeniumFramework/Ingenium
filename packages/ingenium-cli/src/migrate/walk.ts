// Lists the source files of a project without ever leaving its folder.

import { lstat, readdir, realpath } from 'node:fs/promises'
import { join } from 'node:path'

/** Folders that hold dependencies or build output, never hand-written sources. */
const SKIPPED_DIRS: ReadonlySet<string> = new Set([
  'node_modules',
  'bower_components',
  'jspm_packages',
  'dist',
  'build',
  'out',
  'coverage',
])

const SOURCE_EXTENSIONS: ReadonlySet<string> = new Set(['.js', '.cjs', '.mjs', '.ts', '.cts', '.mts'])

/** Above this a file is generated or bundled, and parsing it costs more than it can tell. */
const MAX_SOURCE_BYTES = 2 * 1024 * 1024
/** Stops a run on a folder that is not a project (a home directory, a disk root). */
const MAX_FILES = 20_000

export interface WalkResult {
  /** Source files, relative to the root, `/`-separated, sorted. */
  files: string[]
  /** Every other regular file, same form. Used to find `package.json` and an existing bridge. */
  others: string[]
  /** Symbolic links met on the way. They are named in the report and never opened. */
  links: string[]
  /** Source files left out for their size. */
  oversized: string[]
}

export function extensionOf(name: string): string {
  if (name.endsWith('.d.ts') || name.endsWith('.d.mts') || name.endsWith('.d.cts')) return '.d.ts'
  const dot = name.lastIndexOf('.')
  return dot <= 0 ? '' : name.slice(dot)
}

/**
 * Walks `root` depth first. `readdir` reports what each name IS, so a symbolic
 * link is seen as a link and is not followed: a link is the one way a walk
 * that only ever appends names to `root` could end up outside it.
 */
export async function walkProject(root: string): Promise<WalkResult> {
  const out: WalkResult = { files: [], others: [], links: [], oversized: [] }
  const rootReal = await realpath(root)
  const pending: string[] = ['']
  while (pending.length > 0) {
    const rel = pending.pop()!
    // The folder was a folder when its parent was listed. If it has been
    // swapped for a link since, its real path is no longer below the root, and
    // listing it would read another part of the disk.
    if (rel !== '' && (await realpath(join(root, rel))) !== join(rootReal, rel)) {
      out.links.push(rel)
      continue
    }
    const entries = await readdir(join(root, rel), { withFileTypes: true })
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    for (const entry of entries) {
      const child = rel === '' ? entry.name : `${rel}/${entry.name}`
      if (entry.isSymbolicLink()) {
        out.links.push(child)
        continue
      }
      if (entry.isDirectory()) {
        if (entry.name.startsWith('.') || SKIPPED_DIRS.has(entry.name)) continue
        pending.push(child)
        continue
      }
      if (!entry.isFile()) continue
      if (!SOURCE_EXTENSIONS.has(extensionOf(entry.name))) {
        out.others.push(child)
        continue
      }
      // `lstat`: the entry may have been swapped for a link since `readdir`.
      const stats = await lstat(join(root, child))
      if (!stats.isFile()) continue
      if (stats.size > MAX_SOURCE_BYTES) {
        out.oversized.push(child)
        continue
      }
      out.files.push(child)
      if (out.files.length > MAX_FILES) {
        throw new Error(
          `more than ${MAX_FILES} source files below ${root}: point the command at the project folder`,
        )
      }
    }
  }
  out.files.sort()
  out.others.sort()
  out.links.sort()
  return out
}
