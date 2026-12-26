// `ingenium migrate`: moves an Express app onto Ingenium in two stages.
//
// Stage 1 is mechanical: the app and its routers are created by Ingenium, and
// every Express handler and middleware keeps running, unchanged, behind the
// compat shim. Stage 2 is the report: what is still behind the shim, what
// could not be converted, and what now answers differently.

import { constants } from 'node:fs'
import { lstat, open, realpath, unlink, type FileHandle } from 'node:fs/promises'
import { dirname, isAbsolute, join, posix, relative, resolve, sep } from 'node:path'

import { bridgeSource, bridgeState, type BridgeFlavor } from './bridge.ts'
import { pruneExpressImports } from './imports.ts'
import { addDependencies, readManifest, type Manifest } from './manifest.ts'
import { BRIDGE_BASENAME, DOCS, NAMES, type Finding } from './model.ts'
import { BRIDGE_SPECIFIER, planModule, type ModulePlan, type TableEntry } from './plan.ts'
import { renderReport } from './report.ts'
import { scanLoose, scanWrapped } from './scan.ts'
import { parseModule, unreadable, type FrameworkBinding, type ModuleInfo } from './source.ts'
import { settleProject, type Project } from './survey.ts'
import { applyEdits, printable, unifiedDiff } from './text.ts'
import { loadTypeScript } from './typescript.ts'
import { extensionOf, walkProject } from './walk.ts'
import { assertInsideTarget, assertNoLinkOnTheWay, errorCode, LINK_REFUSED } from '../scaffold.ts'

export interface MigrateOptions {
  /** Apply the changes. Without it nothing on disk is touched. */
  write: boolean
  /** Folder that relative arguments are resolved against. */
  cwd: string
  /** `--typescript=<path>`: a TypeScript package to parse with. */
  typescript: string | undefined
  /** Version of the CLI, which is the version of `ingenium` to depend on. */
  version: string
}

export interface MigrateResult {
  /** 0 done, 3 done but some code could not be converted. Failures throw. */
  exitCode: 0 | 3
  output: string
}

const NO_FOLLOW = constants.O_NOFOLLOW ?? 0

const READ_REFUSED = 'refusing to read through a symbolic link'

/**
 * Opens a file of the project and makes sure, before a byte is read or
 * written, that the handle is on the file at that place below the target.
 *
 * WHY: `O_NOFOLLOW` only looks at the last name of a path. A folder further up
 * that is swapped for a symbolic link while the command runs sends an open,
 * for reading or for writing, to another part of the disk. So the real path of
 * the folder is compared with where the folder has to be, immediately before
 * the open and again after it, and the opened file is compared (device and
 * inode) with the file that is at the real place. Content is read or written
 * only through a handle that passed.
 *
 * This narrows the race and does not close it. Closing it takes `openat` on a
 * directory handle, which Node does not offer: a process that swaps the folder
 * in, out and in again between three system calls still gets through, and a
 * new file is created (empty) before the check can run. That empty file is
 * removed again when it is found outside the target.
 */
async function openInside(root: string, rootReal: string, rel: string, flags: number): Promise<FileHandle> {
  const abs = join(root, rel)
  const place = join(rootReal, rel)
  const folderIsReal = async (): Promise<boolean> => {
    try {
      return (await realpath(dirname(abs))) === dirname(place)
    } catch {
      return false
    }
  }
  const why = flags === constants.O_RDONLY ? READ_REFUSED : LINK_REFUSED
  const refused = (): Error => new Error(`${why}: a folder on the way to ${abs} is a link`)
  if (!(await folderIsReal())) throw refused()
  let handle: FileHandle
  try {
    handle = await open(abs, flags | NO_FOLLOW)
  } catch (err) {
    if (errorCode(err) === 'ELOOP' || errorCode(err) === 'EMLINK') throw new Error(`${why}: ${abs}`)
    throw err
  }
  try {
    const opened = await handle.stat({ bigint: true })
    const there = (await folderIsReal())
      ? await lstat(place, { bigint: true }).catch(() => undefined)
      : undefined
    if (there === undefined || !there.isFile() || there.dev !== opened.dev || there.ino !== opened.ino) {
      if ((flags & constants.O_CREAT) !== 0) await removeStray(abs, opened)
      throw refused()
    }
  } catch (err) {
    await handle.close()
    throw err
  }
  return handle
}

