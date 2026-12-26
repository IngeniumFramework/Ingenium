// Safety properties of `ingenium migrate`: what it must not write, what it
// must not read, and what it must report instead of converting.

import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { bridgeSource } from '../src/migrate/bridge.ts'
import { migrate } from '../src/migrate/index.ts'
import { addDependencies, readManifest } from '../src/migrate/manifest.ts'
import { parseModule } from '../src/migrate/source.ts'
import { applyEdits, unifiedDiff } from '../src/migrate/text.ts'
import { copyFixture, FIXTURES, makeWorkDir, reportedCodes, runMigrate, snapshot } from './migrate-harness.ts'

const require = createRequire(import.meta.url)
const ts = require('typescript') as typeof import('typescript')

const ALL_FIXTURES = readdirSync(FIXTURES).sort()

let work: string
let serial = 0
const fresh = (fixture: string): string => copyFixture(fixture, work, `${fixture}-${++serial}`)

beforeAll(() => {
  work = makeWorkDir()
})
afterAll(() => {
  rmSync(work, { recursive: true, force: true, maxRetries: 5 })
})

/** A one-file Express app, for tests that build their own project. */
const TINY_APP = `const express = require('express')
const app = express()
app.get('/', (req, res) => res.send('hi'))
app.listen(3000)
`
function tinyProject(name: string): string {
  const dir = join(work, `${name}-${++serial}`)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'app.js'), TINY_APP)
  writeFileSync(
    join(dir, 'package.json'),
    '{\n  "name": "tiny",\n  "dependencies": {\n    "express": "^4.21.0"\n  }\n}\n',
  )
  return dir
}

describe('migrate: dry run', () => {
  it.each(ALL_FIXTURES)('writes nothing for %s and shows what it would write', async (fixture) => {
    const dir = fresh(fixture)
    const before = snapshot(dir)
    const { output } = await runMigrate(dir, false)
    expect(snapshot(dir)).toEqual(before)
    expect(output).toContain('(dry run, nothing is written)')
    expect(output).toContain('Run again with --write')
    // A unified diff per changed file, and the new bridge as an added file.
    expect(output).toMatch(/^--- a\/.+\n\+\+\+ b\/.+\n@@ /m)
    expect(output).toMatch(/^--- \/dev\/null\n\+\+\+ b\/(src\/)?express-bridge\.(cjs|mjs|ts)\n/m)
  })

  it('prints a diff that turns the project into what --write produces', async () => {
    const [preview, applied] = [fresh('cjs-basic'), fresh('cjs-basic')]
    const { output } = await runMigrate(preview, false)
    await runMigrate(applied, true)
    // Every "+" line of the diff for app.js is in the written file, every "-" line is gone or still needed elsewhere.
    const diff = output.slice(output.indexOf('--- a/app.js'), output.indexOf('--- /dev/null'))
    const written = readFileSync(join(applied, 'app.js'), 'utf8')
    const added = diff.split('\n').filter((line) => line.startsWith('+') && !line.startsWith('+++'))
    expect(added.length).toBeGreaterThan(20)
    for (const line of added) expect(written).toContain(line.slice(1))
    expect(written).not.toContain('const app = express()')
  })
})

describe('migrate: running it again', () => {
  it.each(ALL_FIXTURES)('changes nothing the second time for %s', async (fixture) => {
    const dir = fresh(fixture)
    const first = await runMigrate(dir, true)
    const after = snapshot(dir)
    const second = await runMigrate(dir, true)
    expect(snapshot(dir)).toEqual(after)
    expect(second.output).toContain('No changes.')
    expect(second.output).not.toContain('--- a/')
    // A dry run on the result agrees.
    const third = await runMigrate(dir, false)
    expect(third.output).toContain('No changes.')
    expect(snapshot(dir)).toEqual(after)
    // What was left for a person the first time is still reported, with the same exit code.
    expect(second.exitCode).toBe(first.exitCode)
  })

  it('keeps the stage 2 list: the same entries before and after the rewrite', async () => {
    const dir = fresh('esm-js')
    const todo = (output: string): string[] =>
      [...output.matchAll(/^ {2}\S+ {2}(PORT_[A-Z_]+)\n {6}(.+)$/gm)].map((m) => `${m[1]} ${m[2]}`).sort()
    const first = todo((await runMigrate(dir, true)).output)
    const second = todo((await runMigrate(dir, true)).output)
    expect(first.length).toBeGreaterThan(15)
    expect(second.map((entry) => entry.split(' ')[0])).toEqual(first.map((entry) => entry.split(' ')[0]))
  })

  it('refreshes a bridge that an older version of the command wrote', async () => {
    const dir = fresh('cjs-basic')
    await runMigrate(dir, true)
    const bridge = join(dir, 'express-bridge.cjs')
    const current = readFileSync(bridge, 'utf8')
    writeFileSync(bridge, current.replace('function hidden(', 'function hiddenOld('))
    const { output } = await runMigrate(dir, true)
    expect(output).toContain('Wrote express-bridge.cjs.')
    expect(readFileSync(bridge, 'utf8')).toBe(current)
  })
})

