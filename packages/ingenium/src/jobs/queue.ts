import { setLongTimeout, MAX_TIMEOUT_MS, type LongTimeout } from './long-timeout.ts'
import { MemoryQueueStore } from './store-memory.ts'
import type {
  FailedJob,
  QueueOptions,
  QueueStore,
  QueueWorker,
  RetryPolicy,
} from './types.ts'
import { warnBackground } from './warn.ts'

/** Warning `type` used for everything a queue reports. */
const WARNING_TYPE = 'IngeniumQueueWarning'

/** Ceiling for the default backoff. Without it attempt 20 would wait 870 years. */
const MAX_DEFAULT_BACKOFF_MS = 60 * 60 * 1000

/** Default exponential backoff: 100ms, 400ms, 1.6s, 6.4s, ... (4^(n-1) * 100), capped at 1h. */
const defaultBackoffMs = (attempt: number): number =>
  Math.min(MAX_DEFAULT_BACKOFF_MS, 100 * Math.pow(4, attempt - 1))

const DEFAULT_RETRIES: RetryPolicy = { attempts: 3, backoffMs: defaultBackoffMs }

/**
 * Pauses between tries of a store bookkeeping call (`ack` / `retry` / `fail`).
 * Short on purpose: this rides out a blip while holding the worker slot. A
 * longer outage is reported and left to the store's own redelivery.
 */
const BOOKKEEPING_RETRY_DELAYS_MS: readonly number[] = [50, 200, 800]

/** First and largest pause after `store.next()` rejects. Doubles in between. */
const PULL_BACKOFF_MIN_MS = 100
const PULL_BACKOFF_MAX_MS = 30_000

/** How often an idle queue asks a custom store for work. See `QueueOptions.pollIntervalMs`. */
const DEFAULT_POLL_INTERVAL_MS = 1_000

function normalizeAttempts(attempts: unknown, name: string): number {
  // Infinity is meaningful ("retry forever"). NaN is not: `attempt < NaN` is
  // false, so it would silently disable retries.
  if (typeof attempts !== 'number' || Number.isNaN(attempts)) {
    throw new TypeError(
      `ingenium: queue "${name}": retries must be a number of attempts (got ${String(attempts)})`,
    )
  }
  return Math.max(1, Math.floor(attempts))
}

function normalizeRetries(
  retries: number | RetryPolicy | undefined,
  name: string,
): RetryPolicy {
  if (retries === undefined) return DEFAULT_RETRIES
  if (typeof retries === 'number') {
    return { attempts: normalizeAttempts(retries, name), backoffMs: defaultBackoffMs }
  }
  const backoffMs = (retries as Partial<RetryPolicy>).backoffMs ?? defaultBackoffMs
  if (typeof backoffMs !== 'function') {
    throw new TypeError(`ingenium: queue "${name}": retries.backoffMs must be a function`)
  }
  return { attempts: normalizeAttempts(retries.attempts, name), backoffMs }
}

function normalizeConcurrency(concurrency: number | undefined, name: string): number {
  if (concurrency === undefined) return 1
  // NaN would never start a job; Infinity would spin forever filling slots.
  if (typeof concurrency !== 'number' || !Number.isFinite(concurrency)) {
    throw new TypeError(
      `ingenium: queue "${name}": concurrency must be a finite number (got ${String(concurrency)})`,
    )
  }
  return Math.max(1, Math.floor(concurrency))
}

function normalizePollInterval(ms: number | undefined, isMemory: boolean, name: string): number {
  if (ms === undefined) return isMemory ? 0 : DEFAULT_POLL_INTERVAL_MS
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) {
    throw new TypeError(
      `ingenium: queue "${name}": pollIntervalMs must be a non-negative number (got ${String(ms)})`,
    )
  }
  return Math.min(MAX_TIMEOUT_MS, ms)
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms)
    t.unref?.()
  })
}

/**
 * A single named background queue. Wraps a {@link QueueStore} with a worker
 * pool, retry/backoff logic, pause/resume controls, and a `drain()` for
 * graceful shutdown.
 *
 * The pool is event-driven: when a slot frees up, the queue immediately
 * tries to pull another job; if none is ready (empty or all delayed), the
 * pool sleeps until one of:
 *   - a new `add()` call wakes it,
 *   - a delayed job's backoff elapses (timer-based wake),
 *   - the poll interval elapses. Only custom stores are polled: another
 *     process may have enqueued into them, which nothing here can observe.
 *
 * All timers are `unref()`'d so the queue alone never keeps the event loop alive.
 */
