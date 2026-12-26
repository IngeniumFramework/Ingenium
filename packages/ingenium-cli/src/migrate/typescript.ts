// Finds a TypeScript compiler to parse with. The CLI ships none.

import { createRequire } from 'node:module'
import { isAbsolute, join, resolve } from 'node:path'

export type TypeScript = typeof import('typescript')

/**
 * The oldest compiler whose output was compared with the current one on the
 * test fixtures. 4.5 is also the first that reads `import { type X }`.
 */
const MIN_MAJOR = 4
const MIN_MINOR = 5

class TooOld extends Error {}

export interface LoadedTypeScript {
  ts: TypeScript
  /** Where it was loaded from, for the report. */
  from: string
}

/**
 * Loads the `typescript` package without making it a dependency of the CLI.
 *
 * WHY not bundle a parser: the CLI has no runtime dependencies on purpose, and
 * a codemod that rewrites source with regular expressions cannot tell a route
 * from a string that looks like one. Every Express project that uses
 * TypeScript already has the compiler, and it parses plain JavaScript too.
 *
 * Order: an explicit path, then the target project (the normal Node lookup
 * from its folder, so a hoisted copy in a monorepo is found), then whatever
 * the CLI itself can resolve (a global install next to it).
 *
 * This executes the compiler it finds. A project folder is trusted to that
 * extent, as it is by `npx tsc`.
 */
export function loadTypeScript(target: string, explicit: string | undefined, cwd: string): LoadedTypeScript {
  const attempts: { from: string; request: string }[] = []
  if (explicit !== undefined) {
    const abs = isAbsolute(explicit) ? explicit : resolve(cwd, explicit)
    attempts.push({ from: abs, request: abs })
  } else {
    attempts.push({ from: join(target, 'package.json'), request: 'typescript' })
    attempts.push({ from: import.meta.url, request: 'typescript' })
  }

  let lastError = ''
  for (const attempt of attempts) {
    try {
      const require = createRequire(attempt.from)
      const resolved = require.resolve(attempt.request)
      const loaded = require(resolved) as TypeScript | { default?: TypeScript }
      const ts = ('createSourceFile' in loaded ? loaded : loaded.default) as TypeScript | undefined
      if (typeof ts?.createSourceFile !== 'function' || typeof ts.forEachChild !== 'function') {
        lastError = `${resolved} is not a TypeScript compiler`
        continue
      }
      const [major = 0, minor = 0] = String(ts.version).split('.').map(Number)
      if (major < MIN_MAJOR || (major === MIN_MAJOR && minor < MIN_MINOR)) {
        // An old parser would report current syntax as errors and the files as skipped.
        throw new TooOld(
          `TypeScript ${ts.version} at ${resolved} is too old to parse with: ${MIN_MAJOR}.${MIN_MINOR} or later is needed. ` +
            'Pass a newer one with --typescript=/path/to/node_modules/typescript',
        )
      }
      return { ts, from: resolved }
    } catch (err) {
      if (err instanceof TooOld) throw new Error(err.message)
      lastError = err instanceof Error ? err.message.split('\n')[0]! : String(err)
    }
  }

  throw new Error(
    explicit !== undefined
      ? `cannot load TypeScript from ${explicit}: ${lastError}`
      : 'the "typescript" package is needed to parse the project (JavaScript included) and was not found.\n' +
          '  Install it in the project:   npm install --save-dev typescript\n' +
          '  or point at an existing one: ingenium migrate --typescript=/path/to/node_modules/typescript',
  )
}
