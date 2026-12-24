// Lockfile gate. No dependencies, and it never executes installed code, so it
// can run before `npm ci`.
//
//   node .github/scripts/check-lockfile.mjs [--offline]
//
// Run it from the repository root: it reads package-lock.json, package.json and
// the package.json of every workspace folder.
//
// 1. Structure: every entry is either a registry package or a workspace of this
//    repository, and nothing else. A registry package sits at a key that ends
//    in `node_modules/<name>`, comes from registry.npmjs.org, carries a sha512
//    integrity, and its tarball URL matches its name and version. A tampered
//    lockfile is the easiest way to smuggle a package past review, because
//    lockfile diffs are rarely read.
// 2. Links: `npm ci` turns a `link` entry into a symlink to whatever folder it
//    names, including a folder inside another installed package. Only the
//    links npm writes for workspaces are accepted: `node_modules/<name>`
//    pointing at a folder matched by "workspaces" in package.json whose own
//    package.json carries that name. The names come from disk, not from the
//    lockfile, so a lockfile-only change cannot move them. A registry package
//    under the name of a workspace is refused for the same reason.
// 3. Install scripts: only packages listed under "allowScripts" in package.json.
//    npm 10 does not enforce that field, so it is enforced here as well.
// 4. Malware: every name@version is looked up in OSV, which carries the OpenSSF
//    malicious-packages feed. This replaces chasing each campaign with a
//    hand-written ban list.
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

const REGISTRY = 'https://registry.npmjs.org'
const lock = JSON.parse(readFileSync('package-lock.json', 'utf8'))
const manifest = JSON.parse(readFileSync('package.json', 'utf8'))

// What the registry accepts for a name, old mixed-case names included. Every
// character is safe in a path and in a URL; `.` and `_` cannot lead, which
// rules out `.`, `..` and `.bin`.
const NAME_PART = /^[A-Za-z0-9~-][A-Za-z0-9._~-]*$/
const VERSION = /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?(\+[0-9A-Za-z.-]+)?$/

// Keys are "name" or "name@version || version"; keep the name.
const reviewed = new Set(
  Object.keys(manifest.allowScripts ?? {}).map((k) => k.replace(/(?<=.)@.*$/, '')),
)
const problems = []
const packages = new Map()

/** Lockfile text ends up in the job log: quoted, so it cannot start a new line there. */
const show = (value) => JSON.stringify(value) ?? 'undefined'

function validName(name) {
  if (typeof name !== 'string' || name.length > 214) return false
  const parts = name.split('/')
  const [scope, bare] = parts.length === 2 ? parts : [undefined, parts[0]]
  if (parts.length > 2 || bare === 'node_modules' || bare === 'favicon.ico') return false
  if (scope !== undefined && !(scope.startsWith('@') && NAME_PART.test(scope.slice(1)))) {
    return false
  }
  return NAME_PART.test(bare)
}

/**
 * Workspace folders as npm sees them, mapped to the package name found on disk.
 * Handles the patterns this repository uses (plain folders and `*` for one
 * path segment) and reports anything else instead of guessing: a pattern this
 * function does not understand must not quietly allow or hide a folder.
 */
