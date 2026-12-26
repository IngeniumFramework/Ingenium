// Doctored tarball listings for check-tarball.mjs. No network, no build:
//
//   node --test .github/scripts/check-tarball.test.mjs
//
// Each case copies the real package.json of a package into a temporary folder,
// optionally edits it, and hands the gate a file list in the shape of
// `npm pack --json`.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { after, test } from 'node:test'
import { fileURLToPath } from 'node:url'

const GATE = fileURLToPath(new URL('./check-tarball.mjs', import.meta.url))
const REPO = join(dirname(GATE), '..', '..')
const scratch = mkdtempSync(join(tmpdir(), 'check-tarball-'))
after(() => rmSync(scratch, { recursive: true, force: true }))

const LIBRARIES = ['ingenium', 'ingenium-auth', 'ingenium-bun', 'ingenium-compat', 'ingenium-otel', 'ingenium-redis']
const LIBRARY_FILES = [
  'LICENSE',
  'README.md',
  'package.json',
  'dist/index.cjs',
  'dist/index.cjs.map',
  'dist/index.d.cts',
  'dist/index.d.ts',
  'dist/index.js',
  'dist/index.js.map',
  'src/index.ts',
  'src/jwt/verify.ts',
  'src/transport/http2-helpers.ts',
]
const CLI_FILES = ['LICENSE', 'README.md', 'bin/ingenium.mjs', 'dist/cli.js', 'package.json']
// The core package has a second entry point, `ingenium/client`.
const CORE_FILES = [
  ...LIBRARY_FILES,
  'dist/client.cjs',
  'dist/client.d.cts',
  'dist/client.d.ts',
  'dist/client.js',
]
const filesOf = (name) =>
  name === 'ingenium-cli' ? CLI_FILES : name === 'ingenium' ? CORE_FILES : LIBRARY_FILES

let counter = 0
function run(name, { files = filesOf(name), edit, shape = (info) => [info] } = {}) {
  const dir = join(scratch, String(counter++))
  const pkg = JSON.parse(readFileSync(join(REPO, 'packages', name, 'package.json'), 'utf8'))
  const info = { name, version: pkg.version, files: files.map((path) => ({ path })) }
  edit?.(pkg, info)
  mkdirSync(join(dir, 'packages', name), { recursive: true })
  writeFileSync(join(dir, 'packages', name, 'package.json'), JSON.stringify(pkg))
  writeFileSync(join(dir, 'pack.json'), JSON.stringify(shape(info)))
  const result = spawnSync(process.execPath, [GATE, 'pack.json'], { cwd: dir, encoding: 'utf8' })
  return { status: result.status, out: result.stdout + result.stderr }
}

const fails = (label, name, options, expected) =>
  test(`fails: ${label}`, () => {
    const { status, out } = run(name, options)
    assert.equal(status, 1, out)
    assert.match(out, expected)
  })

for (const name of [...LIBRARIES, 'ingenium-cli']) {
  test(`passes: ${name} as published`, () => {
    const { status, out } = run(name)
    assert.equal(status, 0, out)
    assert.match(out, / 0 problem\(s\)/)
  })
}
test('passes: the object form of npm pack --json', () => {
  const { status, out } = run('ingenium-auth', { shape: (info) => ({ [info.name]: info }) })
  assert.equal(status, 0, out)
})

const AUTH = 'ingenium-auth'
const without = (...gone) => ({ files: LIBRARY_FILES.filter((f) => !gone.some((g) => f.startsWith(g))) })
const withFile = (f) => ({ files: [...LIBRARY_FILES, f] })

// Entry points.
fails('dist/index.cjs missing', AUTH, without('dist/index.cjs'), /missing entry point: dist\/index\.cjs/)
fails('dist/index.d.ts missing', AUTH, without('dist/index.d.ts'), /missing entry point: dist\/index\.d\.ts/)
fails('dist/index.d.cts missing', AUTH, without('dist/index.d.cts'), /missing entry point: dist\/index\.d\.cts/)
fails('whole dist/ missing', AUTH, without('dist/'), /missing entry point: dist\/index\.js/)
fails('cli: bin target missing', 'ingenium-cli', { files: CLI_FILES.filter((f) => f !== 'bin/ingenium.mjs') }, /missing entry point: bin\/ingenium\.mjs/)
fails('core: the client entry point missing', 'ingenium', { files: LIBRARY_FILES }, /missing entry point: dist\/client\.js/)
fails('exports pattern that matches no file', AUTH, {
  edit: (pkg) => { pkg.exports['./x/*'] = './dist/x/*.js' },
}, /no file matches entry point: dist\/x\/\*\.js/)
fails('typesVersions pointing at a missing file', AUTH, {
  edit: (pkg) => { pkg.typesVersions = { '*': { '*': ['dist/missing.d.ts'] } } },
}, /missing entry point: dist\/missing\.d\.ts/)