export class IngeniumQueue<TData = unknown> {
  readonly name: string
  private readonly store: QueueStore<TData>
  private readonly worker: QueueWorker<TData>
  private readonly retries: RetryPolicy
  private readonly concurrency: number
  private readonly pollIntervalMs: number
  private readonly onFailed: ((job: FailedJob<TData>) => void | Promise<void>) | undefined

  /** Occupied worker slots, including slots still waiting on `store.next()`. */
  private active = 0
  /**
   * One promise per occupied slot. `drain()` waits on a snapshot of this set
   * rather than on `active === 0`, so work pulled after a `reopen()` can't
   * extend a drain that was already under way.
   */
  private readonly running: Set<Promise<void>> = new Set()
  /**
   * The USER's pause. Kept apart from `closed` so `reopen()` can undo a drain
   * without also resuming a queue somebody paused on purpose.
   */
  private paused = false
  /** Whether `drain()` has been called. Blocks both new jobs and new pulls. */
  private closed = false
  /** Set when the pool is started. Protects against double-start. */
  private started = false
  /**
   * Bumped whenever new work may exist. A slot remembers the value from before
   * its `store.next()`; if it differs once `null` comes back, a job arrived
   * while the (async) store was answering and the slot must look again.
   */
  private wakeups = 0
  /** Next poll, delayed-job wake, or pull-failure retry. */
  private wakeTimer: LongTimeout | null = null
  /** Consecutive `store.next()` failures; drives the pull backoff. */
  private pullFailures = 0

  constructor(name: string, opts: QueueOptions<TData>, worker: QueueWorker<TData>) {
    this.name = name
    this.store = opts.store ?? new MemoryQueueStore<TData>()
    this.worker = worker
    this.retries = normalizeRetries(opts.retries, name)
    this.concurrency = normalizeConcurrency(opts.concurrency, name)
    this.pollIntervalMs = normalizePollInterval(
      opts.pollIntervalMs,
      this.store instanceof MemoryQueueStore,
      name,
    )
    this.onFailed = opts.onFailed
  }

  /**
   * Start the worker pool. Idempotent: safe to call multiple times. The
   * pool is also implicitly started by the first `add()` call so direct
   * invocation is optional.
   */
  start(): void {
    if (this.started) return
    this.started = true
    this.wake()
  }

  /** Enqueue a job. Returns the assigned id. */
  async add(data: TData): Promise<{ id: string }> {
    if (this.closed) {
      throw new Error(`ingenium: queue "${this.name}" is closed (no new jobs accepted)`)
    }
    const handle = await this.store.enqueue(data)
    // Lazy-start: first add() triggers worker pool boot if `start()` wasn't called.
    if (!this.started) this.start()
    else this.wake()
    return handle
  }

  /** Approximate number of pending jobs. */
  size(): Promise<number> {
    return this.store.size()
  }

  /** Number of jobs in the dead-letter list. */
  failedCount(): Promise<number> {
    return this.store.failedCount()
  }

  /**
   * Empty the dead-letter list. A no-op for custom stores that don't implement
   * the optional {@link QueueStore.clearFailed}.
   */
  async clearFailed(): Promise<void> {
    await this.store.clearFailed?.()
  }

  /**
   * Stop pulling new jobs from the store. In-flight jobs continue to run
   * until they complete. Idempotent.
   */
  pause(): void {
    this.paused = true
  }

  /**
   * Resume pulling jobs. Wakes the pool, unless the queue has been drained:
   * a drained queue only comes back through {@link reopen}.
   */
  resume(): void {
    if (!this.paused) return
    this.paused = false
    this.wake()
  }

