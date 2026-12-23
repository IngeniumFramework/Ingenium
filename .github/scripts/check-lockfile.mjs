// Lockfile gate. No dependencies, and it never executes installed code, so it
// can run before `npm ci`.
//
//   node .github/scripts/check-lockfile.mjs [--offline]
//
// 1. Structure: every entry comes from registry.npmjs.org, carries a sha512
//    integrity, and its tarball URL matches its name and version. A tampered
//    lockfile is the easiest way to smuggle a package past review, because
//    lockfile diffs are rarely read.
// 2. Install scripts: only packages listed under "allowScripts" in package.json.
//    npm 10 does not enforce that field, so it is enforced here as well.
// 3. Malware: every name@version is looked up in OSV, which carries the OpenSSF
//    malicious-packages feed. This replaces chasing each campaign with a
//    hand-written ban list.
import { readFileSync } from 'node:fs'

const REGISTRY = 'https://registry.npmjs.org'
const lock = JSON.parse(readFileSync('package-lock.json', 'utf8'))
const manifest = JSON.parse(readFileSync('package.json', 'utf8'))

// Keys are "name" or "name@version || version"; keep the name.
const reviewed = new Set(
  Object.keys(manifest.allowScripts ?? {}).map((k) => k.replace(/(?<=.)@.*$/, '')),
)
const problems = []
const packages = new Map()

for (const [path, entry] of Object.entries(lock.packages)) {
  if (!path.includes('node_modules/') || entry.link) continue
  const alias = path.split('node_modules/').pop()
  const name = entry.name ?? alias
  const id = `${name}@${entry.version}`
  packages.set(id, { name, version: entry.version })

  const expected = `${REGISTRY}/${name}/-/${name.split('/').pop()}-${entry.version}.tgz`
  if (entry.resolved !== expected) {
    problems.push(`${path}: resolved is ${entry.resolved ?? 'missing'}, expected ${expected}`)
  }
  const digest = /^sha512-([A-Za-z0-9+/]+={0,2})$/.exec(entry.integrity ?? '')?.[1]
  if (!digest || Buffer.from(digest, 'base64').length !== 64) {
    problems.push(`${path}: integrity is not a single sha512 digest`)
  }
  if (name !== alias) problems.push(`${path}: is an alias for ${name}`)
  if (entry.hasInstallScript && !reviewed.has(name)) {
    problems.push(`${id}: has an install script that is not reviewed in "allowScripts"`)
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