/**
 * Takes away the empty file that `O_CREAT` made when the folder turned out to
 * be a link. Only a file that is provably the one just created (same device
 * and inode as the handle) is removed: deleting by name alone could be turned
 * against a file that was there before.
 */
async function removeStray(abs: string, opened: { dev: bigint; ino: bigint }): Promise<void> {
  try {
    const landed = await realpath(abs)
    const found = await lstat(landed, { bigint: true })
    if (found.isFile() && found.size === 0n && found.dev === opened.dev && found.ino === opened.ino)
      await unlink(landed)
  } catch {
    // Nothing to remove, or not ours to remove.
  }
}

/** Reads a file that the walk saw as a regular file, and refuses if it, or a folder above it, has become a link since. */
async function readText(root: string, rootReal: string, rel: string): Promise<string> {
  const handle = await openInside(root, rootReal, rel, constants.O_RDONLY)
  try {
    return await handle.readFile('utf8')
  } finally {
    await handle.close()
  }
}

const RESOLVE_EXTENSIONS = ['.js', '.cjs', '.mjs', '.ts', '.cts', '.mts']
const TS_FOR_JS: Record<string, string> = { '.js': '.ts', '.mjs': '.mts', '.cjs': '.cts' }

function makeResolver(files: ReadonlySet<string>): Project['resolve'] {
  return (fromRel, specifier) => {
    const base = posix.normalize(posix.join(posix.dirname(fromRel), specifier))
    if (base === '..' || base.startsWith('../') || base.startsWith('/')) return 'outside'
    const candidates = [base, ...RESOLVE_EXTENSIONS.map((ext) => base + ext)]
    // TypeScript sources import `./x.js` and mean `./x.ts`.
    const ext = extensionOf(base)
    const swapped = TS_FOR_JS[ext]
    if (swapped !== undefined) candidates.push(base.slice(0, -ext.length) + swapped)
    for (const index of RESOLVE_EXTENSIONS) candidates.push(`${base}/index${index}`)
    return candidates.find((candidate) => files.has(candidate))
  }
}

function commonDirectory(paths: readonly string[]): string {
  let common = posix.dirname(paths[0]!).split('/')
  for (const path of paths.slice(1)) {
    const parts = posix.dirname(path).split('/')
    let i = 0
    while (i < common.length && i < parts.length && common[i] === parts[i]) i++
    common = common.slice(0, i)
  }
  const joined = common.join('/')
  return joined === '.' ? '' : joined
}

/** How a TypeScript file spells a relative import: `./x.js`, `./x.ts` or `./x`. */
function relativeImportStyle(module: ModuleInfo): string | undefined {
  for (const binding of module.imports.values()) {
    if (!binding.source.startsWith('.')) continue
    const match = /\.([cm]?[jt]s)$/.exec(binding.source)
    return match === null ? '' : match[0].replace(/^\.[cm]?/, '.')
  }
  return undefined
}

interface Bridge {
  rel: string
  flavor: BridgeFlavor
  before: string | undefined
  after: string
}

