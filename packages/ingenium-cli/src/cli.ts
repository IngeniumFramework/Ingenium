// ingenium-cli entry. Zero runtime deps. Argv parsed by hand.
//
// Subcommands:
//   ingenium new <name> [--bun | --minimal] [--force]
//   ingenium migrate [dir] [--write] [--typescript=<path>]
//   ingenium routes
//   ingenium --version | -v
//   ingenium --help    | -h

import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { dirname, resolve } from 'node:path'
import process from 'node:process'

import { migrate } from './migrate/index.ts'
import { printable } from './migrate/text.ts'
import { AdvisedError } from './migrate/typescript.ts'
import { scaffold, type TemplateName } from './scaffold.ts'

const HELP = `ingenium: Ingenium project scaffolder and Express migration tool

Usage:
  ingenium new <name> [--bun | --minimal] [--force]
  ingenium migrate [dir] [--write] [--typescript=<path>]
  ingenium routes
  ingenium --version
  ingenium --help

Commands:
  new <name>     Scaffold a new Ingenium project at ./<name>.
                 --minimal   bare hello-world template
                 --bun       Bun.serve adapter template
                 --force     write into a non-empty directory, replacing
                             template files (other files are kept)
  migrate [dir]  Move the Express app in dir (default: .) onto Ingenium.
                 Prints a report and a diff and writes nothing, unless:
                 --write              apply the changes
                 --typescript=<path>  TypeScript package to parse with, when
                                      the project has none installed
  routes         (placeholder) print the route table for a project

Examples:
  ingenium new my-api
  ingenium new my-api --minimal
  ingenium new my-api --bun
  ingenium migrate
  ingenium migrate ./server --write
`

const KNOWN_FLAGS = new Set(['bun', 'minimal', 'force', 'write', 'version', 'v', 'help', 'h'])
/** Options written as `--name=value`. */
const KNOWN_VALUES = new Set(['typescript'])

interface ParsedArgs {
  command: string | undefined
  positionals: string[]
  flags: Set<string>
  values: Map<string, string>
}

function parseArgs(argv: string[]): ParsedArgs {
  const positionals: string[] = []
  const flags = new Set<string>()
  const values = new Map<string, string>()
  let command: string | undefined

  for (const arg of argv) {
    const equals = arg.indexOf('=')
    if (arg.startsWith('--') && equals !== -1) {
      values.set(arg.slice(2, equals), arg.slice(equals + 1))
    } else if (arg.startsWith('--')) {
      flags.add(arg.slice(2))
    } else if (arg.startsWith('-') && arg.length > 1) {
      flags.add(arg.slice(1))
    } else if (command === undefined) {
      command = arg
    } else {
      positionals.push(arg)
    }
  }

  return { command, positionals, flags, values }
}

async function readVersion(): Promise<string> {
  // `..` is the package root from both src/ (tests) and dist/ (published).
  const here = dirname(fileURLToPath(import.meta.url))
  const pkgPath = resolve(here, '..', 'package.json')
  const raw = await readFile(pkgPath, 'utf8')
  const pkg = JSON.parse(raw) as { version?: string }
  if (typeof pkg.version !== 'string') throw new Error(`no version in ${pkgPath}`)
  return pkg.version
}

function pickTemplate(flags: Set<string>): TemplateName {
  if (flags.has('bun')) return 'bun'
  if (flags.has('minimal')) return 'minimal'
  return 'default'
}

/** Argv mistakes print the usage and exit 2, so scripts can tell them from I/O failures. */
function usageError(message: string): number {
  process.stderr.write(`${message}\n\n`)
  process.stderr.write(HELP)
  return 2
}

