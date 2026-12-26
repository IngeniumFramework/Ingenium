// Checks a packed tarball before it is published:
//
//   node .github/scripts/check-tarball.mjs <pack.json>
//
// <pack.json> is the output of `npm pack --json`. Run it from the repository
// root: package.json is read from packages/<name>/, which is the file
// `npm pack --ignore-scripts` puts into the tarball unchanged.
//
// 1. Entry points: every file named by main, module, types, bin, exports and
//    typesVersions is in the tarball. A release without dist/ installs fine
//    and breaks on first import.
//    Where `exports` offers both `import` and `require`, each carries its own
//    `types`: a CommonJS TypeScript project that is handed the ESM
//    declarations fails with TS1479.
// 2. Contents: every file matches the list for its package below. A list of
//    what may ship, not of what may not: a deny-list only knows the secrets
//    someone thought of, and `files` in package.json also takes whatever
//    happens to lie in src/ on the machine that packs.
// 3. Nothing runs on install: no script that npm runs on a consumer's machine,
//    no binding.gyp (npm compiles it without being asked), and `bin` is
//    exactly the expected value, because npm links every `bin` entry into the
//    consumer's PATH under the name the package chooses.
//
// A new published file, script or command means editing this file in the same
// change, which is the point.
import { readFileSync } from 'node:fs'
import { isDeepStrictEqual } from 'node:util'
import { join } from 'node:path'

const COMMON = [/^LICENSE$/, /^README\.md$/, /^package\.json$/]

// Library packages: the tsup bundle with its maps and declarations, and the
// TypeScript sources the maps point into. A source file is `name.ts`: no
// second dot, so `x.test.ts`, `x.ts.bak` and dotfiles stay out.
const LIBRARY = {
  files: [
    ...COMMON,
    /^dist\/[\w-]+\.(js|cjs)(\.map)?$/,
    /^dist\/[\w-]+\.d\.c?ts$/,
    /^src\/([\w-]+\/)*[\w-]+\.ts$/,
  ],
  bin: undefined,
  scripts: {},
}

const EXPECTED = {
  ingenium: LIBRARY,
  'ingenium-auth': LIBRARY,
  'ingenium-bun': LIBRARY,
  'ingenium-compat': LIBRARY,
  'ingenium-otel': LIBRARY,
  'ingenium-redis': LIBRARY,
  'ingenium-cli': {
    files: [...COMMON, /^bin\/ingenium\.mjs$/, /^dist\/cli\.js$/],
    bin: { ingenium: './bin/ingenium.mjs' },
    // The one reviewed exception: builds dist/ when the CLI is packed by hand.
    // The publish workflow packs with --ignore-scripts.
    scripts: { prepack: 'npm run build' },
  },
}

// Scripts npm runs by itself on a consumer's machine: the install family for
// every install from the registry, the rest when the package is installed from
// git or from a folder (npm docs, "scripts": prepare, prepack). `prepublishOnly`
// and the version and publish hooks only ever run for the publisher.
const CONSUMER_SCRIPTS = [
  'preinstall',
  'install',
  'postinstall',
  'prepublish',
  'preprepare',
  'prepare',
  'postprepare',
  'prepack',
  'postpack',
]

// Second line of defence behind the allow-list, for the day someone widens it.
// Tested against every path segment, ignoring case.
const SECRET = [
  /^\.(env|npmrc|netrc|yarnrc|pypirc|git|ssh|aws|gnupg|docker|kube)([._-].*)?$/i,
  /^_netrc$/i,
  /^node_modules(\..*)?$/i,
  /^id_(rsa|dsa|ecdsa|ed25519)(\W.*)?$/i,
  /^(credentials|secrets?)(\.(json|ya?ml|toml|ini|env|txt|cfg|conf|csv|xml))?$/i,
  /\.(pem|key|p12|pfx|jks|keystore|kdbx|ppk|tgz)$/i,
]

