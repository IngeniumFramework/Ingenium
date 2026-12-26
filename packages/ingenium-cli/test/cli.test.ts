import { describe, it, expect, afterAll, beforeAll } from 'vitest'
import { spawnSync } from 'node:child_process'
import {
  mkdtempSync,
  rmSync,
  existsSync,
  readFileSync,
  readdirSync,
  mkdirSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = dirname(fileURLToPath(import.meta.url))
const PKG_DIR = resolve(__dirname, '..')
const PKG_PATH = join(PKG_DIR, 'package.json')

interface RunResult {
  status: number
  stdout: string
  stderr: string
}

function runCli(args: string[], cwd?: string): RunResult {
  const result = spawnSync(
    process.execPath,
    [binPath, ...args],
    { cwd: cwd ?? process.cwd(), encoding: 'utf8' },
  )
  return {
    status: result.status ?? -1,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
  }
}

let workDir: string
let installDir: string
let binPath: string

function npm(args: string[], cwd: string): string {
  // npm is a .cmd shim on Windows, which only a shell can start.
  const res = spawnSync('npm', args, { cwd, encoding: 'utf8', shell: process.platform === 'win32' })
  if (res.status !== 0) throw new Error(`npm ${args.join(' ')} failed:\n${res.stdout}\n${res.stderr}`)
  return res.stdout
}

// Every test below runs the bin from a packed tarball installed under a real
// node_modules. Running src/cli.ts directly hid that the published CLI could
// not start at all: Node refuses to strip types for files in node_modules.
beforeAll(() => {
  workDir = mkdtempSync(join(tmpdir(), 'ingenium-cli-test-'))
  installDir = mkdtempSync(join(tmpdir(), 'ingenium-cli-install-'))
  npm(['pack', '--pack-destination', installDir], PKG_DIR)
  const tarball = readdirSync(installDir).find((f) => f.endsWith('.tgz'))
  if (tarball === undefined) throw new Error('npm pack produced no tarball')
  writeFileSync(join(installDir, 'package.json'), '{"name":"install-target","private":true}')
  npm(['install', '--offline', '--no-audit', '--no-fund', `./${tarball}`], installDir)
  binPath = join(installDir, 'node_modules', 'ingenium-cli', 'bin', 'ingenium.mjs')
}, 60_000)

afterAll(() => {
  rmSync(workDir, { recursive: true, force: true })
  rmSync(installDir, { recursive: true, force: true })
})

describe('published tarball', () => {
  it('ships compiled JS and no TypeScript sources', () => {
    const root = join(installDir, 'node_modules', 'ingenium-cli')
    expect(existsSync(join(root, 'dist', 'cli.js'))).toBe(true)
    expect(existsSync(join(root, 'src'))).toBe(false)
    expect(existsSync(join(root, 'test'))).toBe(false)
  })

  it('links the `ingenium` command', () => {
    const link = process.platform === 'win32' ? 'ingenium.cmd' : 'ingenium'
    const res = spawnSync(join(installDir, 'node_modules', '.bin', link), ['--version'], {
      encoding: 'utf8',
      shell: process.platform === 'win32',
    })
    expect(res.stderr).toBe('')
    expect(res.status).toBe(0)
    expect(res.stdout.trim()).toMatch(/^\d+\.\d+\.\d+/)
  })
})

describe('ingenium --version / -v', () => {
  it('prints package version', () => {
    const pkg = JSON.parse(readFileSync(PKG_PATH, 'utf8')) as { version: string }
    const out = runCli(['--version'])
    expect(out.status).toBe(0)
    expect(out.stdout.trim()).toBe(pkg.version)

    const short = runCli(['-v'])
    expect(short.status).toBe(0)
    expect(short.stdout.trim()).toBe(pkg.version)
  })
})

describe('ingenium --help / -h', () => {
  it('prints usage', () => {
    const out = runCli(['--help'])
    expect(out.status).toBe(0)
    expect(out.stdout).toContain('Usage:')
    expect(out.stdout).toContain('ingenium new')
    expect(out.stdout).toContain('--bun')
    expect(out.stdout).toContain('--minimal')
  })

  it('-h prints usage too', () => {
    const out = runCli(['-h'])
    expect(out.status).toBe(0)
    expect(out.stdout).toContain('Usage:')
  })

  it('no args prints help', () => {
    const out = runCli([])
    expect(out.status).toBe(0)
    expect(out.stdout).toContain('Usage:')
  })
})

describe('ingenium routes', () => {
  it('reports the placeholder message', () => {
    const out = runCli(['routes'])
    expect(out.status).toBe(0)
    expect(out.stdout).toContain('not implemented yet')
  })
})

describe('ingenium new <name> (default template)', () => {
  it('scaffolds a full project', () => {
    const out = runCli(['new', 'myapp'], workDir)
    expect(out.status).toBe(0)
    const root = join(workDir, 'myapp')
    expect(existsSync(join(root, 'package.json'))).toBe(true)
    expect(existsSync(join(root, 'tsconfig.json'))).toBe(true)
    expect(existsSync(join(root, '.gitignore'))).toBe(true)
    expect(existsSync(join(root, 'src', 'index.ts'))).toBe(true)
    expect(existsSync(join(root, 'README.md'))).toBe(true)

    const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as {
      name: string
      dependencies: Record<string, string>
      devDependencies: Record<string, string>
      scripts: Record<string, string>
    }
    expect(pkg.name).toBe('myapp')
    expect(pkg.dependencies.ingenium).toBeDefined()
    expect(pkg.devDependencies.tsx).toBeDefined()
    expect(pkg.scripts.dev).toContain('tsx')
    expect(pkg.scripts.start).toContain('tsx')

    const index = readFileSync(join(root, 'src', 'index.ts'), 'utf8')
    expect(index).toContain("from 'ingenium'")
    expect(index).toContain('app.onError')
    expect(index).toContain('ingenium.Router()')
    expect(index).toContain('Hello from myapp')
  })
})

describe('ingenium new <name> --minimal', () => {
  it('scaffolds a minimal project', () => {
    const out = runCli(['new', 'minapp', '--minimal'], workDir)
    expect(out.status).toBe(0)
    const root = join(workDir, 'minapp')
    const index = readFileSync(join(root, 'src', 'index.ts'), 'utf8')
    expect(index).toContain("from 'ingenium'")
    expect(index).toContain('Hello from minapp')
    expect(index).not.toContain('Router')
    expect(index).not.toContain('onError')
  })
})

describe('ingenium new <name> --bun', () => {
  it('scaffolds a bun project', () => {
    const out = runCli(['new', 'bunapp', '--bun'], workDir)
    expect(out.status).toBe(0)
    const root = join(workDir, 'bunapp')
    const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as {
      dependencies: Record<string, string>
      scripts: Record<string, string>
      engines: Record<string, string>
    }
    expect(pkg.dependencies['ingenium-bun']).toBeDefined()
    expect(pkg.scripts.start).toContain('bun')
    expect(pkg.engines.bun).toBeDefined()

    const index = readFileSync(join(root, 'src', 'index.ts'), 'utf8')
    expect(index).toContain("from 'ingenium-bun'")
    expect(index).toContain('ingenium({ transport: new BunAdapter() })')
    expect(index).toContain('app.listen(')
  })
})

describe('ingenium new — overwrite protection', () => {
  it('refuses to overwrite an existing dir', () => {
    const target = join(workDir, 'existing')
    mkdirSync(target, { recursive: true })
    writeFileSync(join(target, 'sentinel.txt'), 'keep me')

    const out = runCli(['new', 'existing'], workDir)
    expect(out.status).not.toBe(0)
    expect(out.stderr).toContain('already exists')
    expect(existsSync(join(target, 'sentinel.txt'))).toBe(true)
  })

  it('accepts an existing empty directory without --force', () => {
    mkdirSync(join(workDir, 'emptydir'))
    const out = runCli(['new', 'emptydir'], workDir)
    expect(out.status).toBe(0)
    expect(existsSync(join(workDir, 'emptydir', 'package.json'))).toBe(true)
  })

  it('overwrites with --force', () => {
    const target = join(workDir, 'forceapp')
    mkdirSync(target, { recursive: true })

    const out = runCli(['new', 'forceapp', '--force'], workDir)
    expect(out.status).toBe(0)
    expect(existsSync(join(target, 'package.json'))).toBe(true)
  })
})

// Creating symlinks needs elevated rights on Windows.
describe.skipIf(process.platform === 'win32')('ingenium new: symbolic links', () => {
  it('never writes through a linked target, with or without --force', () => {
    const outside = mkdtempSync(join(tmpdir(), 'ingenium-cli-outside-'))
    try {
      writeFileSync(join(outside, 'package.json'), '{"name":"victim"}')
      symlinkSync(outside, join(workDir, 'linked'))
      for (const args of [['new', 'linked'], ['new', 'linked', '--force']]) {
        const out = runCli(args, workDir)
        expect(out.status).toBe(1)
        expect(out.stderr).toContain('refusing to write through a symbolic link')
      }
      expect(readdirSync(outside)).toEqual(['package.json'])
      expect(readFileSync(join(outside, 'package.json'), 'utf8')).toBe('{"name":"victim"}')
    } finally {
      rmSync(outside, { recursive: true, force: true })
    }
  })

  it('never writes through a linked @scope folder', () => {
    const outside = mkdtempSync(join(tmpdir(), 'ingenium-cli-outside-'))
    try {
      symlinkSync(outside, join(workDir, '@linked'))
      const out = runCli(['new', '@linked/app'], workDir)
      expect(out.status).toBe(1)
      expect(out.stderr).toContain('refusing to write through a symbolic link')
      expect(readdirSync(outside)).toEqual([])
    } finally {
      rmSync(outside, { recursive: true, force: true })
    }
  })
})

describe('ingenium new: names Windows reserves', () => {
  it.each(['con', 'nul', 'aux', 'com1', 'lpt1', 'con.txt', 'my-api.'])('refuses %s', (name) => {
    const out = runCli(['new', name], workDir)
    expect(out.status).toBe(1)
    expect(out.stderr).toMatch(/reserved device name on Windows|ends in a dot/)
    // Not `existsSync`: on Windows a device name "exists" in every folder.
    expect(readdirSync(workDir)).not.toContain(name)
  })
})

describe('ingenium <unknown>', () => {
  it('errors with a non-zero exit code', () => {
    const out = runCli(['frobnicate'])
    expect(out.status).not.toBe(0)
    expect(out.stderr).toContain('unknown command')
  })
})

describe('ingenium new — missing name', () => {
  it('errors and exits 2', () => {
    const out = runCli(['new'])
    expect(out.status).toBe(2)
    expect(out.stderr).toContain('missing project name')
  })
})

describe('ingenium new: argv validation', () => {
  it.each([
    [['new', 'typo', '--mininal'], 'unknown option "mininal"'],
    [['new', 'both', '--bun', '--minimal'], 'cannot be combined'],
    [['new', 'my', 'api'], 'unexpected argument "api"'],
  ])('%j exits 2 and creates nothing', (args, message) => {
    const out = runCli(args, workDir)
    expect(out.status).toBe(2)
    expect(out.stderr).toContain(message)
    expect(existsSync(join(workDir, args[1] as string))).toBe(false)
  })

  it('rejects a name that would escape the working directory', () => {
    const out = runCli(['new', '../escaped'], workDir)
    expect(out.status).toBe(1)
    expect(out.stderr).toContain('invalid project name')
    expect(existsSync(join(workDir, '..', 'escaped'))).toBe(false)
  })
})

describe('ingenium new: next steps', () => {
  it('prints npm commands for Node templates and bun commands for --bun', () => {
    const node = runCli(['new', 'steps-node'], workDir)
    expect(node.stdout).toContain('cd steps-node\n  npm install\n  npm run dev')
    const bun = runCli(['new', 'steps-bun', '--bun'], workDir)
    expect(bun.stdout).toContain('cd steps-bun\n  bun install\n  bun run dev')
    expect(bun.stdout).not.toContain('npm')
  })
})

// `ingenium migrate` through the installed command. What it converts is covered
// by migrate.test.ts and migrate-differential.test.ts; this is the wiring: the
// bundled build, the flags, the exit codes, and where TypeScript comes from.
describe('ingenium migrate', () => {
  const REPO_TYPESCRIPT = join(PKG_DIR, '..', '..', 'node_modules', 'typescript')
  const APP = "const express = require('express')\nconst app = express()\napp.get('/', (req, res) => res.send('hi'))\napp.listen(3000)\n"
  let serial = 0

  function project(source = APP): string {
    const dir = join(workDir, `migrate-${++serial}`)
    mkdirSync(dir)
    writeFileSync(join(dir, 'app.js'), source)
    writeFileSync(join(dir, 'package.json'), '{\n  "name": "p",\n  "dependencies": {\n    "express": "^4.21.0"\n  }\n}\n')
    return dir
  }

  it('is in the help text', () => {
    const out = runCli(['--help'])
    expect(out.stdout).toContain('ingenium migrate [dir] [--write] [--typescript=<path>]')
  })

  it('says how to supply TypeScript when the project has none, and exits 1', () => {
    const dir = project()
    const out = runCli(['migrate'], dir)
    expect(out.status).toBe(1)
    expect(out.stdout).toBe('')
    expect(out.stderr).toContain('the "typescript" package is needed')
    expect(out.stderr).toContain('npm install --save-dev typescript')
    expect(out.stderr).toContain('--typescript=/path/to/node_modules/typescript')
    expect(readFileSync(join(dir, 'app.js'), 'utf8')).toBe(APP)
  })

  it('says that TypeScript 7 cannot be used, instead of "not found"', () => {
    // The native compiler's package: a version, and no parser to call.
    const fake = (root: string): string => {
      const dir = join(root, 'node_modules', 'typescript')
      mkdirSync(dir, { recursive: true })
      writeFileSync(
        join(dir, 'package.json'),
        JSON.stringify({ name: 'typescript', version: '7.1.2', exports: { '.': './index.js', './package.json': './package.json' } }),
      )
      writeFileSync(join(dir, 'index.js'), "exports.version = '7.1.2'\n")
      return dir
    }
    // Found in the project itself.
    const dir = project()
    fake(dir)
    const inProject = runCli(['migrate'], dir)
    expect(inProject.status).toBe(1)
    expect(inProject.stderr).toContain('TypeScript 7.1.2 was found')
    expect(inProject.stderr).toContain('npm install typescript@5')
    expect(inProject.stderr).not.toContain('was not found')
    // Named on the command line.
    const elsewhere = fake(mkdtempSync(join(workDir, 'ts7-')))
    const explicit = runCli(['migrate', `--typescript=${elsewhere}`], project())
    expect(explicit.status).toBe(1)
    expect(explicit.stderr).toContain('TypeScript 7.1.2 was found')
  })

  it('exits 1 for a --typescript path that holds no compiler', () => {
    const out = runCli(['migrate', `--typescript=${join(workDir, 'nowhere')}`], project())
    expect(out.status).toBe(1)
    expect(out.stderr).toContain('cannot load TypeScript from')
  })

  it('is a dry run by default: prints the report and a diff, writes nothing', () => {
    const dir = project()
    const out = runCli(['migrate', `--typescript=${REPO_TYPESCRIPT}`], dir)
    expect(out.stderr).toBe('')
    expect(out.status).toBe(0)
    expect(out.stdout).toContain('(dry run, nothing is written)')
    expect(out.stdout).toContain('--- a/app.js\n+++ b/app.js\n')
    expect(out.stdout).toContain("+const app = ingenium()")
    expect(readFileSync(join(dir, 'app.js'), 'utf8')).toBe(APP)
    expect(readdirSync(dir).sort()).toEqual(['app.js', 'package.json'])
  })

  it('--write applies the changes to the named folder, and a second run finds nothing to do', () => {
    const dir = project()
    const name = dir.slice(workDir.length + 1)
    const first = runCli(['migrate', name, '--write', `--typescript=${REPO_TYPESCRIPT}`], workDir)
    expect(first.stderr).toBe('')
    expect(first.status).toBe(0)
    expect(first.stdout).toContain('Wrote app.js, express-bridge.cjs, package.json.')
    expect(first.stdout).not.toContain('--- a/app.js')
    const app = readFileSync(join(dir, 'app.js'), 'utf8')
    expect(app).toContain('const app = ingenium()')
    expect(app).toContain("app.get('/', expressBridge.handler((req, res) => res.send('hi')))")
    // The dependency range follows the CLI version, like a scaffolded project.
    const cli = JSON.parse(readFileSync(PKG_PATH, 'utf8')) as { version: string }
    const manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as { dependencies: Record<string, string> }
    expect(manifest.dependencies['ingenium']).toBe(`~${cli.version}`)
    expect(manifest.dependencies['ingenium-compat']).toBe(`~${cli.version}`)
    expect(manifest.dependencies['express']).toBe('^4.21.0')

    const second = runCli(['migrate', name, '--write', `--typescript=${REPO_TYPESCRIPT}`], workDir)
    expect(second.status).toBe(0)
    expect(second.stdout).toContain('No changes.')
    expect(readFileSync(join(dir, 'app.js'), 'utf8')).toBe(app)
  })

  it('finds the TypeScript of the project itself', () => {
    const dir = project()
    mkdirSync(join(dir, 'node_modules'))
    // A junction needs no elevated rights on Windows.
    symlinkSync(REPO_TYPESCRIPT, join(dir, 'node_modules', 'typescript'), 'junction')
    const out = runCli(['migrate'], dir)
    expect(out.stderr).toBe('')
    expect(out.status).toBe(0)
    expect(out.stdout).toContain('parsed with TypeScript')
  })

  it('exits 3 when it had to leave code for a person', () => {
    const dir = project(APP.replace("app.get('/'", "app.set('view engine', 'pug')\napp.get('/'"))
    const out = runCli(['migrate', '--write', `--typescript=${REPO_TYPESCRIPT}`], dir)
    expect(out.status).toBe(3)
    expect(out.stdout).toContain('APP_SETTING')
    expect(out.stdout).toContain('needs a manual change')
    // The rest is converted, the setting is left where it was.
    const app = readFileSync(join(dir, 'app.js'), 'utf8')
    expect(app).toContain("app.set('view engine', 'pug')")
    expect(app).toContain('const app = ingenium()')
  })

  it.each([
    [['migrate', 'a', 'b'], 'unexpected argument "b"'],
    [['migrate', '--typescript'], '--typescript needs a path'],
    [['migrate', '--force'], '"--force" is an option of "ingenium new"'],
    [['migrate', '--wirte'], 'unknown option "wirte"'],
    [['new', 'mixed-up', '--write'], '"--write" is an option of "ingenium migrate"'],
  ])('%j exits 2', (args, message) => {
    const dir = project()
    const out = runCli(args, dir)
    expect(out.status).toBe(2)
    expect(out.stderr).toContain(message)
    expect(readFileSync(join(dir, 'app.js'), 'utf8')).toBe(APP)
    expect(existsSync(join(dir, 'mixed-up'))).toBe(false)
  })

  it('exits 1 for a folder that does not exist', () => {
    const out = runCli(['migrate', 'no-such-folder', `--typescript=${REPO_TYPESCRIPT}`], workDir)
    expect(out.status).toBe(1)
    expect(out.stderr).toContain('no such directory')
  })

  it('escapes control characters of a path in an error message', () => {
    const out = runCli(['migrate', 'no\u001b[2Ksuch\nfolder', `--typescript=${REPO_TYPESCRIPT}`], workDir)
    expect(out.status).toBe(1)
    expect(out.stderr).toContain('no\\x1b[2Ksuch\\x0afolder')
    // One line, and nothing a terminal would act on.
    expect(out.stderr.trimEnd().split('\n')).toHaveLength(1)
    expect(out.stderr).not.toMatch(/[\u0000-\u0009\u000b-\u001f\u007f]/)
  })
})