async function runNew(positionals: string[], flags: Set<string>): Promise<number> {
  const name = positionals[0]
  if (name === undefined || name.length === 0) {
    return usageError('ingenium new: missing project name')
  }
  if (positionals.length > 1) {
    return usageError(`ingenium new: unexpected argument "${positionals[1]}"`)
  }
  if (flags.has('bun') && flags.has('minimal')) {
    return usageError('ingenium new: --bun and --minimal cannot be combined')
  }

  const template = pickTemplate(flags)
  try {
    const cwd = process.cwd()
    await scaffold(resolve(cwd, name), template, {
      force: flags.has('force'),
      projectName: name,
      ingeniumVersion: await readVersion(),
      root: cwd,
    })
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    process.stderr.write(`ingenium new: ${msg}\n`)
    return 1
  }

  const steps = template === 'bun' ? ['bun install', 'bun run dev'] : ['npm install', 'npm run dev']
  process.stdout.write(`Created ${name} (${template} template)\n`)
  process.stdout.write(`\nNext steps:\n  cd ${name}\n${steps.map((s) => `  ${s}\n`).join('')}`)
  return 0
}

/** Flags that only one command understands. Passing one to another command is a mistake, not a no-op. */
const COMMAND_FLAGS: Record<string, readonly string[]> = {
  new: ['bun', 'minimal', 'force'],
  migrate: ['write', 'typescript'],
}

async function runMigrate(positionals: string[], flags: Set<string>, values: Map<string, string>): Promise<number> {
  if (positionals.length > 1) {
    return usageError(`ingenium migrate: unexpected argument "${positionals[1]}"`)
  }
  if (flags.has('typescript') || values.get('typescript') === '') {
    return usageError('ingenium migrate: --typescript needs a path, as in --typescript=./node_modules/typescript')
  }
  try {
    const result = await migrate(positionals[0], {
      write: flags.has('write'),
      cwd: process.cwd(),
      typescript: values.get('typescript'),
      version: await readVersion(),
    })
    process.stdout.write(result.output)
    return result.exitCode
  } catch (err) {
    // The message may quote a path of the project, and a file name can hold
    // escape sequences and line breaks. Advice is the command's own text.
    const msg = printable(err instanceof Error ? err.message : String(err))
    const advice = err instanceof AdvisedError ? err.advice.map((line) => `\n  ${line}`).join('') : ''
    process.stderr.write(`ingenium migrate: ${msg}${advice}\n`)
    return 1
  }
}

async function main(): Promise<number> {
  const { command, positionals, flags, values } = parseArgs(process.argv.slice(2))

  if (flags.has('version') || flags.has('v')) {
    process.stdout.write(`${await readVersion()}\n`)
    return 0
  }

  if (flags.has('help') || flags.has('h') || (command === undefined && flags.size === 0)) {
    process.stdout.write(HELP)
    return 0
  }

  // A mistyped `--minimal` must not silently scaffold the default template.
  for (const flag of flags) {
    // `--typescript` without a value gets its own message from the command.
    if (!KNOWN_FLAGS.has(flag) && !KNOWN_VALUES.has(flag)) return usageError(`ingenium: unknown option "${flag}"`)
  }
  for (const name of values.keys()) {
    if (!KNOWN_VALUES.has(name)) return usageError(`ingenium: unknown option "${name}"`)
  }
  // `ingenium new x --write` must not quietly do something else than asked.
  for (const [owner, names] of Object.entries(COMMAND_FLAGS)) {
    if (owner === command) continue
    const stray = names.find((name) => flags.has(name) || values.has(name))
    if (stray !== undefined && command !== undefined) {
      return usageError(`ingenium ${command}: "--${stray}" is an option of "ingenium ${owner}"`)
    }
  }

  switch (command) {
    case 'new':
      return runNew(positionals, flags)
    case 'migrate':
      return runMigrate(positionals, flags, values)
    case 'routes':
      process.stdout.write(
        'ingenium routes: not implemented yet; coming with the route introspection API\n',
      )
      return 0
    case undefined:
      return usageError('ingenium: missing command')
    default:
      return usageError(`ingenium: unknown command "${command}"`)
  }
}

// `exitCode` instead of `exit()`: piped stdout/stderr is asynchronous on some
// platforms, and an immediate exit can truncate the message.
process.exitCode = await main()
