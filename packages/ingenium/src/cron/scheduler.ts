import { setLongTimeout, type LongTimeout } from '../jobs/long-timeout.ts'
import { warnBackground } from '../jobs/warn.ts'
import { assertTimezone, nextFireFrom, parseCronSpec, type CronMatch } from './parser.ts'

/** Warning `type` used for everything a cron job reports. */
const WARNING_TYPE = 'IngeniumCronWarning'

/**
 * Longest single sleep while waiting for a slot. Far below the `setTimeout`
 * limit so that a stepped clock or a suspended machine delays a job by at most
 * this much, instead of by however long the machine was away.
 */
const MAX_HOP_MS = 60 * 60 * 1000

/**
 * Handler signature for `app.cron(...)` jobs. Receives the scheduled fire
 * time AND a fresh `now` so handlers can detect drift / late starts.
 */
export type CronHandler = (ctx: { now: Date; firedAt: Date }) => unknown | Promise<unknown>

/** Options for {@link IngeniumCronJob}. */
export interface CronOptions {
  /** IANA timezone for the spec. Default `'UTC'`. An unknown zone throws at registration. */
  timezone?: string
  /**
   * If `true`, fire once at `start()` BEFORE waiting for the next scheduled
   * slot. The synthetic `firedAt` for this immediate run is `now`. Fires again
   * on every restart, i.e. also when an app listens again after `close()`.
   * Default `false`.
   */
  runOnStart?: boolean
  /**
   * Behavior when a previous run is still in flight at the next fire time.
   *   - `'skip'`  → drop the new tick (default).
   *   - `'queue'` → queue ONE pending run; subsequent ticks during the same
   *      pile-up still drop. (We don't do unbounded queuing; that's an
   *      anti-pattern that hides bugs.)
   */
  overlap?: 'skip' | 'queue'
  /** Optional name for logs / introspection. Defaults to the original spec. */
  name?: string
}

/**
 * A single scheduled cron job. Owns its parsed spec, a one-shot rescheduler,
 * and bookkeeping for in-flight runs.
 *
 * Lifecycle: `start()` arms the first timer; `stop()` cancels it; a stopped
 * job can be started again. The timer is `unref()`'d so a registered cron
 * alone never keeps the event loop alive: production apps that have an HTTP
 * listener will keep running normally; standalone scripts will exit when other
 * work finishes.
 */
export class IngeniumCronJob {
  readonly name: string
  readonly spec: string
  readonly timezone: string
  readonly overlap: 'skip' | 'queue'
  private readonly match: CronMatch
  private readonly handler: CronHandler
  private readonly runOnStart: boolean

  private timer: LongTimeout | null = null
  private inFlight = 0
  private queuedRun: { firedAt: Date } | null = null
  private nextAt: Date | null = null
  private started = false

  constructor(spec: string, opts: CronOptions, handler: CronHandler) {
    this.spec = spec
    this.match = parseCronSpec(spec)
    this.timezone = opts.timezone ?? 'UTC'
    // Here rather than at the first `start()`: a typo should point at the
    // `app.cron(...)` line, not fail the first request that composes the app.
    assertTimezone(this.timezone)
    this.overlap = opts.overlap ?? 'skip'
    this.runOnStart = opts.runOnStart ?? false
    this.name = opts.name ?? spec
    this.handler = handler
  }

  /** Arm the scheduler. Idempotent while running; restarts a stopped job. */
  start(): void {
    if (this.started) return
    this.started = true
    const now = new Date()
    if (this.runOnStart) {
      // Fire immediately (synthetic `firedAt = now`), then schedule.
      this.dispatch(now)
    }
    this.scheduleNext(now)
  }

  /** Cancel the scheduler. In-flight runs continue until they naturally finish. */
  stop(): void {
    this.started = false
    this.timer?.clear()
    this.timer = null
    this.queuedRun = null
    this.nextAt = null
  }

  /** Next scheduled fire time, or `null` if not started / stopped. */
  nextRunAt(): Date | null {
    return this.nextAt
  }

  /** Are there currently any in-flight invocations of the handler? */
  isRunning(): boolean {
    return this.inFlight > 0
  }

  /** @internal Test helper: does this job have its wake timer armed? */
  hasArmedTimer(): boolean {
    return this.timer !== null
  }

  private scheduleNext(after: Date): void {
    const next = nextFireFrom(this.match, after, this.timezone)
    if (!next) {
      this.nextAt = null
      warnBackground(
        WARNING_TYPE,
        `cron job "${this.name}" will never run`,
        `spec "${this.spec}" matches no date`,
      )
      return
    }
    this.nextAt = next
    this.timer = setLongTimeout(
      () => {
        this.timer = null
        this.dispatch(next)
        // The handler runs in a later microtask, so `started` can't change
        // between these two lines. Searching from the later of the slot and
        // the clock means a clock stepped backwards can't repeat this slot,
        // and a late wake (suspended laptop) doesn't replay every missed one.
        this.scheduleNext(new Date(Math.max(Date.now(), next.getTime())))
      },
      next.getTime(),
      MAX_HOP_MS,
    )
  }

  private dispatch(firedAt: Date): void {
    if (this.inFlight > 0) {
      // Overlap path. `'skip'` drops; `'queue'` records ONE pending run.
      if (this.overlap === 'queue' && this.queuedRun === null) {
        this.queuedRun = { firedAt }
      }
      return
    }
    this.runOnce(firedAt)
  }

  private runOnce(firedAt: Date): void {
    this.inFlight++
    void Promise.resolve()
      .then(() => this.handler({ now: new Date(), firedAt }))
      .catch((err: unknown) => {
        // Must not crash the scheduler, must not disappear either: nobody
        // awaits a cron handler, so this is the only trace of the failure.
        warnBackground(WARNING_TYPE, `cron job "${this.name}" failed`, err)
      })
      .finally(() => {
        this.inFlight--
        // If a queued run is waiting, drain it now. `stop()` clears it.
        if (this.queuedRun !== null && this.inFlight === 0) {
          const pending = this.queuedRun
          this.queuedRun = null
          this.runOnce(pending.firedAt)
        }
      })
  }
}
