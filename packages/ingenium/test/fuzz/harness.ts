/**
 * Runner shared by every fuzz property.
 *
 * One code path, two ways to run it:
 *
 * - Short mode, the default: a fixed seed and a fixed number of cases per
 *   property, a few seconds in total. It is part of every `vitest run`.
 * - Long mode, switched on by the environment:
 *     FUZZ_SEED        first seed of the run (case `i` uses `FUZZ_SEED + i`)
 *     FUZZ_ITERATIONS  cases per property
 *     FUZZ_SECONDS     time budget per test file, shared between its properties
 *   With `FUZZ_SECONDS` and no seed, a fresh seed is drawn and printed.
 *
 * A long run ends each property with one line: seed, cases, requests, rate.
 * `FUZZ_VERBOSE=1` prints that line in short mode too. Vitest shows it with
 * `--reporter=verbose`.
 *
 * A case is rebuilt from its seed alone, so the report of a failure carries
 * the seed, the case after shrinking, and the command that replays it.
 */
import { randomInt } from 'node:crypto'
import { describe, it } from 'vitest'
import { Rng } from './prng.ts'

/** Why a case failed. `kind` keeps shrinking from drifting to another bug. */
export interface Violation {
  kind: string
  message: string
}

/** Counters a property reports in its summary line. */
export interface Stats {
  cases: number
  requests: number
  /** Whatever else a property wants counted, e.g. how many requests timed out. */
  counters: Record<string, number>
}

/** Add to a named counter of `stats`. */
export function count(stats: Stats, name: string, by = 1): void {
  stats.counters[name] = (stats.counters[name] ?? 0) + by
}

export interface PropertyDef<C> {
  /**
   * Shown in reports and passed to `-t` in the replay command, which reads it
   * as a regular expression: keep it free of `(`, `)`, `[`, `+` and the like.
   */
  name: string
  /** First seed in short mode. Fixed, so that every pull request runs the same cases. */
  seed: number
  /** Cases in short mode. */
  iterations: number
  /** Share of the file's `FUZZ_SECONDS` this property gets. Default 1. */
  weight?: number
  generate(rng: Rng): C
  /** Resolves with `null` when the case holds. Must give the same answer every time. */
  check(c: C, stats: Stats): Promise<Violation | null>
  /** Simpler variants of a failing case, most promising first. */
  shrink?(c: C, violation: Violation): Iterable<C>
  /** The case as text a person can paste into a test. */
  show(c: C): string
  /** Runs once before the first case, e.g. to silence warnings. */
  setup?(): void | Promise<void>
  /**
   * Runs once after the last case. May throw when the counters show that the
   * run exercised nothing; that is reported only if no case failed.
   */
  teardown?(stats: Stats): void | Promise<void>
}

export interface FuzzProperty {
  name: string
  weight: number
  run(file: string, budgetMs: number | null): Promise<void>
}

interface FuzzEnv {
  seed: number | undefined
  iterations: number | undefined
  seconds: number | undefined
  verbose: boolean
}

function readNumber(name: string, integer: boolean): number | undefined {
  const raw = process.env[name]
  if (raw === undefined || raw === '') return undefined
  const value = Number(raw)
  if (!Number.isFinite(value) || value < 0 || (integer && !Number.isInteger(value))) {
    throw new Error(`${name} must be a non-negative ${integer ? 'integer' : 'number'}, got '${raw}'`)
  }
  return value
}

function readEnv(): FuzzEnv {
  const iterations = readNumber('FUZZ_ITERATIONS', true)
  const seconds = readNumber('FUZZ_SECONDS', false)
  let seed = readNumber('FUZZ_SEED', true)
  if (seed !== undefined && seed > 0xffffffff) {
    throw new Error(`FUZZ_SEED must fit in 32 bits, got ${seed}`)
  }
  // A time budget without a seed means "look for something new".
  if (seed === undefined && seconds !== undefined) seed = randomInt(0x7fffffff)
  return { seed, iterations, seconds, verbose: process.env['FUZZ_VERBOSE'] === '1' }
}

const ENV = readEnv()

/** True when any `FUZZ_*` variable selects something other than the fixed short run. */
export const LONG_MODE =
  ENV.seed !== undefined || ENV.iterations !== undefined || ENV.seconds !== undefined

/** Generous: the short run takes a second or two, CI on Windows can be much slower. */
const SHORT_TIMEOUT_MS = 60_000
/** Extra time a long run may spend shrinking after its budget is used up. */
const SHRINK_ALLOWANCE_MS = 120_000
const SHRINK_MAX_CHECKS = 2_000
const SHRINK_MAX_MS = 30_000

/**
 * Register the properties of one test file.
 *
 * @param file path of the test file from the repository root, for the replay command
 */
export function fuzzSuite(file: string, title: string, properties: FuzzProperty[]): void {
  const totalWeight = properties.reduce((sum, p) => sum + p.weight, 0)
  describe(title, () => {
    for (const p of properties) {
      const budgetMs = ENV.seconds === undefined ? null : (ENV.seconds * 1000 * p.weight) / totalWeight
      let timeout = SHORT_TIMEOUT_MS
      if (budgetMs !== null) timeout = budgetMs + SHRINK_ALLOWANCE_MS
      // An iteration count without a budget has no predictable duration.
      else if (ENV.iterations !== undefined) timeout = 24 * 60 * 60 * 1000
      it(p.name, { timeout }, () => p.run(file, budgetMs))
    }
  })
}