export async function migrate(
  targetArg: string | undefined,
  options: MigrateOptions,
): Promise<MigrateResult> {
  const root = resolve(options.cwd, targetArg ?? '.')

  // ───── The target folder ───────────────────────────────────────────────
  let stats
  try {
    stats = await lstat(root)
  } catch (err) {
    if (errorCode(err) === 'ENOENT') throw new Error(`no such directory: ${root}`)
    throw err
  }
  if (stats.isSymbolicLink()) throw new Error(`${LINK_REFUSED}: ${root} (pass the real path of the project)`)
  if (!stats.isDirectory()) throw new Error(`not a directory: ${root}`)
  const below = relative(options.cwd, root)
  if (below !== '' && below !== '..' && !below.startsWith(`..${sep}`) && !isAbsolute(below)) {
    // A link between the working directory and the target would point the whole run elsewhere.
    await assertNoLinkOnTheWay(options.cwd, root)
  }

  // Where the target really is. Every later open is checked against it.
  const rootReal = await realpath(root)
  const walk = await walkProject(root)
  const { ts, from: typescriptFrom } = loadTypeScript(root, options.typescript, options.cwd)

  // ───── Read and parse ──────────────────────────────────────────────────
  const skipped: { path: string; why: string }[] = [
    ...walk.links.map((path) => ({ path, why: 'symbolic link, not followed' })),
    ...walk.oversized.map((path) => ({ path, why: 'larger than 2 MiB' })),
  ]
  const findings: Finding[] = []
  const modules = new Map<string, ModuleInfo>()
  let existingBridge: { rel: string; text: string; edited: boolean } | undefined
  for (const rel of walk.files) {
    let text: string
    try {
      text = await readText(root, rootReal, rel)
    } catch (err) {
      // Swapped for a link since the walk listed it. Named, and not read.
      if (err instanceof Error && err.message.startsWith(READ_REFUSED)) {
        skipped.push({
          path: rel,
          why: 'became a symbolic link, or sits behind one, while the command ran; not read',
        })
        continue
      }
      throw err
    }
    const state = posix.basename(rel).startsWith(`${BRIDGE_BASENAME}.`) ? bridgeState(text) : 'not-a-bridge'
    if (state !== 'not-a-bridge') {
      existingBridge = { rel, text, edited: state === 'edited' }
      continue
    }
    let module: ModuleInfo
    try {
      module = parseModule(ts, rel, text)
    } catch (err) {
      // The parser itself gave up (its own recursion, on input far past what
      // people write). One file the tool cannot read must not end the run.
      module = unreadable(
        ts,
        rel,
        text,
        `the parser failed on it: ${err instanceof Error ? err.message : String(err)}`,
      )
    }
    modules.set(rel, module)
    if (module.syntaxErrors.length > 0) findings.push(skippedFile(module))
  }

  let manifest: Manifest | undefined
  const manifestRel = 'package.json'
  if (walk.others.includes(manifestRel)) manifest = readManifest(await readText(root, rootReal, manifestRel))

  const usesExpress = [...modules.values()].some(
    (module) =>
      [...module.imports.values()].some((binding) => binding.source === 'express' && !binding.typeOnly) ||
      module.bindings.some((binding) => binding.framework === 'express'),
  )
  const usesShim =
    existingBridge !== undefined ||
    [...modules.values()].some((module) =>
      [...module.imports.values()].some((binding) => binding.source === 'ingenium-compat'),
    )
  if (!usesExpress && !usesShim) {
    const broken = findings.length > 0 ? renderFindingsOnly(findings) : ''
    return {
      exitCode: findings.length > 0 ? 3 : 0,
      output:
        `ingenium migrate: ${printable(root)}\n  No Express app found in ${walk.files.length} source file${walk.files.length === 1 ? '' : 's'}.\n` +
        skipped.map((file) => `  skipped ${printable(file.path)}: ${file.why}\n`).join('') +
        broken,
    }
  }

  // A file that already uses one of the names the rewrite introduces cannot be
  // rewritten. Settled before planning, because other files need to know that
  // a router defined here stays an Express router.
  for (const module of modules.values()) {
    for (const [name, source] of [
      [NAMES.ingenium, 'ingenium'],
      [NAMES.compat, 'ingenium-compat'],
      [NAMES.bridge, '.'],
    ] as const) {
      if (!module.identifiers.has(name)) continue
      const imported = module.imports.get(name)
      const ours =
        imported !== undefined &&
        (source === '.' ? imported.source.startsWith('.') : imported.source === source)
      if (ours) continue
      for (const binding of module.bindings) {
        if (binding.framework === 'express')
          binding.blocker ??= `the file already uses the name "${name}" for something else; rename it and run again`
      }
    }
  }

  // ───── Plan ────────────────────────────────────────────────────────────
  const project: Project = {
    ts,
    modules,
    resolve: makeResolver(new Set(walk.files)),
    expressMajor: manifest?.expressMajor,
    routeBlocks: new Map(),
    registrations: new Map(),
    pinned: new Map(),
  }
  // A file the planner fails on is taken out and everything is planned again:
  // what other files concluded about its routers no longer holds. It ends,
  // because each round takes one file out.
  let plans: ModulePlan[] = []
  for (;;) {
    settleProject(project)
    plans = []
    let failed: ModuleInfo | undefined
    for (const module of modules.values()) {
      try {
        plans.push(planModule(project, module))
      } catch (err) {
        failed = module
        setAside(
          module,
          `the tool failed on it (${err instanceof Error ? err.message : String(err)}); please report this`,
        )
        findings.push(skippedFile(module))
        break
      }
    }
    if (failed !== undefined) continue
    // An app that turned out to hold something the planner cannot read stays
    // Express as a whole. That changes what is mounted where, so plan again.
    const fresh = new Map<FrameworkBinding, string[]>()
    for (const pin of plans.flatMap((plan) => plan.pins)) {
      if (project.pinned.has(pin.binding)) continue
      const reasons = fresh.get(pin.binding) ?? []
      if (!reasons.includes(pin.reason)) reasons.push(pin.reason)
      fresh.set(pin.binding, reasons)
    }
    if (fresh.size === 0) break
    // Every reason found in this round is kept, so that one run names them all.
    for (const [binding, reasons] of fresh) {
      project.pinned.set(
        binding,
        reasons.length === 1 ? reasons[0]! : reasons.map((reason, i) => `(${i + 1}) ${reason}`).join('. '),
      )
    }
  }

  const judged = new Set<import('typescript').Node>()
  for (const plan of plans) for (const node of plan.judged) judged.add(node)
  for (const plan of plans) {
    findings.push(...plan.findings)
    if (plan.module.syntaxErrors.length > 0) continue
    try {
      const wrapped = scanWrapped(ts, plan.module, judged)
      const loose = scanLoose(ts, plan.module, judged, plan.receivers, project.expressMajor)
      findings.push(...wrapped, ...loose)
    } catch (err) {
      // Reading only: nothing was planned from this, so the plan stands.
      findings.push({
        code: 'NOT_ANALYSED',
        severity: 'blocker',
        file: plan.module.rel,
        line: 1,
        message: `The tool failed while looking for Express code that is not registered on an app (${err instanceof Error ? err.message : String(err)}). What it converted in this file stands; check the rest by hand, and please report this.`,
        doc: DOCS.migrate,
      })
    }
  }

  // ───── The bridge module ───────────────────────────────────────────────
  const importers = plans.filter((plan) => plan.needs.bridge)
  let bridge: Bridge | undefined
  if (existingBridge !== undefined) {
    const ext = extensionOf(existingBridge.rel)
    const flavor: BridgeFlavor = ext === '.cjs' ? 'cjs' : ext === '.mjs' || ext === '.js' ? 'esm' : 'ts'
    // A bridge that somebody changed is theirs. It is not refreshed, and the
    // run says so: code converted now imports it as it is.
    bridge = {
      rel: existingBridge.rel,
      flavor,
      before: existingBridge.text,
      after: existingBridge.edited ? existingBridge.text : bridgeSource(flavor),
    }
    if (existingBridge.edited && existingBridge.text !== bridgeSource(flavor)) {
      findings.push({
        code: 'BRIDGE_EDITED',
        severity: 'blocker',
        file: existingBridge.rel,
        line: 1,
        message:
          'This file is not what the command wrote: it was edited, or it comes from another version of the command without a digest in its first line. It is left as it is and was not brought up to date. To get the current bridge, move your changes aside, delete the file and run the command again.',
        doc: DOCS.migrate,
      })
    }
  } else if (importers.length > 0) {
    const typed = importers.filter((plan) => plan.module.isTs)
    const flavor: BridgeFlavor =
      typed.length > 0 ? 'ts' : importers.some((plan) => plan.importStyle === 'cjs') ? 'cjs' : 'esm'
    const extensions = new Set(typed.map((plan) => extensionOf(plan.module.rel)))
    // `import` in a .js file of a package that is not "type": "module" means
    // the project is compiled (Babel, a bundler). The bridge then has to be a
    // .js file as well, to go through the same build; Node itself would only
    // take ES syntax from an .mjs file there.
    const compiled =
      flavor === 'esm' &&
      manifest?.isModule !== true &&
      importers.some((plan) => extensionOf(plan.module.rel) === '.js')
    const ext =
      flavor === 'cjs'
        ? '.cjs'
        : flavor === 'esm'
          ? compiled
            ? '.js'
            : '.mjs'
          : extensions.size === 1
            ? [...extensions][0]!
            : '.ts'
    const dir = commonDirectory(importers.map((plan) => plan.module.rel))
    const rel = `${dir === '' ? '' : `${dir}/`}${BRIDGE_BASENAME}${ext}`
    if (walk.files.includes(rel) || walk.others.includes(rel) || walk.links.includes(rel)) {
      throw new Error(
        `${rel} exists and was not written by this command; move it out of the way and run again`,
      )
    }
    bridge = { rel, flavor, before: undefined, after: bridgeSource(flavor) }
  }

  const fallbackStyle = ((): string => {
    for (const module of modules.values()) {
      if (!module.isTs) continue
      const style = relativeImportStyle(module)
      if (style !== undefined) return style
    }
    return manifest?.isModule === true ? '.js' : ''
  })()
  const bridgeSpecifier = (plan: ModulePlan): string => {
    const target = bridge!.rel
    let path = posix.relative(posix.dirname(plan.module.rel), target)
    if (!path.startsWith('.')) path = `./${path}`
    const ext = extensionOf(target)
    if (bridge!.flavor !== 'ts' && ext !== '.js') return path
    // TypeScript and compiled projects name the file they import in one of
    // three ways; use the one this file (or failing that, the project) already uses.
    const bare = path.slice(0, -ext.length)
    const style =
      relativeImportStyle(plan.module) ??
      (plan.module.isTs ? fallbackStyle : plan.importStyle === 'esm' ? '.js' : '')
    if (style === '') return bare
    return bare + (style === '.ts' ? ext : ext.replace('t', 'j'))
  }

  // ───── Apply in memory ─────────────────────────────────────────────────
  const changes: { rel: string; before: string | undefined; after: string }[] = []
  if (bridge !== undefined && bridge.before !== bridge.after) {
    changes.push({ rel: bridge.rel, before: bridge.before, after: bridge.after })
  }
  for (const plan of plans) {
    if (plan.edits.length === 0) continue
    const edits = plan.edits.map((edit) => {
      if (!edit.text.includes(BRIDGE_SPECIFIER)) return edit
      let text = edit.text.split(BRIDGE_SPECIFIER).join(bridgeSpecifier(plan))
      // A CommonJS module has no named exports an `import *` can be sure of.
      if (bridge!.flavor === 'cjs')
        text = text.replace(`import * as ${NAMES.bridge} from`, `import ${NAMES.bridge} from`)
      return { ...edit, text }
    })
    const after = pruneExpressImports(ts, plan.module.rel, applyEdits(plan.module.text, edits))
    const check = parseModule(ts, plan.module.rel, after)
    if (check.syntaxErrors.length > 0) {
      // Never write a file the parser rejects. This is a bug in the command, not in the project.
      throw new Error(
        `internal error: the rewrite of ${plan.module.rel} does not parse (line ${check.syntaxErrors[0]!.line}: ${check.syntaxErrors[0]!.message}). Nothing was written. Please report this.`,
      )
    }
    if (after !== plan.module.text) changes.push({ rel: plan.module.rel, before: plan.module.text, after })
  }

  const converted = plans.some((plan) => plan.counts.bindings > 0)
  const needsCompat = plans.some((plan) => plan.needs.compat || plan.needs.bridge) || bridge !== undefined
  let manifestChanged = false
  if (changes.length > 0 || usesShim) {
    if (manifest === undefined) {
      findings.push({
        code: 'NO_MANIFEST',
        severity: 'review',
        file: '',
        line: 0,
        message: walk.links.includes(manifestRel)
          ? 'package.json is a symbolic link and was not touched. Add ingenium and ingenium-compat to the package that owns this code.'
          : 'No readable package.json in the target folder. Add ingenium and ingenium-compat to the package that owns this code.',
        doc: DOCS.migrate,
      })
    } else if (converted) {
      const next = addDependencies(manifest, options.version, needsCompat)
      if (next !== undefined) {
        changes.push({ rel: manifestRel, before: manifest.text, after: next })
        manifestChanged = true
      }
    }
  }

  if (converted) findings.push(...appWideDifferences(plans, project.expressMajor))
  findings.push(...paramNameConflicts(plans))

  // ───── Report ──────────────────────────────────────────────────────────
  changes.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0))
  const counts = { bindings: 0, routes: 0, middleware: 0, errorHandlers: 0, fallbacks: 0 }
  for (const plan of plans) {
    for (const key of Object.keys(counts) as (keyof typeof counts)[]) counts[key] += plan.counts[key]
  }
  let output = renderReport({
    target: root,
    write: options.write,
    typescript: `TypeScript ${ts.version} (${typescriptFrom})`,
    expressRange: manifest?.expressRange,
    scanned: modules.size,
    changed: changes.map((change) => ({ path: change.rel, created: change.before === undefined })),
    counts,
    findings,
    skipped,
    converted,
    manifestChanged,
  })

  if (options.write) {
    for (const change of changes) await writeChange(root, rootReal, change)
  } else if (changes.length > 0) {
    output += '\n' + changes.map((change) => unifiedDiff(change.rel, change.before, change.after)).join('')
  }

  return { exitCode: findings.some((finding) => finding.severity === 'blocker') ? 3 : 0, output }
}