const packed = JSON.parse(readFileSync(process.argv[2], 'utf8'))
const [info] = Array.isArray(packed) ? packed : Object.values(packed)
const show = (value) => JSON.stringify(value) ?? 'undefined'
const problems = []

const expected = Object.hasOwn(EXPECTED, info.name) ? EXPECTED[info.name] : undefined
if (expected === undefined) {
  // Also keeps an unknown name out of the path read below.
  console.log(`::error::${show(info.name)} has no entry in check-tarball.mjs`)
  process.exit(1)
}

const files = new Set(info.files.map((f) => f.path))
const pkg = JSON.parse(readFileSync(join('packages', info.name, 'package.json'), 'utf8'))

if (pkg.name !== info.name || pkg.version !== info.version) {
  problems.push(
    `packed ${show(info.name)}@${show(info.version)}, but package.json says ${show(pkg.name)}@${show(pkg.version)}`,
  )
}

// 1. Entry points.
const targets = []
const collect = (v) => {
  if (typeof v === 'string') targets.push(v)
  else if (v && typeof v === 'object') Object.values(v).forEach(collect)
}
;[pkg.main, pkg.module, pkg.types, pkg.typings, pkg.bin, pkg.exports, pkg.typesVersions].forEach(collect)

for (const t of new Set(targets)) {
  const path = t.replace(/^\.\//, '')
  if (!path.includes('*')) {
    if (!files.has(path)) problems.push(`missing entry point: ${path}`)
    continue
  }
  // A pattern such as ./dist/*.js has to match something.
  const escaped = path.split('*').map((s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&'))
  const pattern = new RegExp(`^${escaped.join('.+')}$`)
  if (![...files].some((f) => pattern.test(f))) problems.push(`no file matches entry point: ${path}`)
}

// One declaration file per module format (.d.ts for import, .d.cts for require).
const DECLARATIONS = { import: /\.d\.m?ts$/, require: /\.d\.cts$/ }
const checkConditions = (node, where) => {
  if (!node || typeof node !== 'object') return
  for (const [key, value] of Object.entries(node)) {
    if (!Object.hasOwn(DECLARATIONS, key)) checkConditions(value, `${where} > ${key}`)
    else if (!DECLARATIONS[key].test(value?.types ?? '')) {
      problems.push(`exports ${where}: "${key}" has no "types" of its own (${show(value?.types ?? value)})`)
    }
  }
}
if (pkg.types !== undefined) checkConditions(pkg.exports, 'root')

// 2. Contents.
for (const f of files) {
  if (f.split('/').some((segment) => SECRET.some((re) => re.test(segment)))) {
    problems.push(`must not be published: ${show(f)}`)
  } else if (f === 'binding.gyp') {
    problems.push('binding.gyp makes npm run node-gyp on every install')
  } else if (!expected.files.some((re) => re.test(f))) {
    problems.push(`not on the list of files ${info.name} publishes: ${show(f)}`)
  }
}

// 3. Nothing runs on install.
for (const [name, command] of Object.entries(pkg.scripts ?? {})) {
  if (!CONSUMER_SCRIPTS.includes(name)) continue
  if (!Object.hasOwn(expected.scripts, name)) {
    problems.push(`scripts.${name} would run on the machine of whoever installs the package`)
  } else if (command !== expected.scripts[name]) {
    problems.push(`scripts.${name} is ${show(command)}, expected ${show(expected.scripts[name])}`)
  }
}
if (!isDeepStrictEqual(pkg.bin, expected.bin)) {
  problems.push(`bin is ${show(pkg.bin)}, expected ${show(expected.bin)}`)
}
if (pkg.directories?.bin !== undefined) {
  problems.push('directories.bin links every file of a folder as a command')
}

for (const p of problems) console.log(`::error::${info.name}: ${p}`)
console.log(`${info.name}@${info.version}: ${files.size} files, ${problems.length} problem(s)`)
process.exitCode = problems.length ? 1 : 0