export function property<C>(def: PropertyDef<C>): FuzzProperty {
  return {
    name: def.name,
    weight: def.weight ?? 1,
    run: (file, budgetMs) => runProperty(def, file, budgetMs),
  }
}

async function runProperty<C>(def: PropertyDef<C>, file: string, budgetMs: number | null): Promise<void> {
  const baseSeed = ENV.seed ?? def.seed
  // With a time budget the count is open ended unless one was given as well.
  const iterations = ENV.iterations ?? (budgetMs === null ? def.iterations : Infinity)
  const stats: Stats = { cases: 0, requests: 0, counters: {} }
  const started = performance.now()
  const deadline = budgetMs === null ? Infinity : started + budgetMs

  await def.setup?.()
  let failure: FuzzFailure | null = null
  try {
    for (let i = 0; i < iterations && performance.now() < deadline; i++) {
      const seed = (baseSeed + i) >>> 0
      const c = def.generate(new Rng(seed))
      const violation = await checkSafely(def, c, stats)
      stats.cases++
      if (violation === null) continue
      const shrunk = await shrink(def, c, violation, stats)
      failure = new FuzzFailure(report(def, file, { seed, baseSeed, index: i }, shrunk))
      break
    }
  } finally {
    try {
      await def.teardown?.(stats)
    } catch (err) {
      // A failing case is the finding; a complaint of the teardown must not replace it.
      if (failure === null) throw err
    }
  }
  if (failure !== null) throw failure

  if (LONG_MODE || ENV.verbose) {
    const seconds = (performance.now() - started) / 1000
    const rate = seconds > 0 ? Math.round(stats.requests / seconds) : 0
    const counters = Object.entries(stats.counters)
      .map(([name, value]) => `, ${value} ${name}`)
      .join('')
    console.log(
      `[fuzz] ${def.name}: seed ${baseSeed}, ${stats.cases} cases, ${stats.requests} requests${counters} ` +
        `in ${seconds.toFixed(1)}s (${rate} requests/s), no violation`,
    )
  }
}

/** An exception inside a check is a finding too, and must not lose the seed. */
async function checkSafely<C>(def: PropertyDef<C>, c: C, stats: Stats): Promise<Violation | null> {
  try {
    return await def.check(c, stats)
  } catch (err) {
    const text = err instanceof Error ? (err.stack ?? err.message) : String(err)
    return { kind: 'threw', message: `the check threw: ${text}` }
  }
}

interface Shrunk<C> {
  minimal: C
  violation: Violation
  steps: number
  checks: number
}

/**
 * Greedy: take the first simpler variant that still fails the same way, start
 * over from it, stop when none does. Bounded in checks and in time because a
 * variant may cost a server start.
 */
async function shrink<C>(def: PropertyDef<C>, failing: C, violation: Violation, stats: Stats): Promise<Shrunk<C>> {
  const out: Shrunk<C> = { minimal: failing, violation, steps: 0, checks: 0 }
  if (def.shrink === undefined) return out
  const deadline = performance.now() + SHRINK_MAX_MS
  const scratch: Stats = { cases: 0, requests: 0, counters: {} }
  let progressed = true
  while (progressed) {
    progressed = false
    for (const candidate of def.shrink(out.minimal, out.violation)) {
      if (out.checks >= SHRINK_MAX_CHECKS || performance.now() > deadline) return out
      out.checks++
      const v = await checkSafely(def, candidate, scratch)
      if (v === null || v.kind !== out.violation.kind) continue
      out.minimal = candidate
      out.violation = v
      out.steps++
      progressed = true
      break
    }
  }
  stats.requests += scratch.requests
  return out
}

/** Thrown with the whole report as its message, so that vitest prints all of it. */
export class FuzzFailure extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'FuzzFailure'
  }
}

function indent(text: string): string {
  return text
    .split('\n')
    .map((line) => '    ' + line)
    .join('\n')
}

function report<C>(
  def: PropertyDef<C>,
  file: string,
  at: { seed: number; baseSeed: number; index: number },
  shrunk: Shrunk<C>,
): string {
  const env = `FUZZ_SEED=${at.seed} FUZZ_ITERATIONS=1`
  const command = `npx vitest run ${file} -t "${def.name}"`
  return [
    `Fuzz property failed: ${def.name}`,
    '',
    `  seed: ${at.seed} (case ${at.index + 1} of the run that started at seed ${at.baseSeed})`,
    '',
    '  violation:',
    indent(shrunk.violation.message),
    '',
    `  minimal failing case (${shrunk.steps} shrink steps, ${shrunk.checks} variants tried):`,
    indent(def.show(shrunk.minimal)),
    '',
    '  reproduce:',
    `    ${env} ${command}`,
    '  reproduce in PowerShell:',
    `    $env:FUZZ_SEED='${at.seed}'; $env:FUZZ_ITERATIONS='1'; ${command}`,
    '',
  ].join('\n')
}