/** The report entry for a file that was not read into a tree. */
function skippedFile(module: ModuleInfo): Finding {
  const first = module.syntaxErrors[0]!
  const rest = { severity: 'blocker', file: module.rel, line: first.line, doc: DOCS.migrate } as const
  const skipped =
    'The file was skipped: nothing in it was converted or checked, and nothing that other files take from it, or that it imports, is converted either.'
  if (module.unanalysable) {
    return { code: 'NOT_ANALYSED', ...rest, message: `Could not be analysed (${first.message}). ${skipped}` }
  }
  return { code: 'SYNTAX_ERROR', ...rest, message: `Could not be parsed (${first.message}). ${skipped}` }
}

/** Takes a file out of the run after the fact: it reads as unparsable from here on. */
function setAside(module: ModuleInfo, why: string): void {
  module.syntaxErrors.unshift({ line: 1, message: why })
  module.unanalysable = true
  for (const binding of module.bindings) binding.blocker ??= `${module.rel} could not be analysed`
}

function renderFindingsOnly(findings: readonly Finding[]): string {
  // Printed without the report renderer, so escaped here.
  return findings
    .map(
      (finding) =>
        `  ${printable(finding.file)}:${finding.line}  ${finding.code}\n      ${printable(finding.message)}\n`,
    )
    .join('')
}

