// ingenium-cli entry. Zero runtime deps. Argv parsed by hand.
//
// Subcommands:
//   ingenium new <name> [--bun | --minimal] [--force]
//   ingenium routes
//   ingenium --version | -v
//   ingenium --help    | -h

import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { dirname, resolve } from 'node:path'
import process from 'node:process'

import { scaffold, type TemplateName } from './scaffold.ts'

const HELP = `ingenium: Ingenium project scaffolder

Usage:
  ingenium new <name> [--bun | --minimal] [--force]
  ingenium routes
  ingenium --version
  ingenium --help

Commands:
  new <name>     Scaffold a new Ingenium project at ./<name>.
                 --minimal   bare hello-world template
                 --bun       Bun.serve adapter template
                 --force     write into a non-empty directory, replacing
                             template files (other files are kept)
  routes         (placeholder) print the route table for a project

Examples:
  ingenium new my-api
  ingenium new my-api --minimal
  ingenium new my-api --bun
`

const KNOWN_FLAGS = new Set(['bun', 'minimal', 'force', 'version', 'v', 'help', 'h'])

interface ParsedArgs {
  command: string | undefined
  positionals: string[]
  flags: Set<string>
}

function parseArgs(argv: string[]): ParsedArgs {
  const positionals: string[] = []
  const flags = new Set<string>()
  let command: string | undefined

  for (const arg of argv) {
    if (arg.startsWith('--')) {
      flags.add(arg.slice(2))
    } else if (arg.startsWith('-') && arg.length > 1) {
      flags.add(arg.slice(1))
    } else if (command === undefined) {
      command = arg
    } else {
      positionals.push(arg)
    }
  }

  return { command, positionals, flags }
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

async function main(): Promise<number> {
  const { command, positionals, flags } = parseArgs(process.argv.slice(2))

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
    if (!KNOWN_FLAGS.has(flag)) return usageError(`ingenium: unknown option "${flag}"`)
  }

  switch (command) {
    case 'new':
      return runNew(positionals, flags)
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
