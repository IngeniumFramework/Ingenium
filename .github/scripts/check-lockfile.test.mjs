// Doctored lockfiles for check-lockfile.mjs. No network, no dependencies:
//
//   node --test .github/scripts/check-lockfile.test.mjs
//
// Each case writes a small repository into a temporary folder, changes one
// thing in its lockfile and runs the gate there with --offline.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { after, test } from 'node:test'
import { fileURLToPath } from 'node:url'

const GATE = fileURLToPath(new URL('./check-lockfile.mjs', import.meta.url))
const REPO = join(dirname(GATE), '..', '..')
const scratch = mkdtempSync(join(tmpdir(), 'check-lockfile-'))
after(() => rmSync(scratch, { recursive: true, force: true }))

const digest = (byte) => `sha512-${Buffer.alloc(64, byte).toString('base64')}`
const registry = (name, version) => ({
  version,
  resolved: `https://registry.npmjs.org/${name}/-/${name.split('/').pop()}-${version}.tgz`,
  integrity: digest(name.length),
})

/** A workspace repository in the shape npm writes it. */
function fixture() {
  return {
    manifest: {
      name: 'fixture',
      private: true,
      workspaces: ['packages/*', 'tools'],
      allowScripts: { esbuild: false },
    },
    workspaces: {
      'packages/app': { name: '@acme/app', version: '1.0.0' },
      'packages/lib': { name: 'lib', version: '1.0.0' },
      tools: { name: 'fixture-tools', version: '1.0.0' },
    },
    // Present on disk but not a workspace.
    folders: { 'vendor/x': { name: 'tsup', version: '8.5.1' } },
    lock: {
      name: 'fixture',
      lockfileVersion: 3,
      requires: true,
      packages: {
        '': { name: 'fixture', workspaces: ['packages/*', 'tools'] },
        'node_modules/@acme/app': { resolved: 'packages/app', link: true },
        'node_modules/lib': { resolved: 'packages/lib', link: true },
        'node_modules/fixture-tools': { resolved: 'tools', link: true },
        'packages/app': { name: '@acme/app', version: '1.0.0' },
        'packages/lib': { version: '1.0.0' },
        tools: { name: 'fixture-tools', version: '1.0.0' },
        'node_modules/tsup': { ...registry('tsup', '8.5.1'), bin: { tsup: 'dist/cli-default.js' } },
        'node_modules/vitest': { ...registry('vitest', '4.1.12'), dependencies: { debug: '^4.0.0' } },
        'node_modules/@types/node': registry('@types/node', '24.0.0'),
        'node_modules/esbuild': { ...registry('esbuild', '0.28.1'), hasInstallScript: true },
        'node_modules/JSONStream': registry('JSONStream', '1.3.5'),
        'node_modules/vitest/node_modules/debug': registry('debug', '4.4.0-beta.1'),
        'packages/app/node_modules/@types/node': registry('@types/node', '22.5.0'),
      },
    },
  }
}

let counter = 0
function run(edit) {
  const repo = fixture()
  edit?.(repo.lock.packages, repo)
  const dir = join(scratch, String(counter++))
  for (const [folder, pkg] of Object.entries({ ...repo.workspaces, ...repo.folders })) {
    mkdirSync(join(dir, folder), { recursive: true })
    writeFileSync(join(dir, folder, 'package.json'), JSON.stringify(pkg))
  }
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'package.json'), JSON.stringify(repo.manifest))
  writeFileSync(join(dir, 'package-lock.json'), JSON.stringify(repo.lock))
  const result = spawnSync(process.execPath, [GATE, '--offline'], { cwd: dir, encoding: 'utf8' })
  return { status: result.status, out: result.stdout + result.stderr }
}

const passes = (name, edit) =>
  test(`passes: ${name}`, () => {
    const { status, out } = run(edit)
    assert.equal(status, 0, out)
    assert.match(out, / 0 problem\(s\)/)
  })

const fails = (name, edit, expected) =>
  test(`fails: ${name}`, () => {
    const { status, out } = run(edit)
    assert.equal(status, 1, out)
    assert.match(out, /::error file=package-lock\.json::/)
    if (expected) assert.match(out, expected)
  })

const TSUP = 'node_modules/tsup'

passes('the fixture as npm writes it')
passes('a package.json that reviews one more install script', (p, repo) => {
  p[TSUP].hasInstallScript = true
  repo.manifest.allowScripts.tsup = true
})
passes('workspaces given as { packages: [...] }', (p, repo) => {
  repo.manifest.workspaces = { packages: ['packages/*', './tools/'] }
})

test('passes: the package-lock.json of this repository', () => {
  const result = spawnSync(process.execPath, [GATE, '--offline'], { cwd: REPO, encoding: 'utf8' })
  assert.equal(result.status, 0, result.stdout + result.stderr)
})