fails('one "types" shared by import and require', AUTH, {
  edit: (pkg) => {
    pkg.exports['.'] = { types: './dist/index.d.ts', import: './dist/index.js', require: './dist/index.cjs' }
  },
}, /exports root > \.: "require" has no "types" of its own \("\.\/dist\/index\.cjs"\)/)
fails('require pointed at the ESM declarations', AUTH, {
  edit: (pkg) => { pkg.exports['.'].require.types = './dist/index.d.ts' },
}, /"require" has no "types" of its own \("\.\/dist\/index\.d\.ts"\)/)

// Secret-looking names, in any folder and any case.
for (const f of [
  '.env', 'src/.env.local', 'src/.env-production', 'src/.env_local', 'src/.ENV', '.npmrc', 'src/.npmrc',
  'src/.NPMRC', 'src/.netrc', 'src/.yarnrc.yml', '.git/config', 'src/.git-credentials',
  'node_modules/x/index.js', 'src/Node_Modules/x.ts', 'src/key.pem', 'src/server.PEM', 'certs/server.key',
  'store.p12', 'src/keystore.pfx', 'src/keystore.jks', 'old/ingenium-auth-0.0.5.tgz', 'src/id_rsa',
  'src/id_ed25519', 'src/ID_RSA.pub', 'src/.aws/credentials', 'src/.ssh/config.ts', 'src/secrets.json',
]) {
  fails(`contains ${f}`, AUTH, withFile(f), /must not be published: "/)
}

// Everything else that is not on the list.
for (const f of [
  'src/.DS_Store', 'src/jwt/verify.test.ts', 'src/notes.md', 'src/data.json', 'src/index.ts.bak',
  'dist/index.d.cts.bak', 'dist/nested/index.js', 'test/index.test.ts', 'tsup.config.ts', 'CHANGELOG.md',
  'readme.md', '../outside.txt', 'src/../../x.ts', '/etc/passwd', 'src\\evil.ts', 'bin/ingenium.mjs',
  'binding.gyp',
]) {
  fails(`contains ${f}`, AUTH, withFile(f), /not on the list of files ingenium-auth publishes: "|binding\.gyp makes npm run node-gyp/)
}
fails('cli: a second file in bin/', 'ingenium-cli', { files: [...CLI_FILES, 'bin/node'] }, /not on the list/)
fails('cli: sources', 'ingenium-cli', { files: [...CLI_FILES, 'src/cli.ts'] }, /not on the list/)

// Nothing runs on install.
for (const hook of ['preinstall', 'install', 'postinstall', 'prepare', 'preprepare', 'postprepare', 'prepublish', 'prepack', 'postpack']) {
  fails(`scripts.${hook} added`, AUTH, {
    edit: (pkg) => { pkg.scripts[hook] = 'node dist/index.cjs' },
  }, new RegExp(`scripts\\.${hook} would run on the machine`))
}
fails('cli: prepack changed', 'ingenium-cli', {
  edit: (pkg) => { pkg.scripts.prepack = 'npm run build && node dist/cli.js' },
}, /scripts\.prepack is "npm run build && node dist\/cli\.js", expected "npm run build"/)
fails('cli: postinstall added', 'ingenium-cli', {
  edit: (pkg) => { pkg.scripts.postinstall = 'node bin/ingenium.mjs' },
}, /scripts\.postinstall would run/)
fails('a bin on a library', AUTH, {
  edit: (pkg) => { pkg.bin = { node: './dist/index.cjs' } },
}, /bin is \{"node":"\.\/dist\/index\.cjs"\}, expected undefined/)
fails('cli: a second bin', 'ingenium-cli', {
  edit: (pkg) => { pkg.bin.npm = './bin/ingenium.mjs' },
}, /bin is .*expected \{"ingenium":"\.\/bin\/ingenium\.mjs"\}/)
fails('cli: bin renamed', 'ingenium-cli', {
  edit: (pkg) => { pkg.bin = { node: './bin/ingenium.mjs' } },
}, /bin is /)
fails('cli: bin pointing at another file', 'ingenium-cli', {
  edit: (pkg) => { pkg.bin = { ingenium: './dist/cli.js' } },
}, /bin is /)
fails('cli: bin as a string', 'ingenium-cli', {
  edit: (pkg) => { pkg.bin = './bin/ingenium.mjs' },
}, /bin is /)
fails('directories.bin', AUTH, {
  edit: (pkg) => { pkg.directories = { bin: './dist' } },
}, /directories\.bin links every file/)

// The listing itself.
fails('a package the gate does not know', AUTH, {
  edit: (pkg, info) => { info.name = '../ingenium-auth' },
}, /has no entry in check-tarball\.mjs/)
fails('a listing for another version than package.json', AUTH, {
  edit: (pkg, info) => { info.version = '9.9.9' },
}, /but package\.json says/)