  /**
   * Stop accepting and pulling jobs, then wait for the in-flight ones. If
   * `timeoutMs` elapses first, resolve anyway: the orphaned jobs keep
   * running until they naturally finish (JS can't cancel a Promise), but
   * the framework stops waiting. Omit it (or pass `Infinity`) to wait
   * without a limit.
   *
   * Pending jobs stay in the store. Returns `true` if the queue drained
   * cleanly; `false` on timeout.
   */
  async drain(timeoutMs?: number): Promise<boolean> {
    this.closed = true
    this.clearWakeTimer()
    if (this.running.size === 0) return true

    const idle = Promise.all([...this.running]).then(() => true)
    if (timeoutMs === undefined || timeoutMs === Infinity) return idle

    // Node turns NaN and oversized delays into 1 ms. Treat an oversized limit
    // as the largest real one; treat NaN as "don't wait" so a bad config value
    // can't hang a shutdown.
    const limit = Math.min(MAX_TIMEOUT_MS, Math.max(0, timeoutMs || 0))
    let timer: NodeJS.Timeout | undefined
    const timedOut = new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(false), limit)
      timer.unref?.()
    })
    try {
      return await Promise.race([idle, timedOut])
    } finally {
      clearTimeout(timer)
    }
  }

  /**
   * Undo a {@link drain}: accept and pull jobs again. Exists so an app can
   * `listen()` again after `close()`. A user's own `pause()` stays in force,
   * and a pool that was never started stays unstarted. No-op when not drained.
   */
  reopen(): void {
    if (!this.closed) return
    this.closed = false
    this.wake()
  }

  /** Record that there may be new work, then fill free slots. */
  private wake(): void {
    this.wakeups++
    this.pump(this.concurrency)
  }

  /**
   * Claim up to `limit` free slots, each of which pulls one job. Slots are
   * claimed synchronously (before `store.next()` resolves) so a burst of calls
   * can't oversubscribe the pool.
   */
  private pump(limit: number): void {
    if (!this.started || this.closed || this.paused) return
    for (let n = 0; n < limit && this.active < this.concurrency; n++) {
      this.active++
      // `runSlot` handles its own errors, so this promise never rejects.
      const run: Promise<void> = this.runSlot().finally(() => {
        this.running.delete(run)
      })
      this.running.add(run)
    }
  }

  /** Pull one job and process it. Releases its slot in every outcome. */
  private async runSlot(): Promise<void> {
    const seen = this.wakeups
    let job: { id: string; data: TData; attempt: number } | null
    try {
      job = await this.store.next()
    } catch (err) {
      this.active--
      this.onPullFailure(err)
      return
    }
    this.pullFailures = 0

    if (job === null) {
      this.active--
      if (this.wakeups !== seen) this.pump(1)
      else await this.scheduleIdleWake()
      return
    }

    // A poll claims a single slot so idle replicas stay cheap. Finding a job
    // is the cue that there may be more: fill the rest of the pool.
    this.pump(this.concurrency)
    try {
      await this.runJob(job)
    } catch (err) {
      // runJob() handles every expected failure; never let a bug here surface
      // as an unhandled rejection.
      warnBackground(WARNING_TYPE, `queue "${this.name}" job ${job.id}`, err)
    } finally {
      this.active--
      // Refill the freed slot on the next macrotask, not synchronously. A
      // synchronous refill would chain pickup of the *next* job into the same
      // microtask run as this job's completion, so the pool would never be
      // observably idle between jobs (active would dip and immediately rise
      // within one turn). Deferring to setImmediate yields a macrotask
      // boundary where `active` reflects only genuinely-running jobs.
      const t = setImmediate(() => this.wake())
      t.unref?.()
    }
  }

  /** Run the worker and record the outcome in the store. */
  private async runJob(job: { id: string; data: TData; attempt: number }): Promise<void> {
    if (job.attempt > this.retries.attempts) {
      // Only a store that redelivers after a crash gets here. Running the job
      // again would let one that kills the process do so forever.
      await this.deadLetter(
        job,
        new Error(`job was redelivered after its last attempt (${this.retries.attempts})`),
      )
      return
    }

    try {
      await this.worker({ id: job.id, data: job.data, attempt: job.attempt })
    } catch (err) {
      await this.onWorkerError(job, err)
      return
    }

    // Outside the try above on purpose: the work is DONE, so a store error
    // here must not send the job down the retry path and run it twice.
    try {
      await this.bookkeep(() => this.store.ack(job.id))
    } catch (err) {
      warnBackground(
        WARNING_TYPE,
        `queue "${this.name}" finished job ${job.id} but could not ack it`,
        err,
      )
    }
  }

  private async onWorkerError(
    job: { id: string; data: TData; attempt: number },
    err: unknown,
  ): Promise<void> {
    if (job.attempt >= this.retries.attempts) {
      await this.deadLetter(job, err)
      return
    }
    const delay = this.backoffFor(job.attempt)
    try {
      await this.bookkeep(() => this.store.retry(job.id, delay))
    } catch (storeErr) {
      // Fall back to the dead-letter list so the job is at least visible
      // instead of stuck in-flight.
      warnBackground(
        WARNING_TYPE,
        `queue "${this.name}" could not schedule a retry of job ${job.id}`,
        storeErr,
      )
      await this.deadLetter(job, err, true)
      return
    }
    // The memory store reports its own earliest due time. For any other store
    // this is the only moment we learn when the job becomes due.
    if (!this.store.earliestPendingAt) {
      setLongTimeout(() => this.wake(), Date.now() + delay)
    }
  }

  /**
   * The policy's delay, or the default one when user code throws or returns
   * something unusable. A throw used to strand the job in-flight, and a NaN
   * due time compares false with everything, so the job never came due.
   */
  private backoffFor(attempt: number): number {
    try {
      const ms = this.retries.backoffMs(attempt)
      if (typeof ms === 'number' && Number.isFinite(ms)) return Math.max(0, ms)
      throw new TypeError(`expected a finite number, got ${String(ms)}`)
    } catch (err) {
      warnBackground(
        WARNING_TYPE,
        `queue "${this.name}" retries.backoffMs(${attempt}) failed, using the default backoff`,
        err,
      )
      return defaultBackoffMs(attempt)
    }
  }

  /**
   * Run a store call, retrying briefly. `ack`, `retry` and `fail` are no-ops
   * for a job that is no longer in-flight, so repeating one that actually got
   * through is harmless.
   */
  private async bookkeep(op: () => Promise<void>): Promise<void> {
    for (let i = 0; ; i++) {
      try {
        await op()
        return
      } catch (err) {
        if (i >= BOOKKEEPING_RETRY_DELAYS_MS.length) throw err
        await sleep(BOOKKEEPING_RETRY_DELAYS_MS[i]!)
      }
    }
  }

  private async deadLetter(
    job: { id: string; data: TData; attempt: number },
    lastError: unknown,
    attemptsLeft = false,
  ): Promise<void> {
    try {
      await this.bookkeep(() => this.store.fail(job.id))
    } catch (err) {
      warnBackground(
        WARNING_TYPE,
        `queue "${this.name}" could not move job ${job.id} to the dead-letter list`,
        err,
      )
      // Neither retried nor dead-lettered, so a store with redelivery will hand
      // it out again. Calling `onFailed` now would announce the death of a job
      // that may yet succeed. A job that is out of attempts is reported even
      // so: this may be the only signal the app gets.
      if (attemptsLeft) return
    }
    if (!this.onFailed) {
      warnBackground(
        WARNING_TYPE,
        `queue "${this.name}" gave up on job ${job.id} after attempt ${job.attempt}`,
        lastError,
      )
      return
    }
    try {
      await this.onFailed({ id: job.id, data: job.data, attempt: job.attempt, lastError })
    } catch (err) {
      warnBackground(WARNING_TYPE, `queue "${this.name}" onFailed handler threw`, err)
    }
  }

  /**
   * Back off after `store.next()` rejects, then try again. Without the retry
   * one connection blip would stop the pool until the next `add()`.
   */
  private onPullFailure(err: unknown): void {
    // Concurrent slots fail together. Count and report that as one failure.
    if (this.pullFailures > 0 && this.wakeTimer !== null) return
    const delay = Math.min(PULL_BACKOFF_MAX_MS, PULL_BACKOFF_MIN_MS * 2 ** this.pullFailures)
    // Once per outage, not once per try.
    if (this.pullFailures === 0) {
      warnBackground(
        WARNING_TYPE,
        `queue "${this.name}" could not read its store, retrying with backoff`,
        err,
      )
    }
    this.pullFailures++
    this.armWake(Date.now() + delay, 1)
  }

  /** The store had nothing ready: arrange to look again when it might. */
  private async scheduleIdleWake(): Promise<void> {
    let due: number | null = null
    if (this.store.earliestPendingAt) {
      const seen = this.wakeups
      try {
        const at = await this.store.earliestPendingAt()
        // Ignore junk, and never look again sooner than a few ms: a store whose
        // clock runs behind ours would report a past due time while next()
        // still finds nothing, and we'd spin.
        if (typeof at === 'number' && !Number.isNaN(at)) due = Math.max(at, Date.now() + 5)
      } catch {
        // Optional optimisation; the poll below still covers us.
      }
      // Woken while we were asking: that wake has already looked for work.
      if (this.wakeups !== seen) return
    }
    if (this.pollIntervalMs > 0) {
      const pollAt = Date.now() + this.pollIntervalMs
      due = due === null ? pollAt : Math.min(due, pollAt)
    }
    if (due !== null) this.armWake(due, 1)
  }

  private armWake(at: number, slots: number): void {
    this.clearWakeTimer()
    if (this.closed) return
    this.wakeTimer = setLongTimeout(() => {
      this.wakeTimer = null
      this.wakeups++
      this.pump(slots)
    }, at)
  }

  private clearWakeTimer(): void {
    this.wakeTimer?.clear()
    this.wakeTimer = null
  }
}