/**
 * Writes one file. An existing file is opened without following links and is
 * only truncated if it still holds what was read: the plan was made for that
 * text, and writing it over anything else would destroy someone's edit.
 */
async function writeChange(
  root: string,
  rootReal: string,
  change: { rel: string; before: string | undefined; after: string },
): Promise<void> {
  await assertPlainFile(root, change.rel)
  const abs = join(root, change.rel)
  await assertInsideTarget(root, abs)
  let handle: FileHandle
  try {
    // Opened read-write and truncated through the handle, because Windows
    // answers EINVAL to `O_WRONLY | O_TRUNC` as a numeric flag.
    handle = await openInside(
      root,
      rootReal,
      change.rel,
      change.before === undefined
        ? constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL
        : constants.O_RDWR,
    )
  } catch (err) {
    if (errorCode(err) === 'EEXIST')
      throw new Error(`${change.rel} appeared while the command was running; it was not overwritten`)
    throw err
  }
  try {
    // One handle for the check and the write: the text that is compared is the
    // text that is replaced, with no moment in between for another file to
    // take the name.
    if (change.before !== undefined) {
      if ((await handle.readFile('utf8')) !== change.before) {
        throw new Error(
          `${change.rel} changed while the command was running; nothing was written to it. Run again.`,
        )
      }
      await handle.truncate(0)
    }
    await handle.write(change.after, 0, 'utf8')
  } finally {
    await handle.close()
  }
}

