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

/**
 * An error with lines of advice under it. The advice is fixed text of this
 * command; the message may quote a path. The CLI escapes the message and
 * prints the advice as it is, so that a line break in a path cannot pass for
 * one of the command's own lines.
 */
export class AdvisedError extends Error {
  constructor(
    message: string,
    readonly advice: readonly string[],
  ) {
    super(message)
  }
}

/** A compiler was found and cannot be used. Reported as it is, not as "not found". */
class Unusable extends Error {}

/**
 * TypeScript 7 is a native compiler. Its npm package exports a version and no
 * parser, so there is nothing for this command to call. Without this check it
 * read as "typescript was not found", next to the advice to install it, which
 * installs 7 again.
 */
const FIRST_WITHOUT_API = 7

function versionOf(require: NodeRequire, request: string): string | undefined {
  try {
    const manifest = require(
      isAbsolute(request) ? join(request, 'package.json') : `${request}/package.json`,
    ) as {
      name?: unknown
      version?: unknown
    }
    return manifest.name === 'typescript' && typeof manifest.version === 'string'
      ? manifest.version
      : undefined
  } catch {
    return undefined
  }
}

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
      const found = versionOf(require, attempt.request)
      if (found !== undefined && Number(found.split('.')[0]) >= FIRST_WITHOUT_API) {
        throw new Unusable(
          `TypeScript ${found} was found, and it has no parser this command can call: TypeScript 7 and later ship a native compiler without the JavaScript API. ` +
            'Install TypeScript 5 or 6 in any folder (npm install typescript@5) and pass it with --typescript=/path/to/that/node_modules/typescript',
        )
      }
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
        throw new Unusable(
          `TypeScript ${ts.version} at ${resolved} is too old to parse with: ${MIN_MAJOR}.${MIN_MINOR} or later is needed. ` +
            'Pass a newer one with --typescript=/path/to/node_modules/typescript',
        )
      }
      return { ts, from: resolved }
    } catch (err) {
      if (err instanceof Unusable) throw new Error(err.message)
      lastError = err instanceof Error ? err.message.split('\n')[0]! : String(err)
    }
  }

  if (explicit !== undefined) throw new Error(`cannot load TypeScript from ${explicit}: ${lastError}`)
  throw new AdvisedError(
    'the "typescript" package is needed to parse the project (JavaScript included) and was not found.',
    [
      'Install it in the project:   npm install --save-dev typescript@5   (5 or 6; TypeScript 7 has no parser API)',
      'or point at an existing one: ingenium migrate --typescript=/path/to/node_modules/typescript',
    ],
  )
}