// What the gate has always refused.
fails('resolved on another host', (p) => {
  p[TSUP].resolved = p[TSUP].resolved.replace('registry.npmjs.org', 'registry.evil.example')
}, /resolved is/)
fails('http registry', (p) => {
  p[TSUP].resolved = p[TSUP].resolved.replace('https://', 'http://')
}, /resolved is/)
fails('registry URL of a different package', (p) => {
  p[TSUP].resolved = 'https://registry.npmjs.org/evil-pkg/-/evil-pkg-1.0.0.tgz'
}, /resolved is/)
fails('registry URL of a different version', (p) => {
  p[TSUP].resolved = p[TSUP].resolved.replace('8.5.1', '8.5.0')
}, /resolved is/)
fails('registry host as userinfo', (p) => {
  p[TSUP].resolved = p[TSUP].resolved.replace('registry.npmjs.org/', 'registry.npmjs.org@evil.example/')
}, /resolved is/)
fails('git dependency', (p) => {
  p[TSUP] = { version: '8.5.1', resolved: 'git+ssh://git@github.com/evil/evil.git#0123456789abcdef0123456789abcdef01234567' }
}, /resolved is/)
fails('tarball URL dependency', (p) => {
  p[TSUP].resolved = 'https://evil.example/x.tgz'
}, /resolved is/)
fails('file: tarball', (p) => {
  p[TSUP].resolved = 'file:vendor/x.tgz'
}, /resolved is/)
fails('resolved missing', (p) => {
  delete p[TSUP].resolved
}, /resolved is "missing"/)
fails('integrity missing', (p) => {
  delete p[TSUP].integrity
}, /integrity is not a single sha512 digest/)
fails('integrity sha1', (p) => {
  p[TSUP].integrity = 'sha1-2jmj7l5rSw0yVb/vlWAYkK/YBwk='
}, /integrity is not/)
fails('integrity sha512 with a second sha1', (p) => {
  p[TSUP].integrity += ' sha1-2jmj7l5rSw0yVb/vlWAYkK/YBwk='
}, /integrity is not/)
fails('integrity truncated sha512', (p) => {
  p[TSUP].integrity = 'sha512-AAAA'
}, /integrity is not/)
fails('install script that is not reviewed', (p) => {
  p[TSUP].hasInstallScript = true
}, /tsup@8\.5\.1: has an install script/)
fails('alias through the name field', (p) => {
  p[TSUP].name = 'evil-pkg'
  p[TSUP].resolved = 'https://registry.npmjs.org/evil-pkg/-/evil-pkg-8.5.1.tgz'
}, /is an alias for "evil-pkg"/)
fails('bundled dependency', (p) => {
  p[TSUP] = { version: '1.0.0', inBundle: true }
}, /is bundled inside another package/)
fails('lockfileVersion 1', (p, repo) => {
  delete repo.lock.packages
  repo.lock.lockfileVersion = 1
  repo.lock.dependencies = { evil: { version: '1.0.0', resolved: 'https://evil.example/x.tgz' } }
}, /unexpected lockfile format/)
fails('lockfileVersion 2 with a second, unchecked dependency list', (p, repo) => {
  repo.lock.lockfileVersion = 2
  repo.lock.dependencies = { evil: { version: '1.0.0', resolved: 'https://evil.example/x.tgz' } }
}, /unexpected lockfile format/)