/**
 * The walk and the read both saw a regular file, but that was a moment ago.
 * `O_NOFOLLOW` covers the last path component where the platform has it; this
 * check is the same refusal with a message, and all there is on Windows.
 */
async function assertPlainFile(root: string, rel: string): Promise<void> {
  let stats
  try {
    stats = await lstat(join(root, rel))
  } catch (err) {
    if (errorCode(err) === 'ENOENT') return
    throw err
  }
  if (stats.isSymbolicLink()) throw new Error(`${LINK_REFUSED}: ${join(root, rel)}`)
}

/** @internal The write guard on its own, for the test that swaps a file for a link. */
export const writeChangeForTest = writeChange

/**
 * Ingenium's router keeps one param name per position: `/users/:id` next to
 * `/users/:userId/posts` makes `app.listen()` throw. Express does not mind, and
 * REST-style apps do this often, usually across files. The full paths are put
 * together here, through every router mount, so the clash is in the report
 * instead of in the first start of the migrated app.
 */
function paramNameConflicts(plans: readonly ModulePlan[]): Finding[] {
  const tables = new Map<FrameworkBinding, TableEntry[]>()
  for (const plan of plans) for (const [binding, rows] of plan.table) tables.set(binding, rows)

  interface Node {
    children: Map<string, Node>
    param: { name: string; file: string; line: number; path: string; node: Node } | undefined
  }
  const findings: Finding[] = []
  const seen = new Set<string>()

  const insert = (root: Node, full: string, file: string, line: number): void => {
    let node = root
    for (const segment of full.split('/').filter((s) => s !== '')) {
      if (!segment.startsWith(':')) {
        let child = node.children.get(segment)
        if (child === undefined)
          node.children.set(segment, (child = { children: new Map(), param: undefined }))
        node = child
        continue
      }
      const name = segment.slice(1)
      if (node.param === undefined) {
        node.param = { name, file, line, path: full, node: { children: new Map(), param: undefined } }
      } else if (node.param.name !== name) {
        const key = `${file}:${line}:${name}`
        if (!seen.has(key)) {
          seen.add(key)
          findings.push({
            code: 'PARAM_NAME_CONFLICT',
            severity: 'blocker',
            file,
            line,
            message: `${full} calls a path position ":${name}" that ${node.param.path} (${node.param.file}:${node.param.line}) calls ":${node.param.name}". Ingenium allows one name per position and refuses to start. Use the same name in both.`,
            doc: DOCS.params,
          })
        }
      }
      node = node.param.node
    }
  }

  const walk = (root: Node, binding: FrameworkBinding, file: string, prefix: string, depth: number): void => {
    if (depth > 8) return
    for (const row of tables.get(binding) ?? []) {
      const full = `${prefix}${row.path === '/' ? '' : row.path.replace(/\/$/, '')}`
      if (row.kind === 'route') insert(root, full === '' ? '/' : full, file, row.line)
      else walk(root, row.binding, row.module.rel, full, depth + 1)
    }
  }

  for (const plan of plans) {
    for (const binding of plan.table.keys()) {
      if (binding.kind !== 'app') continue
      walk({ children: new Map(), param: undefined }, binding, plan.module.rel, '', 0)
    }
  }
  return findings
}