describe('migrate: stays inside the target folder', () => {
  it('refuses a missing folder and a file', async () => {
    await expect(runMigrate(join(work, 'not-there'), false)).rejects.toThrow('no such directory')
    const dir = tinyProject('file-target')
    await expect(runMigrate(join(dir, 'app.js'), false)).rejects.toThrow('not a directory')
  })

  it('never reads an import that leaves the folder', async () => {
    const outside = join(work, `outside-${++serial}`)
    mkdirSync(outside)
    const router =
      "const express = require('express')\nconst router = express.Router()\nmodule.exports = router\n"
    writeFileSync(join(outside, 'router.js'), router)
    const dir = join(outside, 'project')
    mkdirSync(dir)
    writeFileSync(join(dir, 'package.json'), '{"dependencies":{"express":"^4.21.0"}}\n')
    writeFileSync(
      join(dir, 'app.js'),
      "const express = require('express')\nconst shared = require('../router')\nconst app = express()\napp.use('/shared', shared)\napp.listen(3000)\n",
    )
    const { output } = await runMigrate(dir, true)
    expect(readFileSync(join(outside, 'router.js'), 'utf8')).toBe(router)
    expect(readdirSync(outside).sort()).toEqual(['project', 'router.js'])
    expect(output).toContain('UNVERIFIED_HANDLER')
    expect(output).toContain('../router is outside the folder being migrated')
  })

  it('skips node_modules, build output and dot folders', async () => {
    const dir = tinyProject('skipped-folders')
    for (const folder of ['node_modules/pkg', 'dist', 'build', '.cache', 'coverage']) {
      mkdirSync(join(dir, folder), { recursive: true })
      writeFileSync(join(dir, folder, 'app.js'), TINY_APP)
    }
    const { output } = await runMigrate(dir, true)
    expect(output).toContain('1 file read')
    for (const folder of ['node_modules/pkg', 'dist', 'build', '.cache', 'coverage']) {
      expect(readFileSync(join(dir, folder, 'app.js'), 'utf8')).toBe(TINY_APP)
    }
    expect(readFileSync(join(dir, 'app.js'), 'utf8')).toContain('ingenium()')
  })

  it('does not overwrite a file that sits where the bridge goes', async () => {
    const dir = tinyProject('bridge-in-the-way')
    writeFileSync(join(dir, 'express-bridge.cjs'), '// mine\n')
    const before = snapshot(dir)
    await expect(runMigrate(dir, true)).rejects.toThrow(
      'express-bridge.cjs exists and was not written by this command',
    )
    expect(snapshot(dir)).toEqual(before)
  })
})

// Creating symlinks needs elevated rights on Windows.
describe.skipIf(process.platform === 'win32')('migrate: symbolic links', () => {
  it('refuses a target that is a link', async () => {
    const real = tinyProject('real')
    const link = join(work, `link-${++serial}`)
    symlinkSync(real, link)
    const before = snapshot(real)
    await expect(runMigrate(link, true)).rejects.toThrow('refusing to write through a symbolic link')
    expect(snapshot(real)).toEqual(before)
  })

  it('refuses a link between the working directory and the target', async () => {
    const real = join(work, `nested-${++serial}`)
    mkdirSync(join(real, 'api'), { recursive: true })
    writeFileSync(join(real, 'api', 'app.js'), TINY_APP)
    const cwd = join(work, `cwd-${++serial}`)
    mkdirSync(cwd)
    symlinkSync(real, join(cwd, 'services'))
    await expect(
      migrate('services/api', { write: true, cwd, typescript: undefined, version: '0.0.0' }),
    ).rejects.toThrow('refusing to write through a symbolic link')
    expect(readFileSync(join(real, 'api', 'app.js'), 'utf8')).toBe(TINY_APP)
  })

  it('does not follow a linked file or folder out of the tree', async () => {
    const outside = mkdtempSync(join(tmpdir(), 'ingenium-migrate-outside-'))
    try {
      mkdirSync(join(outside, 'routes'))
      writeFileSync(join(outside, 'routes', 'app.js'), TINY_APP)
      writeFileSync(join(outside, 'linked.js'), TINY_APP)
      const dir = tinyProject('links-inside')
      symlinkSync(join(outside, 'linked.js'), join(dir, 'linked.js'))
      symlinkSync(join(outside, 'routes'), join(dir, 'routes'))
      symlinkSync(join(outside, 'gone'), join(dir, 'dangling.js'))

      const { output } = await runMigrate(dir, true)
      expect(readFileSync(join(outside, 'linked.js'), 'utf8')).toBe(TINY_APP)
      expect(readFileSync(join(outside, 'routes', 'app.js'), 'utf8')).toBe(TINY_APP)
      expect(readdirSync(outside).sort()).toEqual(['linked.js', 'routes'])
      for (const name of ['linked.js', 'routes', 'dangling.js']) {
        expect(output).toContain(`skipped ${name}: symbolic link, not followed`)
      }
      // The real file next to them is still migrated.
      expect(readFileSync(join(dir, 'app.js'), 'utf8')).toContain('ingenium()')
    } finally {
      rmSync(outside, { recursive: true, force: true })
    }
  })

  it('leaves a linked package.json alone and says so', async () => {
    const outside = mkdtempSync(join(tmpdir(), 'ingenium-migrate-outside-'))
    try {
      const manifest = '{"name":"shared","dependencies":{"express":"^4.21.0"}}\n'
      writeFileSync(join(outside, 'package.json'), manifest)
      const dir = join(work, `linked-manifest-${++serial}`)
      mkdirSync(dir)
      writeFileSync(join(dir, 'app.js'), TINY_APP)
      symlinkSync(join(outside, 'package.json'), join(dir, 'package.json'))
      const { output } = await runMigrate(dir, true)
      expect(readFileSync(join(outside, 'package.json'), 'utf8')).toBe(manifest)
      expect(output).toContain('NO_MANIFEST')
      expect(output).toContain('package.json is a symbolic link and was not touched')
    } finally {
      rmSync(outside, { recursive: true, force: true })
    }
  })

  it('does not write through a link that replaces a file after it was read', async () => {
    // What the write guard is for: the file is a regular file when it is read
    // and a link by the time it is written.
    const outside = mkdtempSync(join(tmpdir(), 'ingenium-migrate-outside-'))
    try {
      const victim = join(outside, 'victim.js')
      writeFileSync(victim, TINY_APP)
      const dir = tinyProject('swapped')
      const { writeChangeForTest } = await import('../src/migrate/index.ts')
      rmSync(join(dir, 'app.js'))
      symlinkSync(victim, join(dir, 'app.js'))
      await expect(
        writeChangeForTest(dir, { rel: 'app.js', before: TINY_APP, after: 'changed' }),
      ).rejects.toThrow('symbolic link')
      expect(readFileSync(victim, 'utf8')).toBe(TINY_APP)
    } finally {
      rmSync(outside, { recursive: true, force: true })
    }
  })
})