function readWorkspaces() {
  const found = new Map()
  const declared = Array.isArray(manifest.workspaces)
    ? manifest.workspaces
    : (manifest.workspaces?.packages ?? [])
  for (const pattern of declared) {
    const segments = String(pattern).replace(/^\.\//, '').replace(/\/$/, '').split('/')
    const literal = (s) => s !== '' && s !== '.' && s !== '..' && !/[*?[\]{}!\\]/.test(s)
    if (!segments.every((s) => s === '*' || literal(s))) {
      problems.push(`workspaces: pattern ${show(pattern)} is not supported by this check`)
      continue
    }
    let folders = ['']
    for (const segment of segments) {
      folders = folders.flatMap((folder) => {
        // Real directories only: a symlinked folder is not a workspace here.
        const children = listDirectories(folder)
        const names = segment === '*' ? children : children.filter((c) => c === segment)
        return names.map((c) => (folder === '' ? c : `${folder}/${c}`))
      })
    }
    for (const folder of folders) {
      let name
      try {
        name = JSON.parse(readFileSync(join(folder, 'package.json'), 'utf8')).name
      } catch (err) {
        // npm skips a matched folder that has no package.json; so does this.
        if (err.code === 'ENOENT') continue
        problems.push(`${folder}: package.json is unreadable (${err.message})`)
        continue
      }
      if (validName(name)) found.set(folder, name)
      else problems.push(`${folder}: workspace name ${show(name)} is not a valid package name`)
    }
  }
  return found
}

function listDirectories(folder) {
  try {
    return readdirSync(folder === '' ? '.' : folder, { withFileTypes: true })
      .filter((e) => e.isDirectory() && e.name !== 'node_modules' && !e.name.startsWith('.'))
      .map((e) => e.name)
  } catch {
    return []
  }
}

/**
 * Splits `[<workspace>/]node_modules/<name>[/node_modules/<name>...]` into the
 * workspace folder ('' for the root) and the package names along the way.
 * Returns undefined for every other shape, such as `node_modules/foo/payload`,
 * which npm would treat as a folder inside the installed package `foo`.
 */
function parseKey(key) {
  const start = key.startsWith('node_modules/') ? 0 : key.indexOf('/node_modules/') + 1
  if (start === 0 && !key.startsWith('node_modules/')) return undefined
  const base = start === 0 ? '' : key.slice(0, start - 1)
  const tokens = key.slice(start).split('/')
  const chain = []
  for (let i = 0; i < tokens.length; ) {
    if (tokens[i++] !== 'node_modules') return undefined
    const first = tokens[i++]
    const name = first?.startsWith('@') ? `${first}/${tokens[i++] ?? ''}` : first
    if (!validName(name)) return undefined
    chain.push(name)
  }
  return { base, chain }
}

const workspaces = readWorkspaces()
const entries =
  lock.lockfileVersion === 3 && lock.packages && typeof lock.packages === 'object'
    ? Object.entries(lock.packages)
    : []
if (entries.length === 0) {
  problems.push('unexpected lockfile format: expected lockfileVersion 3 with "packages"')
}

for (const [path, entry] of entries) {
  if (entry === null || typeof entry !== 'object') {
    problems.push(`${show(path)}: entry is not an object`)
    continue
  }
  // The root project and the workspace folders: source in this repository.
  if (path === '' || workspaces.has(path)) {
    for (const field of ['resolved', 'integrity', 'link', 'inBundle']) {
      if (field in entry) problems.push(`${show(path)}: a local folder must not carry "${field}"`)
    }
    if (path !== '' && entry.name !== undefined && entry.name !== workspaces.get(path)) {
      problems.push(`${path}: is named ${show(entry.name)} here and ${workspaces.get(path)} in its package.json`)
    }
    continue
  }

  const key = parseKey(path)
  if (key === undefined || (key.base !== '' && !workspaces.has(key.base))) {
    problems.push(
      `${show(path)}: is neither a workspace of this repository nor a path that ends in node_modules/<name>`,
    )
    continue
  }
  const alias = key.chain[key.chain.length - 1]

  if ('link' in entry) {
    const fields = Object.keys(entry).sort().join(',')
    const target = entry.resolved
    if (entry.link !== true || fields !== 'link,resolved' || key.base !== '' || key.chain.length !== 1) {
      problems.push(`${path}: is a link that npm would not write for a workspace`)
    } else if (!workspaces.has(target)) {
      problems.push(`${path}: links to ${show(target)}, which is not a workspace of this repository`)
    } else if (workspaces.get(target) !== alias) {
      problems.push(`${path}: links to ${target}, whose package is named ${workspaces.get(target)}`)
    }
    continue
  }

  const name = entry.name ?? alias
  const version = entry.version
  if (name !== alias) problems.push(`${path}: is an alias for ${show(name)}`)
  if (!validName(name) || typeof version !== 'string' || !VERSION.test(version)) {
    // Not looked up in OSV: there is no name@version to ask about.
    problems.push(`${path}: ${show(name)} at version ${show(version)} is not a registry package version`)
    continue
  }
  const id = `${name}@${version}`
  packages.set(id, { name, version })

  const expected = `${REGISTRY}/${name}/-/${name.split('/').pop()}-${version}.tgz`
  if (entry.resolved !== expected) {
    problems.push(`${path}: resolved is ${show(entry.resolved ?? 'missing')}, expected ${expected}`)
  }
  const digest = /^sha512-([A-Za-z0-9+/]+={0,2})$/.exec(entry.integrity ?? '')?.[1]
  if (!digest || Buffer.from(digest, 'base64').length !== 64) {
    problems.push(`${path}: integrity is not a single sha512 digest`)
  }
  if (entry.inBundle) problems.push(`${path}: is bundled inside another package`)
  if (entry.hasInstallScript && !reviewed.has(name)) {
    problems.push(`${id}: has an install script that is not reviewed in "allowScripts"`)
  }
}

// The other direction: a registry package installed under the name of a
// workspace would stand in for the source in this repository.
for (const [folder, name] of workspaces) {
  const entry = entries.find(([path]) => path === `node_modules/${name}`)?.[1]
  if (entry && typeof entry === 'object' && !('link' in entry)) {
    problems.push(`node_modules/${name}: takes the place of the workspace in ${folder}`)
  }
}

if (!process.argv.includes('--offline')) {
  const list = [...packages.values()]
  for (let i = 0; i < list.length; i += 500) {
    const chunk = list.slice(i, i + 500)
    const hits = await queryOsv(chunk)
    hits.forEach((ids, n) => {
      const bad = ids.filter((id) => id.startsWith('MAL-'))
      if (bad.length) problems.push(`${chunk[n].name}@${chunk[n].version}: known malware (${bad})`)
    })
  }
}

/** Fails closed: an unreachable OSV must not read as "no malware". */
async function queryOsv(chunk) {
  const body = JSON.stringify({
    queries: chunk.map((p) => ({
      package: { name: p.name, ecosystem: 'npm' },
      version: p.version,
    })),
  })
  for (let attempt = 1; ; attempt++) {
    try {
      const res = await fetch('https://api.osv.dev/v1/querybatch', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body,
        signal: AbortSignal.timeout(30_000),
      })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const { results } = await res.json()
      if (results?.length !== chunk.length) throw new Error('unexpected result count')
      return results.map((r) => (r.vulns ?? []).map((v) => v.id))
    } catch (err) {
      if (attempt === 3) throw new Error(`OSV lookup failed: ${err.message}`)
      await new Promise((r) => setTimeout(r, attempt * 2_000))
    }
  }
}

if (packages.size === 0) problems.push('no packages found: unexpected lockfile format')
for (const p of problems) console.log(`::error file=package-lock.json::${p}`)
console.log(`${packages.size} package versions checked, ${problems.length} problem(s)`)
process.exitCode = problems.length ? 1 : 0