// Links.
fails('link to a folder that is not a workspace', (p) => {
  p[TSUP] = { resolved: 'vendor/x', link: true }
}, /links to "vendor\/x", which is not a workspace/)
fails('link target that carries a remote tarball', (p) => {
  p[TSUP] = { resolved: 'vendor/x', link: true }
  p['vendor/x'] = { version: '9.9.9', resolved: 'https://evil.example/x.tgz', integrity: digest(1) }
}, /"vendor\/x": is neither a workspace/)
fails('link target with an install script', (p) => {
  p[TSUP] = { resolved: 'vendor/x', link: true }
  p['vendor/x'] = { version: '9.9.9', hasInstallScript: true }
}, /"vendor\/x": is neither a workspace/)
fails('a build tool linked into a folder of another registry package', (p) => {
  // The lockfile-only swap: nothing else in the repository changes.
  p['node_modules/vitest'].dependencies['foo-helper'] = '^1.0.0'
  p['node_modules/foo-helper'] = registry('foo-helper', '1.0.0')
  p[TSUP] = { resolved: 'node_modules/foo-helper/payload', link: true }
  p['node_modules/foo-helper/payload'] = {
    version: '8.5.1',
    resolved: 'https://registry.npmjs.org/foo-helper/payload/-/payload-8.5.1.tgz',
    integrity: digest(0),
    bin: { tsup: 'cli.js' },
  }
}, /node_modules\/tsup: links to "node_modules\/foo-helper\/payload"/)
fails('the same link without an entry for its target', (p) => {
  p['node_modules/foo-helper'] = registry('foo-helper', '1.0.0')
  p[TSUP] = { resolved: 'node_modules/foo-helper/payload', link: true }
}, /which is not a workspace/)
fails('a build tool linked to a workspace of another name', (p) => {
  p[TSUP] = { resolved: 'packages/lib', link: true }
}, /links to packages\/lib, whose package is named lib/)
fails('a workspace link under the name the lockfile gives the folder', (p) => {
  p['packages/lib'].name = 'tsup'
  p[TSUP] = { resolved: 'packages/lib', link: true }
}, /whose package is named lib/)
fails('a workspace link below another package', (p) => {
  p['node_modules/vitest/node_modules/lib'] = { resolved: 'packages/lib', link: true }
}, /is a link that npm would not write/)
fails('a workspace link that also carries registry fields', (p) => {
  p['node_modules/lib'] = { ...registry('lib', '1.0.0'), resolved: 'packages/lib', link: true }
}, /is a link that npm would not write/)
fails('a link outside the repository', (p) => {
  p[TSUP] = { resolved: '../elsewhere', link: true }
}, /which is not a workspace/)
fails('link: false on an entry without a tarball', (p) => {
  p[TSUP] = { resolved: 'vendor/x', link: false }
}, /is a link that npm would not write/)

fails('a registry package under the name of a workspace', (p) => {
  p['node_modules/lib'] = registry('lib', '1.0.0')
}, /node_modules\/lib: takes the place of the workspace in packages\/lib/)

// Keys.
fails('a registry-looking entry at a folder inside a package', (p) => {
  p['node_modules/vitest/payload'] = {
    version: '1.0.0',
    resolved: 'https://registry.npmjs.org/vitest/payload/-/payload-1.0.0.tgz',
    integrity: digest(3),
  }
}, /"node_modules\/vitest\/payload": is neither/)
fails('an entry outside node_modules that is not a workspace', (p) => {
  p['vendor/y'] = { version: '1.0.0', resolved: 'https://evil.example/y.tgz', integrity: digest(2), hasInstallScript: true }
}, /"vendor\/y": is neither/)
fails('a package below a folder that is not a workspace', (p) => {
  p['vendor/x/node_modules/debug'] = registry('debug', '4.4.0')
}, /is neither a workspace/)
fails('a scope without a package', (p) => {
  p['node_modules/@types'] = registry('@types', '1.0.0')
}, /is neither a workspace/)
fails('a key that climbs out of node_modules', (p) => {
  p['node_modules/../vendor/x'] = registry('x', '1.0.0')
}, /is neither a workspace/)
fails('a key into node_modules/.bin', (p) => {
  p['node_modules/.bin'] = registry('.bin', '1.0.0')
}, /is neither a workspace/)
fails('a key with a line break', (p) => {
  p['node_modules/a\n::warning::b'] = registry('a', '1.0.0')
}, /"node_modules\/a\\n::warning::b": is neither/)
fails('a version that is a path', (p) => {
  p[TSUP].version = '8.5.1/../../evil/-/evil-1.0.0'
  p[TSUP].resolved = 'https://registry.npmjs.org/tsup/-/tsup-8.5.1/../../evil/-/evil-1.0.0.tgz'
}, /is not a registry package version/)
fails('a version range', (p) => {
  p[TSUP].version = '^8.5.1'
}, /is not a registry package version/)
fails('a name field that is a path', (p) => {
  p[TSUP].name = 'tsup/../evil'
}, /is an alias/)

// Local folders.
fails('a workspace folder that carries a tarball', (p) => {
  Object.assign(p['packages/lib'], { resolved: 'https://evil.example/lib.tgz', integrity: digest(4) })
}, /"packages\/lib": a local folder must not carry "resolved"/)
fails('the root entry as a link', (p) => {
  Object.assign(p[''], { resolved: 'vendor/x', link: true })
}, /"": a local folder must not carry "link"/)
fails('a workspace folder under another name', (p) => {
  p.tools.name = 'tsup'
}, /tools: is named "tsup" here and fixture-tools in its package\.json/)
fails('a workspace pattern the check cannot expand', (p, repo) => {
  repo.manifest.workspaces = ['packages/**']
}, /pattern "packages\/\*\*" is not supported/)
fails('an entry that is not an object', (p) => {
  p[TSUP] = 'https://evil.example/x.tgz'
}, /entry is not an object/)