describe('migrate: what it cannot convert', () => {
  it('reports a file with a syntax error, skips it, and goes on', async () => {
    const dir = fresh('broken-file')
    const broken = readFileSync(join(dir, 'routes', 'broken.js'), 'utf8')
    const result = await runMigrate(dir, true)
    expect(result.exitCode).toBe(3)
    expect(result.output).toMatch(/routes\/broken\.js:\d+ {2}SYNTAX_ERROR/)
    expect(result.output).toContain('The file was skipped')
    expect(readFileSync(join(dir, 'routes', 'broken.js'), 'utf8')).toBe(broken)
    // The router in it stays an Express router, so the app must not mount it as an Ingenium one.
    expect(result.output).toMatch(/app\.js:11 {2}MOUNT_UNCONVERTED/)
    const app = readFileSync(join(dir, 'app.js'), 'utf8')
    expect(app).toContain("app.use('/broken', broken)")
    expect(app).toContain("app.get('/', expressBridge.handler(")
  })

  it('lists every unsupported construct of cjs-unsupported and leaves each line as it was', async () => {
    const dir = fresh('cjs-unsupported')
    const original = readFileSync(join(dir, 'app.js'), 'utf8')
    const result = await runMigrate(dir, true)
    expect(result.exitCode).toBe(3)
    const codes = reportedCodes(result.output)
    for (const code of [
      'APP_SETTING',
      'APP_MEMBER',
      'UNSUPPORTED_MIDDLEWARE',
      'ERROR_MIDDLEWARE_POSITION',
      'ROUTE_ALL',
      'ROUTE_PATH',
      'MIDDLEWARE_AFTER_ROUTES',
      'REQ_UNSUPPORTED_MEMBER',
      'RES_UNSUPPORTED_MEMBER',
      'PARAM_NAME_CONFLICT',
      'MOUNT_UNCONVERTED',
      'USE_PATH',
      'APP_ESCAPES',
      'CREATION',
      'UNKNOWN_RECEIVER',
      'ROUTER_MOUNTED_MIDDLEWARE',
      'MERGE_PARAMS',
    ]) {
      expect(codes, code).toContain(code)
    }

    const migrated = readFileSync(join(dir, 'app.js'), 'utf8')
    const untouched = [
      "app.set('view engine', 'pug')",
      "app.set('trust proxy', 1)",
      "app.enable('strict routing')",
      "app.locals.title = 'Fixture'",
      "app.param('id', (req, res, next, id) => {",
      "app.use(methodOverride('_method'))",
      'app.use((err, req, res, next) => {',
      "app.all('/api/*splat', (req, res, next) => {",
      'app.use((req, res, next) => {',
      "app.get('/private', (req, res) => {",
      "app.get(['/a', '/b'], (req, res) => {",
      "app.use('/admin', admin)",
      "app.use('/legacy', legacy)",
      "app.use(/^\\/re/, (req, res) => res.send('regex mount'))",
      'addLateRoutes(app)',
      'const server = http.createServer(app)',
      "server.listen(app.get('port') || 3000)",
    ]
    for (const line of untouched) {
      expect(original).toContain(line)
      expect(migrated, line).toContain(line)
    }
    // Files whose router could not become an Ingenium router are byte for byte the same.
    for (const file of ['routes/admin.js', 'routes/legacy.js', 'routes/late.js']) {
      expect(readFileSync(join(dir, file), 'utf8')).toBe(
        readFileSync(join(FIXTURES, 'cjs-unsupported', file), 'utf8'),
      )
    }
    // Express 5 has no qs query parser and forwards rejected promises itself.
    expect(codes).not.toContain('QUERY_PARSER')
    expect(codes).not.toContain('ASYNC_ERRORS')
  })

  it('tells apart two apps that have the same name in different functions', async () => {
    const dir = join(work, `scopes-${++serial}`)
    mkdirSync(dir)
    writeFileSync(join(dir, 'package.json'), '{"dependencies":{"express":"^4.21.0","ingenium":"*"}}\n')
    writeFileSync(
      join(dir, 'servers.js'),
      [
        "const express = require('express')",
        "const { ingenium } = require('ingenium')",
        '',
        'function legacy() {',
        '  const app = express()',
        "  app.get('/', (req, res) => res.send('express'))",
        '  return app',
        '}',
        '',
        'function modern() {',
        '  const app = ingenium()',
        "  app.get('/', (ctx) => 'ingenium')",
        '  return app',
        '}',
        '',
        'module.exports = { legacy, modern }',
        '',
      ].join('\n'),
    )
    const result = await runMigrate(dir, true)
    expect(result.exitCode).toBe(0)
    const source = readFileSync(join(dir, 'servers.js'), 'utf8')
    expect(source).toContain(
      "  const app = ingenium()\n  app.get('/', expressBridge.handler((req, res) => res.send('express')))",
    )
    // The native handler is not mistaken for Express code.
    expect(source).toContain("  app.get('/', (ctx) => 'ingenium')")
    expect(source).not.toContain('express()')
  })

  it('reports again, on a later run, what an earlier run had to leave', async () => {
    const dir = fresh('cjs-partial')
    const first = await runMigrate(dir, true)
    const second = await runMigrate(dir, false)
    const blockers = (output: string): string[] => {
      const section = output.slice(
        output.indexOf('Needs a manual change'),
        output.indexOf('\n\n', output.indexOf('Needs a manual change')),
      )
      return [...section.matchAll(/^ {2}(\S+:\d+) {2}([A-Z_]+)$/gm)].map((m) => m[2]!).sort()
    }
    // The handler-level reasons are found again by reading the handlers; the
    // ones that came from how a route was registered are named generically.
    for (const code of [
      'RES_UNSUPPORTED_MEMBER',
      'REQ_UNSUPPORTED_MEMBER',
      'RES_TYPE_LOOKUP',
      'RES_COOKIE_SIGNED',
      'RES_REDIRECT_BACK',
      'REQ_REWRITE',
      'NEXT_ROUTE',
      'ROUTER_REQ_URL',
      'LISTEN_RESULT_USED',
    ]) {
      expect(blockers(first.output), code).toContain(code)
      expect(blockers(second.output), code).toContain(code)
    }
    expect(blockers(second.output)).toContain('LEFT_UNCONVERTED')
    expect(blockers(second.output).length).toBe(blockers(first.output).length)
  })

  it('finds nothing to do in a folder without Express', async () => {
    const dir = join(work, `plain-${++serial}`)
    mkdirSync(dir)
    writeFileSync(join(dir, 'index.js'), "console.log('no server here')\n")
    const result = await runMigrate(dir, true)
    expect(result.exitCode).toBe(0)
    expect(result.output).toContain('No Express app found')
    expect(readdirSync(dir)).toEqual(['index.js'])
  })
})

