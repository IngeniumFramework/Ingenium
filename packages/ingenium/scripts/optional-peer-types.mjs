// `ws` is an optional peer, but the bundled declarations import its types.
// Without this, every strict TypeScript project that does not use WebSockets
// fails to compile with "Cannot find module 'ws'". With the comment, the type
// resolves normally when `ws` is installed and falls back to `any` when not.
// The declaration bundler drops comments on imports, hence a post-build step.
import { readFileSync, readdirSync, writeFileSync } from 'node:fs'

const dist = new URL('../dist/', import.meta.url)
const IMPORT = /^(?=import .* from ['"]ws['"];?$)/gm
let patched = 0
for (const file of readdirSync(dist)) {
  if (!/\.d\.[cm]?ts$/.test(file)) continue
  const source = readFileSync(new URL(file, dist), 'utf8')
  const next = source.replace(IMPORT, "// @ts-ignore: 'ws' is an optional peer dependency\n")
  if (next === source) continue
  writeFileSync(new URL(file, dist), next)
  patched++
}
// If the import ever moves or changes shape, fail the build instead of
// silently shipping broken types again.
if (patched === 0) throw new Error("no 'ws' type import found in dist/*.d.ts")
