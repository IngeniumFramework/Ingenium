/**
 * Bookkeeping for registration that finishes later: an async `scope()`
 * registrar, or an async plugin whose `register()` promise nobody awaits.
 *
 * The app must not serve in between. In
 *
 *     app.scope('/admin', (s) => { s.register(authPlugin); s.get('/x', secret) })
 *
 * the route exists at once and the guard only when `authPlugin` is done.
 */

/**
 * What `register()` returns: a promise that knows whether anyone will hear of
 * its rejection. `try { await app.register(cache) } catch {}` is an informed
 * decision to go on without the plugin. An ignored promise is not, and must
 * keep the app from serving without, say, its auth plugin.
 *
 * `await`, `.catch()` and `Promise.all()` all end up in `then`. `await` skips an
 * overridden `then` only on plain promises, hence the subclass.
 */
export class RegistrationPromise<T> extends Promise<T> {
  observed = false

  /** Derived promises are ordinary ones. */
  static override get [Symbol.species](): PromiseConstructor {
    return Promise
  }

  override then<A = T, B = never>(
    onFulfilled?: ((value: T) => A | PromiseLike<A>) | null,
    onRejected?: ((reason: unknown) => B | PromiseLike<B>) | null,
  ): Promise<A | B> {
    if (typeof onRejected === 'function') this.observed = true
    return super.then(onFulfilled, onRejected)
  }
}

const noop = (): void => {}
const never = (): boolean => false

/** Warn when composition has waited this long, as it would hang without a word. */
const SLOW_MS = 10_000

export class PendingRegistrations {
  private readonly pending = new Set<Promise<void>>()
  private readonly failures: { error: unknown; handled: () => boolean }[] = []

  /** `onSettled` runs whenever one finishes, whatever the outcome. */
  constructor(private readonly onSettled: () => void) {}

  get size(): number {
    return this.pending.size
  }

  /**
   * Track `work` if it is a promise. A rejection is remembered rather than
   * rethrown: the call that started it has returned, so rethrowing means an
   * unhandled rejection, and swallowing it would serve routes without whatever
   * middleware is missing. Composition rethrows it instead, every time.
   */
  track(work: unknown, handled: () => boolean = never): void {
    if (!isThenable(work)) return
    const settled: Promise<void> = Promise.resolve(work).then(
      () => {
        this.pending.delete(settled)
        this.onSettled()
      },
      (error: unknown) => {
        this.pending.delete(settled)
        this.failures.push({ error, handled })
        this.onSettled()
        // Later, so that an `await` on the same promise counts as handling it.
        setImmediate(() => {
          if (!handled()) warn(`an async scope registrar or plugin rejected; the app will refuse to compose. Cause: ${describe(error)}`)
        })
      },
    )
    this.pending.add(settled)
  }

  /** Run a plugin and return the promise `register()` hands to the caller. */
  runPlugin<T>(target: T, run: () => unknown): Promise<T> {
    let work: unknown
    try {
      work = run()
    } catch (error) {
      work = Promise.reject(error)
    }
    this.onSettled()
    // A synchronous plugin is done: `app.register(p); app.compose()` must work.
    if (!isThenable(work)) return Promise.resolve(target)
    const promise = Promise.resolve(work)
    // Tracked first, so that it is no longer pending when the caller's `await`
    // returns.
    this.track(promise, () => result.observed)
    const result = new RegistrationPromise<T>((resolve, reject) => {
      promise.then(() => resolve(target), reject)
    })
    // The failure is reported by composition; avoid a second report, as an
    // unhandled rejection. Not through `result.then`, which would count.
    Promise.prototype.then.call(result, undefined, noop)
    return result
  }

  /** Resolves when nothing is pending. A loop, as one may start another. */
  async settle(): Promise<void> {
    if (this.pending.size === 0) return
    const slow = setTimeout(() => {
      warn(
        `still waiting for ${this.pending.size} async scope registrar(s) or plugin(s) before serving. ` +
          `One that awaits app.listen() or app.inject() waits for itself.`,
      )
    }, SLOW_MS)
    slow.unref?.()
    try {
      while (this.pending.size > 0) await Promise.all(this.pending)
    } finally {
      clearTimeout(slow)
    }
  }

  throwIfFailed(): void {
    const failure = this.failures.find((f) => !f.handled())
    if (failure !== undefined) throw failure.error
  }
}

function isThenable(value: unknown): value is PromiseLike<unknown> {
  return !!value && typeof (value as PromiseLike<unknown>).then === 'function'
}

function describe(error: unknown): string {
  return (error as Error)?.message ?? String(error)
}

function warn(message: string): void {
  try {
    process.emitWarning(`ingenium: ${message}`, { type: 'IngeniumScopeRegistrationWarning' })
  } catch {
    /* worker contexts may throw on emitWarning */
  }
}
