// The proof behind `ingenium migrate`: every fixture app is run twice, once as
// written on real Express and once after the migration on Ingenium, and both
// get the same requests. A response may only differ where the report that the
// command printed for that app says so.

import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { spawnSync } from 'node:child_process'
import { readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'

import {
  copyFixture,
  FIXTURES,
  judge,
  linkDependencies,
  makeWorkDir,
  rawHeaderNames,
  REPO,
  reportedCodes,
  runMigrate,
  send,
  snapshot,
  startApp,
  type FixtureRequest,
  type RunningApp,
} from './migrate-harness.ts'

const require = createRequire(import.meta.url)
const TSC = join(dirname(require.resolve('typescript/package.json')), 'bin', 'tsc')

interface Case {
  name: string
  /** 3 when the app has code the command must leave alone. */
  exitCode: 0 | 3
}

const CASES: Case[] = [
  { name: 'cjs-basic', exitCode: 0 },
  { name: 'esm-ts', exitCode: 0 },
  { name: 'esm-js', exitCode: 0 },
  { name: 'cjs-partial', exitCode: 3 },
]

describe.each(CASES)('migrate $name: Express and the migrated copy answer alike', ({ name, exitCode }) => {
  const requests = JSON.parse(readFileSync(join(FIXTURES, name, 'requests.json'), 'utf8')) as FixtureRequest[]
  let work: string
  let migratedDir: string
  let report = ''
  let codes: Set<string>
  let express: RunningApp
  let migrated: RunningApp

  beforeAll(async () => {
    work = makeWorkDir()
    const expressDir = copyFixture(name, work, 'express')
    migratedDir = copyFixture(name, work, 'migrated')

    const before = snapshot(migratedDir)
    const dry = await runMigrate(migratedDir, false)
    expect(snapshot(migratedDir), 'a dry run must not touch the project').toEqual(before)
    expect(dry.exitCode).toBe(exitCode)

    const written = await runMigrate(migratedDir, true)
    expect(written.exitCode).toBe(exitCode)
    report = written.output
    codes = reportedCodes(report)
    // What the dry run announced is what the real run reported.
    expect([...reportedCodes(dry.output)].sort()).toEqual([...codes].sort())

    linkDependencies(expressDir)
    linkDependencies(migratedDir)
    ;[express, migrated] = await Promise.all([startApp(expressDir), startApp(migratedDir)])
  }, 90_000)

  afterAll(async () => {
    await express?.stop()
    await migrated?.stop()
    if (work !== undefined) rmSync(work, { recursive: true, force: true, maxRetries: 5 })
  })

  it('runs on Ingenium, not on Express', () => {
    const main = (JSON.parse(readFileSync(join(migratedDir, 'package.json'), 'utf8')) as { main: string })
      .main
    const entry = readFileSync(join(migratedDir, main), 'utf8')
    const all = Object.entries(snapshot(migratedDir))
      .filter(([path]) => /\.[cm]?[jt]s$/.test(path) && !path.startsWith('node_modules'))
      .map(([, text]) => text)
      .join('\n')
    expect(all).toMatch(/\bingenium\(\)/)
    expect(all).not.toMatch(/=\s*express\(\)/)
    expect(entry).not.toMatch(/=\s*express\(\)/)
  })

  it.each(requests.map((request) => [`${request.method ?? 'GET'} ${request.path}`, request] as const))(
    '%s',
    async (_label, request) => {
      const [fromExpress, fromIngenium] = [
        await send(express.port, request),
        await send(migrated.port, request),
      ]
      const violation = judge(request, fromExpress, fromIngenium, codes)
      expect(violation, `${violation}\n\nserver output:\n${migrated.output()}`).toBeUndefined()
    },
  )

  it('sends the same header names in lower case, which the report says', async () => {
    const path = requests[0]!.path
    const [fromExpress, fromIngenium] = [
      await rawHeaderNames(express.port, path),
      await rawHeaderNames(migrated.port, path),
    ]
    // Node writes Date and Connection itself, in both servers.
    const own = (names: string[]): string[] =>
      names.filter((name) => !['Date', 'Connection', 'Keep-Alive'].includes(name))
    const expected = own(fromExpress).filter((name) => !['X-Powered-By', 'ETag'].includes(name))
    expect(own(fromIngenium).sort()).toEqual(expected.map((name) => name.toLowerCase()).sort())
    expect(expected.some((name) => name !== name.toLowerCase())).toBe(true)
    expect(codes).toContain('HEADER_CASE')
  })

  it('names only differences that the report lists', () => {
    for (const request of requests) {
      for (const code of request.differs ?? []) expect(codes, `${code} for ${request.path}`).toContain(code)
    }
  })
})

describe('migrate esm-ts: the migrated project still type-checks', () => {
  let work: string

  beforeAll(() => {
    work = makeWorkDir()
  })
  afterAll(() => {
    rmSync(work, { recursive: true, force: true, maxRetries: 5 })
  })

  it('passes tsc under its own strict tsconfig', async () => {
    const dir = copyFixture('esm-ts', work, 'typed')
    await runMigrate(dir, true)
    // The project's own options stay in force; only the packages of this
    // repository are pointed at their sources.
    writeFileSync(
      join(dir, 'tsconfig.repo.json'),
      JSON.stringify({
        extends: './tsconfig.json',
        compilerOptions: {
          allowImportingTsExtensions: true,
          paths: {
            ingenium: [join(REPO, 'packages/ingenium/src/index.ts')],
            'ingenium-compat': [join(REPO, 'packages/ingenium-compat/src/index.ts')],
          },
          typeRoots: [join(REPO, 'node_modules/@types')],
        },
        include: ['src/**/*.ts'],
      }),
    )
    linkDependencies(dir)
    const result = spawnSync(process.execPath, [TSC, '-p', 'tsconfig.repo.json'], {
      cwd: dir,
      encoding: 'utf8',
    })
    expect(result.stdout + result.stderr).toBe('')
    expect(result.status).toBe(0)

    // The bridge is a file of the project from now on, so it also has to pass
    // the stricter options a project may have turned on.
    const bridge = readdirSync(join(dir, 'src')).find((name) => name.startsWith('express-bridge.'))
    expect(bridge).toBeDefined()
    writeFileSync(
      join(dir, 'tsconfig.bridge.json'),
      JSON.stringify({
        extends: './tsconfig.repo.json',
        compilerOptions: {
          noUnusedLocals: true,
          noUnusedParameters: true,
          noImplicitReturns: true,
          noUncheckedIndexedAccess: true,
          exactOptionalPropertyTypes: true,
          verbatimModuleSyntax: true,
        },
        include: [],
        files: [`src/${bridge}`],
      }),
    )
    const strict = spawnSync(process.execPath, [TSC, '-p', 'tsconfig.bridge.json'], { cwd: dir, encoding: 'utf8' })
    expect(strict.stdout + strict.stderr).toBe('')
    expect(strict.status).toBe(0)
  }, 120_000)
})