describe('migrate: Express 4 and 5', () => {
  const app = [
    "const express = require('express')",
    'const app = express()',
    'app.use(express.json())',
    "app.post('/', (req, res) => res.json(req.query))",
    "app.get('/go', (req, res) => res.redirect('/'))",
    "app.get('/code', (req, res) => res.type('js').send('1'))",
    'app.listen(3000)',
    '',
  ].join('\n')
  const projectFor = (range: string | undefined): string => {
    const dir = join(work, `version-${++serial}`)
    mkdirSync(dir)
    writeFileSync(join(dir, 'app.js'), app)
    if (range !== undefined)
      writeFileSync(join(dir, 'package.json'), JSON.stringify({ dependencies: { express: range } }))
    return dir
  }

  it.each([['^4.21.0'], ['^5.1.0'], [undefined]])(
    'wraps the body parser as the compat docs show, whatever the Express (%s)',
    async (range) => {
      const dir = projectFor(range)
      await runMigrate(dir, true)
      expect(readFileSync(join(dir, 'app.js'), 'utf8')).toContain('app.use(expressCompat(express.json()))')
    },
  )

  it('reports for Express 4 what only Express 4 does differently', async () => {
    const codes = reportedCodes((await runMigrate(projectFor('^4.21.0'), true)).output)
    expect(codes).toContain('QUERY_PARSER')
    // Express 4 answers res.type('js') with application/javascript, the shim with text/javascript.
    expect(codes).toContain('RES_TYPE_LOOKUP')
    // The redirect page of the shim is the one Express 4 sends.
    expect(codes).not.toContain('REDIRECT_BODY')
    expect(codes).toContain('REDIRECT_HEAD')
  })

  it('reports for Express 5 what only Express 5 does differently', async () => {
    const codes = reportedCodes((await runMigrate(projectFor('^5.1.0'), true)).output)
    expect(codes).not.toContain('QUERY_PARSER')
    expect(codes).not.toContain('RES_TYPE_LOOKUP')
    expect(codes).toContain('REDIRECT_BODY')
  })

  it('assumes the worse of both when the version is unknown', async () => {
    const codes = reportedCodes((await runMigrate(projectFor(undefined), true)).output)
    for (const code of ['QUERY_PARSER', 'RES_TYPE_LOOKUP', 'REDIRECT_BODY'])
      expect(codes, code).toContain(code)
  })
})

