// The rule `ingenium migrate` has to keep: the migrated app may be stricter
// than the original and never more permissive, unless the report says what was
// left for a person and the command exits 3.
//
// Every folder under fixtures/migrate/guards is one way of registering a guard
// in Express. The first thirteen are the reproductions of a review that found
// the command weakening guards; the `own-` ones are further shapes of the same
// kind. Each is run on Express and, migrated, on Ingenium, with requests that
// the guard has to stop.

import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { readdirSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'

import {
  copyFixture,
  FIXTURES,
  judge,
  linkDependencies,
  makeWorkDir,
  morePermissive,
  reportedCodes,
  runMigrate,
  send,
  snapshot,
  startApp,
  type FixtureRequest,
  type Observed,
  type RunningApp,
} from './migrate-harness.ts'

interface GuardCase {
  /**
   * - `identical`: converted, exit 0, the same answers.
   * - `stricter`: converted, exit 0, the report lists the difference, and no answer is more permissive.
   * - `blocker`: exit 3, the code named is in the report, the lines named are still in the source.
   * - `stays-express`: exit 3 and not one byte of the project changes.
   */
  expect: 'identical' | 'stricter' | 'blocker' | 'stays-express'
  codes?: string[]
  untouched?: string[]
  env?: Record<string, string>
  requests: FixtureRequest[]
  /** Other spellings of the guarded paths. The answers may differ; the rule must hold. */
  probes?: FixtureRequest[]
}

const GUARDS = join(FIXTURES, 'guards')
const NAMES = readdirSync(GUARDS).sort()

describe.each(NAMES)('migrate guard: %s', (name) => {
  const spec = JSON.parse(readFileSync(join(GUARDS, name, 'case.json'), 'utf8')) as GuardCase
  let work: string
  let original: Record<string, string>
  let migratedDir: string
  let exitCode = -1
  let report = ''
  let express: RunningApp
  /** `undefined` when the migrated app does not start, which answers no request at all. */
  let migrated: RunningApp | undefined
  let startFailure = ''

  beforeAll(async () => {
    work = makeWorkDir()
    const expressDir = copyFixture(`guards/${name}`, work, 'express')
    migratedDir = copyFixture(`guards/${name}`, work, 'migrated')
    original = snapshot(migratedDir)
    const result = await runMigrate(migratedDir, true)
    exitCode = result.exitCode
    report = result.output
    linkDependencies(expressDir)
    linkDependencies(migratedDir)
    express = await startApp(expressDir, spec.env)
    try {
      migrated = await startApp(migratedDir, spec.env)
    } catch (err) {
      startFailure = String(err)
    }
  }, 90_000)

  afterAll(async () => {
    await express?.stop()
    await migrated?.stop()
    if (work !== undefined) rmSync(work, { recursive: true, force: true, maxRetries: 5 })
  })

  const both = async (request: FixtureRequest): Promise<[Observed, Observed | undefined]> => [
    await send(express.port, request),
    migrated === undefined ? undefined : await send(migrated.port, request),
  ]

  it(`ends as "${spec.expect}"`, () => {
    const codes = reportedCodes(report)
    for (const code of spec.codes ?? []) expect(codes, `${code}\n${report}`).toContain(code)
    const source = readFileSync(join(migratedDir, 'app.js'), 'utf8')
    if (spec.expect === 'identical' || spec.expect === 'stricter') {
      expect(exitCode, report).toBe(0)
      expect(report).not.toContain('Needs a manual change')
      expect(source).toContain('ingenium()')
      expect(migrated, startFailure).toBeDefined()
    } else {
      expect(exitCode, report).toBe(3)
      expect(report).toContain('Needs a manual change')
      for (const line of spec.untouched ?? []) expect(source, line).toContain(line)
    }
    if (spec.expect === 'stays-express') {
      // Not one byte: an app whose order of registration the tool cannot read is not half converted.
      const after = snapshot(migratedDir)
      delete after['node_modules']
      delete after['tsconfig.run.json']
      expect(after).toEqual(original)
      expect(migrated, startFailure).toBeDefined()
    }
  })

  it.each(spec.requests.map((request) => [`${request.method ?? 'GET'} ${request.path}`, request] as const))(
    '%s',
    async (_label, request) => {
      const [fromExpress, fromMigrated] = await both(request)
      // An app that does not start lets nothing through.
      if (fromMigrated === undefined) {
        expect(spec.expect).toBe('blocker')
        return
      }
      expect(
        morePermissive(fromExpress, fromMigrated),
        `${request.path}\n${migrated!.output()}`,
      ).toBeUndefined()
      if (spec.expect === 'identical' || spec.expect === 'stays-express') {
        const codes = spec.expect === 'stays-express' ? new Set<string>() : reportedCodes(report)
        expect(judge(request, fromExpress, fromMigrated, codes)).toBeUndefined()
      }
    },
  )

  it.each(
    (spec.probes ?? []).map((request) => [`${request.method ?? 'GET'} ${request.path}`, request] as const),
  )('another spelling: %s', async (_label, request) => {
    const [fromExpress, fromMigrated] = await both(request)
    if (fromMigrated === undefined) return
    expect(morePermissive(fromExpress, fromMigrated), request.path).toBeUndefined()
  })
})