/**
 * What changes for the app as a whole once it runs on Ingenium behind the
 * shim. None of these can be pinned to a line, so they are listed once, each
 * only when the app is in a position to see it.
 */
function appWideDifferences(plans: readonly ModulePlan[], expressMajor: number | undefined): Finding[] {
  const any = (pick: (plan: ModulePlan) => boolean): boolean => plans.some(pick)
  const out: Finding[] = []
  const add = (code: string, message: string, doc: string = DOCS.differences): void => {
    out.push({ code, severity: 'difference', file: '', line: 0, message, doc })
  }

  if (!any((plan) => plan.facts.poweredByOff))
    add('X_POWERED_BY', 'The "X-Powered-By: Express" header is no longer sent.')
  if (!any((plan) => plan.facts.etagOff)) {
    add(
      'ETAG',
      'res.send() and res.json() no longer add an ETag, so a request with If-None-Match gets the full 200 response where Express answered 304.',
    )
  }
  add(
    'HEADER_CASE',
    'Response header names go out in lower case (x-request-id for X-Request-Id). Header names are case-insensitive in HTTP; only a client that compares them letter for letter notices.',
  )
  add(
    'ROUTING_SLASHES',
    'A path with an empty segment (//users, /api//users) gets the 404 from every converted route. Express does the same, with one exception that is lost: a doubled slash exactly where a router is mounted (/api//users with app.use("/api", router)) is answered by Express. Once a handler is ported to ctx this protection is gone: Ingenium\'s own router ignores empty segments, so //users reaches /users.',
  )
  add(
    'ROUTING_CASE',
    'Route paths are matched case-sensitively: /Users does not reach a route registered as /users. Express ignores case unless "case sensitive routing" is on. Paths given to app.use() still ignore case.',
  )
  if (!any((plan) => plan.hasCatchAll)) {
    add(
      'DEFAULT_404',
      'A request no route answers gets Ingenium\'s 404, JSON { error, code }, instead of Express\'s HTML "Cannot GET /path" page with its Content-Security-Policy and X-Content-Type-Options headers.',
      DOCS.notFound,
    )
    add(
      'METHOD_NOT_ALLOWED',
      'A request for a path that exists with another method gets 405 and an Allow header. Express answers 404, or for OPTIONS a 200 that lists the methods.',
      DOCS.notFound,
    )
  }
  add(
    'DEFAULT_ERROR',
    any((plan) => plan.facts.hasErrorHandler)
      ? "An error that the error middleware passes on with next(err) gets Ingenium's JSON { error, code } instead of Express's HTML error page."
      : "There is no error middleware: an error gets Ingenium's JSON { error, code } (the message is hidden when NODE_ENV=production) instead of Express's HTML error page. This includes the 400 and 413 of express.json().",
    DOCS.errors,
  )
  add(
    'BODY_LIMIT',
    'Ingenium refuses request bodies over 2 MiB with a 413 before any middleware reads them. Raise it with ingenium({ maxRequestBytes }) if the app takes larger uploads.',
    DOCS.body,
  )
  add(
    'ERROR_HEADERS',
    "Before Ingenium's error boundary answers (its own 404, 405 and 500, and the error middleware for an error raised inside app.use() middleware), it drops what the failed code had set for its own response: the status, Content-Type and the other Content-* headers, ETag, Last-Modified, Cache-Control, Accept-Ranges and Location. Express leaves them in place. An error raised by a route and answered by the error middleware is not affected.",
    DOCS.errorReplies,
  )
  if (any((plan) => plan.packages.has('cors') || plan.facts.setsContentLength)) {
    add(
      'EMPTY_RESPONSE_HEADERS',
      'A 204 response is sent without Content-Length, as the HTTP specification asks. Express passes on a "Content-Length: 0" that code sets by hand (cors does, on preflight answers).',
    )
  }
  if (expressMajor !== 4 && any((plan) => plan.facts.redirects)) {
    add(
      'REDIRECT_BODY',
      'res.redirect(): to a client that accepts HTML, Express 5 sends a whole page (<!DOCTYPE html>, a title, a body). The shim sends the one paragraph that Express 4 sends. Status, Location and the plain-text answer are the same.',
    )
  }
  if (any((plan) => plan.facts.redirects)) {
    add(
      'REDIRECT_HEAD',
      'A HEAD request to a route that calls res.redirect() gets no Content-Length. Express sends the length of the page a GET would get. Status and Location are the same.',
    )
  }
  if (any((plan) => plan.packages.has('compression'))) {
    add(
      'RESPONSE_FRAMING',
      'A response that compression rewrites is collected and sent with Content-Length. Express sends it chunked, as it is produced. The bytes are the same.',
      DOCS.limits,
    )
    add(
      'ERROR_BOUNDARY_REPLIES',
      'compression does not see what Ingenium\'s error boundary writes: its own 404, 405 and 500, and what the error middleware writes for an error raised inside app.use() middleware (a 400 from express.json(), say). Those answers are not compressed and carry no "Vary: Accept-Encoding". Answers from routes, from handlers registered after the routes and from the error middleware for a route\'s error are compressed as before.',
      DOCS.errorReplies,
    )
  }
  if (expressMajor !== 5 && any((plan) => plan.facts.readsQuery)) {
    add(
      'QUERY_PARSER',
      'req.query is no longer parsed by qs: ?a[b]=1 arrives as { "a[b]": "1" } instead of { a: { b: "1" } }, and ?a[]=1 as { "a[]": "1" }. A repeated key still gives an array.',
      DOCS.query,
    )
  }
  if (expressMajor !== 5 && any((plan) => plan.facts.asyncHandler)) {
    add(
      'ASYNC_ERRORS',
      'A promise rejected by an async handler now reaches the error middleware. Express 4 leaves the request hanging and the rejection unhandled.',
      DOCS.errors,
    )
  }
  return out
}