describe('migrate: what the report no longer says, and what it still does', () => {
  const report = async (lines: string[], dependencies: Record<string, string> = {}): Promise<Set<string>> => {
    const dir = join(work, `codes-${++serial}`)
    mkdirSync(dir)
    writeFileSync(
      join(dir, 'app.js'),
      ["const express = require('express')", 'const app = express()', ...lines, 'app.listen(3000)', ''].join(
        '\n',
      ),
    )
    writeFileSync(
      join(dir, 'package.json'),
      JSON.stringify({ dependencies: { express: '^4.21.0', ...dependencies } }),
    )
    return reportedCodes((await runMigrate(dir, false)).output)
  }

  it('has nothing to say about response helpers that now answer as Express does', async () => {
    const codes = await report([
      "app.get('/a', (req, res) => res.redirect(301, '/b'))",
      "app.get('/b', (req, res) => res.type('text/plain').send('b'))",
      "app.get('/c', (req, res) => { res.set('Content-Type', 'text/csv'); res.send('c') })",
      "app.get('/d', (req, res) => res.header({ 'Content-Type': 'application/json' }).end('{}'))",
      "app.get('/e', (req, res) => res.send(Buffer.from('e')))",
      "app.get('/f', (req, res) => res.sendStatus(204))",
      "app.get('/g', (req, res) => res.type('css').send('g'))",
      "app.get('/h', (req, res) => res.type('xml').send('<h/>'))",
      "app.get('/i', (req, res) => res.set('Content-Type', req.query.type).send('i'))",
      "app.use(require('compression')())",
    ])
    for (const gone of [
      'CONTENT_TYPE_CHARSET',
      'SEND_BUFFER',
      'SENDSTATUS_CONTENT_TYPE',
      'COMPRESSION_THRESHOLD',
      'RESPONSE_TRANSFORMERS',
      'RES_TYPE_LOOKUP',
      'EMPTY_RESPONSE_HEADERS',
    ]) {
      expect(codes, gone).not.toContain(gone)
    }
  })

  it.each([
    ["app.get('/a', (req, res) => res.type('png').send('a'))", 'RES_TYPE_LOOKUP'],
    ["app.get('/a', (req, res) => res.type(kind).send('a'))", 'RES_TYPE_LOOKUP'],
    [
      "app.get('/a', (req, res) => res.set('Content-Type', 'text/html; charset=latin1').send('a'))",
      'CONTENT_TYPE_CHARSET',
    ],
    ["app.get('/a', (req, res) => res.set('Content-Type', 'TEXT/PLAIN').end('a'))", 'CONTENT_TYPE_CHARSET'],
    [
      "app.get('/a', (req, res) => { res.writeHead(200, { 'content-type': 'text/plain' }); res.end('a') })",
      'CONTENT_TYPE_CHARSET',
    ],
    ["app.get('/a', (req, res) => { res.writeHead(200); res.end('a') })", 'RESPONSE_BUFFERED'],
    ["app.get('/a', (req, res) => res.json(req.ips))", 'REQ_IPS'],
    [
      "app.get('/a', (req, res) => res.status(204).set('Content-Length', '0').end())",
      'EMPTY_RESPONSE_HEADERS',
    ],
    ["app.use(require('cors')())", 'EMPTY_RESPONSE_HEADERS'],
    ["app.use(require('compression')())", 'ERROR_BOUNDARY_REPLIES'],
    ["app.use(require('compression')())", 'RESPONSE_FRAMING'],
    ["app.use(require('express-session')({ secret: 's' }))", 'MIDDLEWARE_CAVEAT'],
    ["app.use(require('morgan')('dev'))", 'MIDDLEWARE_CAVEAT'],
    ["app.use(require('errorhandler')())", 'UNSUPPORTED_MIDDLEWARE'],
    ["app.use(require('hpp')())", 'UNSUPPORTED_MIDDLEWARE'],
    ["app.use(require('some-unknown-middleware')())", 'UNVERIFIED_MIDDLEWARE'],
    ["app.get('/a', (req, res) => res.redirect('back'))", 'RES_REDIRECT_BACK'],
    ["app.get('/a', (req, res) => res.status(200).render('page'))", 'RES_UNSUPPORTED_MEMBER'],
    ["app.get('/a', (req, res) => res.status(200).type('png').send('a'))", 'RES_TYPE_LOOKUP'],
    ["app.get('/a', (req, res) => res.set('X-A', '1').status(404).sendFile('/x'))", 'RES_UNSUPPORTED_MEMBER'],
  ])('still reports %s as %s', async (line, code) => {
    expect(await report([line])).toContain(code)
  })

  it.each([
    ["app.use(require('passport').initialize())"],
    ["app.use(require('helmet')())"],
    ["app.use(require('express-rate-limit')({ limit: 5 }))"],
    ["app.use(require('response-time')())"],
  ])('has no remark on %s, which the support table lists without a caveat', async (line) => {
    const codes = await report([line])
    for (const code of [
      'MIDDLEWARE_CAVEAT',
      'UNVERIFIED_MIDDLEWARE',
      'UNSUPPORTED_MIDDLEWARE',
      'PASSPORT_PARTIAL',
    ]) {
      expect(codes, code).not.toContain(code)
    }
  })
})

