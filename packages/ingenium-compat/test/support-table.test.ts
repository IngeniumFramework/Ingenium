/**
 * `docs/express-middleware-support.md` is a promise to readers. This keeps it
 * honest: every row names a version that is the installed one, and tests that
 * exist. A row whose test was renamed or deleted fails here, not in a bug
 * report.
 */
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const here = dirname(fileURLToPath(import.meta.url))
const repo = join(here, '..', '..', '..')
const doc = readFileSync(join(repo, 'docs', 'express-middleware-support.md'), 'utf8')

interface Row {
  name: string
  version: string
  status: string
  file: string
  titles: string[]
}

/** The rows of the table under "## The table". */
function rows(): Row[] {
  const section = doc.split(/^## /m).find((part) => part.startsWith('The table'))
  if (!section) throw new Error('docs/express-middleware-support.md has no "## The table" section')
  return section
    .split('\n')
    .filter((line) => line.startsWith('| `'))
    .map((line) => {
      const cells = line.split('|').map((cell) => cell.trim())
      const [, pkg = '', version = '', status = '', , tests = ''] = cells
      const quoted = [...tests.matchAll(/`([^`]+)`/g)].map((m) => m[1]!)
      return {
        name: /^`([^`]+)`/.exec(pkg)?.[1] ?? '',
        version,
        status,
        file: quoted[0] ?? '',
        titles: quoted.slice(1),
      }
    })
}

/** As Node resolves it from this package: its own `node_modules` first, then the root's. */
function installedVersion(name: string): string | undefined {
  for (const base of [join(here, '..'), repo]) {
    const manifest = join(base, 'node_modules', ...name.split('/'), 'package.json')
    if (existsSync(manifest)) return (JSON.parse(readFileSync(manifest, 'utf8')) as { version: string }).version
  }
  return undefined
}

describe('the support table', () => {
  const table = rows()

  it('has a row for each package the tests cover', () => {
    expect(table.length).toBeGreaterThanOrEqual(25)
    expect(new Set(table.map((row) => row.status))).toEqual(new Set(['Works', 'Works, with a caveat', 'Not supported']))
  })

  it.each(table.map((row) => [row.name, row] as const))('%s: the version is the installed one', (_name, row) => {
    expect(installedVersion(row.name), `${row.name} is not installed`).toBe(row.version)
  })

  it.each(table.map((row) => [`${row.name} (${row.titles[0]})`, row] as const))(
    '%s: the tests it names exist',
    (_name, row) => {
      const file = join(here, 'differential', row.file)
      expect(existsSync(file), `${row.file} does not exist`).toBe(true)
      const source = readFileSync(file, 'utf8')
      expect(row.titles.length).toBeGreaterThan(0)
      for (const title of row.titles) {
        // As a `describe` or `it` title, or as an entry of a `describe.each` list.
        const literal = `'${title.replaceAll("'", "\\'")}'`
        expect(source.includes(literal), `${row.file} has no test titled ${literal}`).toBe(true)
      }
      // A caveat or a refusal has to be pinned by a test that says so.
      if (row.status === 'Not supported') {
        expect(row.titles.some((title) => title.startsWith('not supported:'))).toBe(true)
      }
    },
  )
})
