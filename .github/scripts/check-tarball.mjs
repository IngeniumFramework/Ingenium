// Checks a packed tarball before it is published:
//
//   node .github/scripts/check-tarball.mjs <pack.json>
//
// <pack.json> is the output of `npm pack --json`. Fails when an entry point
// named in package.json is absent (a release without dist/ installs fine and
// breaks on first import) or when a file that should never ship is present.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const packed = JSON.parse(readFileSync(process.argv[2], 'utf8'))
const [info] = Array.isArray(packed) ? packed : Object.values(packed)
const files = new Set(info.files.map((f) => f.path))
const pkg = JSON.parse(
  readFileSync(join('packages', info.name, 'package.json'), 'utf8'),
)

const targets = []
const collect = (v) => {
  if (typeof v === 'string') targets.push(v)
  else if (v && typeof v === 'object') Object.values(v).forEach(collect)
}
;[pkg.main, pkg.module, pkg.types, pkg.bin, pkg.exports].forEach(collect)

const problems = []
for (const t of new Set(targets)) {
  const path = t.replace(/^\.\//, '')
  if (!path.includes('*') && !files.has(path)) problems.push(`missing entry point: ${path}`)
}
for (const f of files) {
  if (/(^|\/)(\.env|\.npmrc|\.git|node_modules)(\/|\.|$)|\.(pem|key|p12|tgz)$/.test(f)) {
    problems.push(`must not be published: ${f}`)
  }
}

for (const p of problems) console.log(`::error::${info.name}: ${p}`)
console.log(`${info.name}@${info.version}: ${files.size} files, ${problems.length} problem(s)`)
process.exitCode = problems.length ? 1 : 0