describe('migrate: when the bridge is used', () => {
  const single = (lines: string[]): string => {
    const dir = join(work, `wrap-${++serial}`)
    mkdirSync(dir)
    writeFileSync(
      join(dir, 'app.js'),
      ["const express = require('express')", 'const app = express()', ...lines, 'app.listen(3000)', ''].join(
        '\n',
      ),
    )
    writeFileSync(join(dir, 'package.json'), '{"dependencies":{"express":"^4.21.0"}}\n')
    return dir
  }

  it('adds no bridge to an app whose middleware needs nothing but expressCompat()', async () => {
    const dir = single([
      'app.use(express.json())',
      "app.use((req, res, next) => { res.setHeader('X-Seen', req.params.id || 'none'); next() })",
    ])
    const { output } = await runMigrate(dir, true)
    const source = readFileSync(join(dir, 'app.js'), 'utf8')
    expect(source).toContain('app.use(expressCompat(express.json()))')
    expect(source).toContain("app.use(expressCompat((req, res, next) => { res.setHeader('X-Seen'")
    expect(source).not.toContain('expressBridge')
    expect(readdirSync(dir).sort()).toEqual(['app.js', 'package.json'])
    expect(output).not.toContain('express-bridge')
  })

  it.each([
    ["app.use((req, res, next) => { req.agent = req.get('user-agent'); next() })", 'req.get()'],
    ["app.use((req, res, next) => { res.cookie('seen', '1'); next() })", 'res.cookie()'],
    ["app.use((req, res, next) => { res.clearCookie('seen'); next() })", 'res.clearCookie()'],
    ['app.use((req, res, next) => { audit(req); next() })', 'req handed to other code'],
    ["app.use('/files', express.static('files'))", 'a mount path to strip'],
  ])('uses it for middleware with %s (%s)', async (line) => {
    const dir = single([line])
    await runMigrate(dir, true)
    expect(readFileSync(join(dir, 'app.js'), 'utf8')).toMatch(/expressBridge\.(handler|mount)\(/)
    expect(readdirSync(dir)).toContain('express-bridge.cjs')
  })

  it('uses it for the last function of every route, and expressCompat() for the ones before it', async () => {
    // expressCompat() returns a middleware: Ingenium's types do not take one
    // as a route handler, and it would call a next() that a handler is not given.
    const dir = single([
      'const auth = (req, res, next) => next()',
      "app.get('/a', auth, express.json(), (req, res) => res.send('a'))",
      "app.get('/b', (req, res, next) => next())",
    ])
    await runMigrate(dir, true)
    const source = readFileSync(join(dir, 'app.js'), 'utf8')
    expect(source).toContain(
      "app.get('/a', expressCompat(auth), expressCompat(express.json()), expressBridge.handler((req, res) => res.send('a')))",
    )
    expect(source).toContain("app.get('/b', expressBridge.handler((req, res, next) => next()))")
  })

  it('no longer carries what the shim provides itself', () => {
    for (const flavor of ['cjs', 'esm', 'ts'] as const) {
      const source = bridgeSource(flavor)
      expect(source).not.toContain("'params'")
      expect(source).not.toContain('socket.readable')
      expect(source).not.toContain('_written')
      expect(source).toContain('ctx.written')
    }
  })
})

describe('migrate: package.json', () => {
  it("adds the two packages, sorted, in the file's own indentation, and nothing else", () => {
    const text =
      '{\n\t"name": "x",\n\t"dependencies": {\n\t\t"zod": "^3.0.0",\n\t\t"express": "^4.21.0"\n\t},\n\t"scripts": {}\n}\n'
    const next = addDependencies(readManifest(text)!, '1.2.3', true)!
    expect(next).toBe(
      '{\n\t"name": "x",\n\t"dependencies": {\n\t\t"express": "^4.21.0",\n\t\t"ingenium": "~1.2.3",\n\t\t"ingenium-compat": "~1.2.3",\n\t\t"zod": "^3.0.0"\n\t},\n\t"scripts": {}\n}\n',
    )
    expect(addDependencies(readManifest(next)!, '9.9.9', true)).toBeUndefined()
  })

  it('reads the Express major from the range', () => {
    const major = (range: string): number | undefined =>
      readManifest(JSON.stringify({ dependencies: { express: range } }))!.expressMajor
    expect(major('^4.21.0')).toBe(4)
    expect(major('~5.0.1')).toBe(5)
    expect(major('5')).toBe(5)
    expect(major('npm:express@^5.1.0')).toBe(5)
    expect(major('latest')).toBeUndefined()
  })

  it('never removes express and never installs', async () => {
    const dir = tinyProject('manifest')
    const { output } = await runMigrate(dir, true)
    const manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as {
      dependencies: Record<string, string>
    }
    expect(manifest.dependencies).toEqual({
      express: '^4.21.0',
      ingenium: '~0.0.0',
      'ingenium-compat': '~0.0.0',
    })
    expect(readdirSync(dir).sort()).toEqual(['app.js', 'express-bridge.cjs', 'package.json'])
    expect(output).toContain('not installed')
  })
})

describe('migrate: the shape of the source is kept', () => {
  const single = (source: string, manifest = '{"dependencies":{"express":"^4.21.0"}}\n'): string => {
    const dir = join(work, `shape-${++serial}`)
    mkdirSync(dir)
    writeFileSync(join(dir, 'app.js'), source)
    writeFileSync(join(dir, 'package.json'), manifest)
    return dir
  }

  it('keeps CRLF line endings, in the file and in package.json', async () => {
    const dir = single(
      TINY_APP.replace(/\n/g, '\r\n'),
      '{\r\n  "dependencies": {\r\n    "express": "^4.21.0"\r\n  }\r\n}\r\n',
    )
    await runMigrate(dir, true)
    for (const file of ['app.js', 'package.json']) {
      const text = readFileSync(join(dir, file), 'utf8')
      expect(text.split('\r\n').length, file).toBeGreaterThan(4)
      expect(text.replace(/\r\n/g, '')).not.toContain('\n')
    }
    expect((await runMigrate(dir, true)).output).toContain('No changes.')
  })

  it('mirrors quotes, semicolons and var of the Express import', async () => {
    const dir = single(
      'var express = require("express");\nvar app = express();\napp.use(express.json());\napp.listen(3000);\n',
    )
    await runMigrate(dir, true)
    expect(readFileSync(join(dir, 'app.js'), 'utf8')).toBe(
      [
        'var express = require("express");',
        'var { ingenium } = require("ingenium");',
        'var { expressCompat } = require("ingenium-compat");',
        'var app = ingenium();',
        'app.use(expressCompat(express.json()));',
        'app.listen(3000);',
        '',
      ].join('\n'),
    )
  })

  it('splits app.use(a, b) into one call each, in order, and mounts a router after its guard', async () => {
    const dir = single(
      [
        "const express = require('express')",
        'const app = express()',
        'const api = express.Router()',
        "api.get('/ping', (req, res) => res.send('pong'))",
        'const guard = (req, res, next) => next()',
        '',
        '  app.use(express.json(), express.urlencoded({ extended: false }))',
        "  app.use('/api', guard, api)",
        'app.listen(3000)',
        '',
      ].join('\n'),
    )
    await runMigrate(dir, true)
    const source = readFileSync(join(dir, 'app.js'), 'utf8')
    expect(source).toContain(
      '  app.use(expressCompat(express.json()))\n  app.use(expressCompat(express.urlencoded({ extended: false })))\n',
    )
    expect(source).toContain(
      "  app.use('/api', expressBridge.mount('/api', guard))\n  app.use('/api', api)\n",
    )
  })

  it.each([
    ["app.listen(3000, () => console.log('up'))", "app.listen(3000).then(() => console.log('up'))"],
    [
      "app.listen(3000, 'localhost', () => console.log('up'))",
      "app.listen(3000, 'localhost').then(() => console.log('up'))",
    ],
    // `.then()` passes the listening server; a callback that takes an argument must not receive it.
    [
      'app.listen(3000, (err) => { if (err) throw err })',
      'app.listen(3000).then(() => ((err) => { if (err) throw err })())',
    ],
    ['app.listen(3000, onUp)', 'app.listen(3000).then(() => onUp())'],
    ['app.listen(3000)', 'app.listen(3000)'],
    ['await app.listen(3000)', 'await app.listen(3000)'],
  ])('rewrites %s', async (before, after) => {
    const dir = single(
      `const express = require('express')\nconst app = express()\nfunction onUp() {}\n${before}\n`,
    )
    const result = await runMigrate(dir, true)
    expect(result.exitCode).toBe(0)
    expect(readFileSync(join(dir, 'app.js'), 'utf8')).toContain(`\n${after}\n`)
  })

  it.each([
    ['const server = app.listen(3000)', 'LISTEN_RESULT_USED'],
    ["app.listen(3000, () => {}).on('error', console.error)", 'LISTEN_RESULT_USED'],
    ['app.listen()', 'LISTEN_ARGS'],
    ["app.listen('/tmp/app.sock')", 'LISTEN_ARGS'],
    ['app.listen(3000, 511, () => {})', 'LISTEN_ARGS'],
    ['app.listen(3000, function () { console.log(this.address()) })', 'LISTEN_CALLBACK'],
  ])('leaves %s alone and reports %s', async (statement, code) => {
    const dir = single(`const express = require('express')\nconst app = express()\n${statement}\n`)
    const result = await runMigrate(dir, true)
    expect(result.exitCode).toBe(3)
    expect(reportedCodes(result.output)).toContain(code)
    expect(readFileSync(join(dir, 'app.js'), 'utf8')).toContain(`\n${statement}\n`)
  })

  it('removes the settings that switch off headers Ingenium never sends, and only those', async () => {
    const dir = single(
      [
        "const express = require('express')",
        'const app = express()',
        '',
        "app.disable('x-powered-by')",
        "app.set('etag', false)",
        '',
        "app.get('/', (req, res) => res.send('hi'))",
        '',
      ].join('\n'),
    )
    const result = await runMigrate(dir, true)
    const codes = reportedCodes(result.output)
    expect(readFileSync(join(dir, 'app.js'), 'utf8')).toBe(
      [
        "const { ingenium } = require('ingenium')",
        "const expressBridge = require('./express-bridge.cjs')",
        'const app = ingenium()',
        '',
        "app.get('/', expressBridge.handler((req, res) => res.send('hi')))",
        '',
      ].join('\n'),
    )
    // With the headers already off in Express, there is no difference to report.
    expect(codes).not.toContain('X_POWERED_BY')
    expect(codes).not.toContain('ETAG')
  })
})

describe('migrate: the bridge fits the project', () => {
  const project = (files: Record<string, string>): string => {
    const dir = join(work, `bridge-${++serial}`)
    for (const [rel, text] of Object.entries(files)) {
      mkdirSync(join(dir, rel, '..'), { recursive: true })
      writeFileSync(join(dir, rel), text)
    }
    return dir
  }
  const esmApp = (routes: string): string =>
    `import express from 'express'\nimport routes from '${routes}'\n\nconst app = express()\napp.use('/r', routes)\napp.get('/', (req, res) => res.send('hi'))\napp.listen(3000)\n`
  const esmRoutes =
    "import { Router } from 'express'\n\nconst router = Router()\nrouter.get('/', (req, res) => res.send('r'))\nexport default router\n"

  it('is an .mjs file for a "type": "module" project', async () => {
    const dir = project({
      'package.json': '{"type":"module","dependencies":{"express":"^5.1.0"}}\n',
      'src/app.js': esmApp('./routes.js'),
      'src/routes.js': esmRoutes,
    })
    await runMigrate(dir, true)
    expect(readFileSync(join(dir, 'src/app.js'), 'utf8')).toContain(
      "import * as expressBridge from './express-bridge.mjs'",
    )
    expect(readFileSync(join(dir, 'src/express-bridge.mjs'), 'utf8')).toContain('export function handler(')
  })

  it('is a .js file, imported the way the project imports, when ES modules are compiled', async () => {
    const dir = project({
      'package.json': '{"dependencies":{"express":"^4.21.0"}}\n',
      'src/app.js': esmApp('./routes'),
      'src/routes.js': esmRoutes,
    })
    await runMigrate(dir, true)
    expect(readFileSync(join(dir, 'src/app.js'), 'utf8')).toContain(
      "import * as expressBridge from './express-bridge'",
    )
    expect(readFileSync(join(dir, 'src/express-bridge.js'), 'utf8')).toContain('export function handler(')
    // And it is found again, not written a second time under another name.
    const again = await runMigrate(dir, true)
    expect(again.output).toContain('No changes.')
    expect(readdirSync(join(dir, 'src')).sort()).toEqual(['app.js', 'express-bridge.js', 'routes.js'])
  })

  it('is CommonJS when any file that needs it uses require(), and ES modules import its default', async () => {
    const dir = project({
      'package.json': '{"dependencies":{"express":"^4.21.0"}}\n',
      'app.js': TINY_APP,
      'tools/admin.mjs': esmApp('./routes.mjs').replace('3000', '3001'),
      'tools/routes.mjs': esmRoutes,
    })
    await runMigrate(dir, true)
    expect(readFileSync(join(dir, 'app.js'), 'utf8')).toContain(
      "const expressBridge = require('./express-bridge.cjs')",
    )
    expect(readFileSync(join(dir, 'tools/admin.mjs'), 'utf8')).toContain(
      "import expressBridge from '../express-bridge.cjs'",
    )
    expect(readFileSync(join(dir, 'express-bridge.cjs'), 'utf8')).toContain(
      'module.exports = { handler, mount, fallback, onError }',
    )
  })

  it('is TypeScript, at the top of the sources, with the extension style of the project', async () => {
    const tsApp = (ext: string): string =>
      `import express, { type Request, type Response } from 'express'\nimport { helper } from './lib/helper${ext}'\n\nconst app = express()\napp.get('/', (_req: Request, res: Response) => { res.send(helper()) })\napp.listen(3000)\n`
    const helper = "export function helper(): string {\n  return 'x'\n}\n"
    for (const [ext, specifier] of [
      ['.js', './express-bridge.js'],
      ['.ts', './express-bridge.ts'],
      ['', './express-bridge'],
    ] as const) {
      const dir = project({
        'package.json': '{"type":"module","dependencies":{"express":"^4.21.0"}}\n',
        'src/app.ts': tsApp(ext),
        'src/lib/helper.ts': helper,
      })
      await runMigrate(dir, true)
      expect(readFileSync(join(dir, 'src/app.ts'), 'utf8')).toContain(
        `import * as expressBridge from '${specifier}'`,
      )
      expect(readFileSync(join(dir, 'src/express-bridge.ts'), 'utf8')).toContain(
        'export function handler(fn: ExpressFunction): Bridged {',
      )
    }
  })
})

describe('migrate: the report points at documentation that exists', () => {
  const REPO_ROOT = join(FIXTURES, '..', '..', '..', '..', '..')
  /** GitHub's anchor for a heading. */
  const slug = (heading: string): string =>
    heading
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9 _-]/g, '')
      .replace(/ /g, '-')
  const anchorsOf = (file: string): Set<string> =>
    new Set(
      [...readFileSync(join(REPO_ROOT, file), 'utf8').matchAll(/^#{1,6} (.+)$/gm)].map((m) => slug(m[1]!)),
    )

  it('links every finding to a heading of the guide or the compat matrix', async () => {
    const { DOCS } = await import('../src/migrate/model.ts')
    for (const [name, url] of Object.entries(DOCS)) {
      const match = /\/blob\/main\/([^#]+)(?:#(.+))?$/.exec(url)
      expect(match, name).not.toBeNull()
      const [, file, anchor] = match!
      const anchors = anchorsOf(file!)
      if (anchor !== undefined) expect(anchors, `${name}: #${anchor} in ${file}`).toContain(anchor)
    }
  })

  it('explains every code it can print in the migration guide', () => {
    const guide = readFileSync(join(REPO_ROOT, 'docs', 'migration-guide.md'), 'utf8')
    const sources = ['plan.ts', 'handler.ts', 'scan.ts', 'index.ts']
      .map((file) =>
        readFileSync(join(REPO_ROOT, 'packages', 'ingenium-cli', 'src', 'migrate', file), 'utf8'),
      )
      .join('\n')
    const codes = new Set<string>()
    const patterns = [
      /'(?:blocker|difference|review|todo)',\s*'([A-Z][A-Z0-9_]+)'/g,
      /\bcode: '([A-Z][A-Z0-9_]+)'/g,
      /\b(?:block|add)\(\s*'([A-Z][A-Z0-9_]+)'/g,
    ]
    for (const pattern of patterns) for (const match of sources.matchAll(pattern)) codes.add(match[1]!)
    expect(codes.size).toBeGreaterThan(60)
    // The stage 2 entries and the "look at these" notes explain themselves in the report.
    const selfExplaining = /^(PORT_|UNVERIFIED_|.*_ESCAPES$|DYNAMIC_MEMBER$|NO_MANIFEST$)/
    const missing = [...codes].filter((code) => !selfExplaining.test(code) && !guide.includes(`\`${code}\``))
    expect(missing).toEqual([])

    // And the other way round: the guide explains no code the command stopped printing.
    const section = guide.slice(
      guide.indexOf('### What `ingenium migrate` leaves for you'),
      guide.indexOf('### What `ingenium migrate` cannot see'),
    )
    const documented = [...section.matchAll(/`([A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+|ETAG)`/g)].map((m) => m[1]!)
    expect(documented.length).toBeGreaterThan(50)
    expect(documented.filter((code) => !codes.has(code))).toEqual([])
  })
})

describe('migrate: generated code and text utilities', () => {
  it.each(['cjs', 'esm', 'ts'] as const)('writes a %s bridge that parses and keeps its marker', (flavor) => {
    const source = bridgeSource(flavor)
    const file = `express-bridge.${flavor === 'cjs' ? 'cjs' : flavor === 'esm' ? 'mjs' : 'ts'}`
    expect(parseModule(ts, file, source).syntaxErrors).toEqual([])
    expect(source.startsWith('// express-bridge: generated by "ingenium migrate".')).toBe(true)
    // The type comments of the template are either gone or turned into types.
    expect(source).not.toContain('/*:')
    expect(source.includes(': IngeniumContext<any>')).toBe(flavor === 'ts')
    expect(source.includes('module.exports = { handler, mount, fallback, onError }')).toBe(flavor === 'cjs')
  })

  it('applies insertions in the order they were added and refuses overlaps', () => {
    expect(
      applyEdits('abcdef', [
        { start: 2, end: 2, text: 'X' },
        { start: 2, end: 2, text: 'Y' },
        { start: 4, end: 5, text: '' },
      ]),
    ).toBe('abXYcdf')
    // An insertion and a deletion at the same offset: the insertion lands first.
    expect(
      applyEdits('[a]', [
        { start: 2, end: 3, text: '' },
        { start: 2, end: 2, text: ')' },
      ]),
    ).toBe('[a)')
    expect(() =>
      applyEdits('abcdef', [
        { start: 1, end: 4, text: '' },
        { start: 2, end: 3, text: 'x' },
      ]),
    ).toThrow('overlapping')
  })

  it('renders a unified diff with context and line counts', () => {
    const before = ['one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', ''].join('\n')
    const after = before.replace('five', 'FIVE')
    expect(unifiedDiff('f.txt', before, after)).toBe(
      [
        '--- a/f.txt',
        '+++ b/f.txt',
        '@@ -2,7 +2,7 @@',
        ' two',
        ' three',
        ' four',
        '-five',
        '+FIVE',
        ' six',
        ' seven',
        ' eight',
        '',
      ].join('\n'),
    )
    expect(unifiedDiff('f.txt', before, before)).toBe('')
    expect(unifiedDiff('new.txt', undefined, 'a\nb\n')).toBe(
      '--- /dev/null\n+++ b/new.txt\n@@ -0,0 +1,2 @@\n+a\n+b\n',
    )
  })
})
