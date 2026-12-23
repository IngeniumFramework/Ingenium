import { IngeniumContext } from './context.ts'

/** Own-property count of a context nobody has added anything to. */
const PRISTINE = new IngeniumContext()
const PRISTINE_KEYS: ReadonlySet<PropertyKey> = new Set(Reflect.ownKeys(PRISTINE))
const PRISTINE_COUNT = PRISTINE_KEYS.size
const PRISTINE_BODY_COUNT = Reflect.ownKeys(PRISTINE.body).length

/**
 * Methods `withEpochGuard` shadows on the instance and then restores by
 * assignment. After a restore the instance owns a property that is identical
 * to the prototype method, which carries nothing from one request to the next.
 */
const RESTORED_WRITERS: ReadonlySet<PropertyKey> = new Set([
  'json',
  'text',
  'html',
  'send',
  'redirect',
  'stream',
  'jsonWithEtag',
  'status',
  'set',
])

/**
 * A bounded free-list of `IngeniumContext` objects. Acquire on each request,
 * release back when the response has been written. If the pool is empty,
 * a fresh context is allocated; if the pool is full on release, the
 * context is discarded (GC handles it). Never blocks.
 */
export class IngeniumContextPool {
  private readonly pool: IngeniumContext[] = []
  private readonly max: number

  constructor(maxSize = 1024) {
    // NaN and negatives would silently turn pooling off; a string would
    // compare by coercion. Both are configuration mistakes worth a boot error.
    if (typeof maxSize !== 'number' || !(maxSize >= 0)) {
      throw new RangeError(`ingenium: poolSize must be a non-negative number, got ${String(maxSize)}`)
    }
    this.max = maxSize
  }

  /** Acquire a context. Caller must call `release()` when done. */
  acquire(): IngeniumContext {
    const ctx = this.pool.pop()
    if (ctx === undefined) return new IngeniumContext()
    ctx._pooled = false
    return ctx
  }

  /**
   * Reset and return the context to the free list (or discard it).
   *
   * SECURITY: `reset()` only knows the fields the class declares. Anything
   * else a request put on the instance (`ctx.user = ...`, `ctx.session`, a
   * decorator value, a monkeypatched `ctx.json`) would still be there for
   * whoever gets the instance next, which turns `if (ctx.user)` into an auth
   * bypass. Such a context is dropped instead of cleaned: assigning
   * `undefined` would leave `'user' in ctx` true, `delete` would push the
   * instance into dictionary mode, and a non-writable property could not be
   * cleaned at all. Allocating a replacement costs about as much as `reset()`.
   */
  release(ctx: IngeniumContext): void {
    if (ctx._pooled) return
    // A context whose dispatch timed out is POISONED: the orphaned handler is
    // still running and may write to it (headers/status are not epoch-guarded).
    // Discard it WITHOUT reset/reuse so those late writes land on an object
    // that is never bound to another request, then get GC'd once the orphan
    // finishes. Reusing it would let request A's late writes corrupt request B.
    if (ctx._timedOut) return
    try {
      // Checked before `reset()`, which would call into the replacement.
      if (ctx.body !== ctx._ownBody) {
        // Code that outlives its request (ingenium-compat) detects the end of
        // it by this number, so it moves on discard as well.
        ctx._epoch++
        return
      }
      ctx.reset()
    } catch {
      // Frozen instance, or a declared field redefined as an accessor. The
      // response is already decided, so throwing here could only hurt.
      return
    }
    // Counted AFTER reset, which re-creates any declared field a handler
    // deleted; counting first would let one deletion hide one addition.
    if (ownKeyCount(ctx) !== PRISTINE_COUNT && !hasOnlyRestoredWriters(ctx)) return
    // The body accessor is pooled along with the context. A validation
    // middleware that does `ctx.body.json = async () => parsed` would hand its
    // caller's payload to the next request.
    if (ownKeyCount(ctx.body) !== PRISTINE_BODY_COUNT) return
    if (this.pool.length < this.max) {
      ctx._pooled = true
      this.pool.push(ctx)
    }
  }

  /** Current free-list size. Useful for tests and metrics. */
  get size(): number {
    return this.pool.length
  }
}

/**
 * `Reflect.ownKeys(o).length`, but about 15x faster because these two can use
 * the enum cache. A plain `Object.keys` would be faster still and miss
 * non-enumerable and symbol-keyed properties.
 */
function ownKeyCount(o: object): number {
  return Object.getOwnPropertyNames(o).length + Object.getOwnPropertySymbols(o).length
}

/** Slow path of the release check: runs only when the key count is off. */
function hasOnlyRestoredWriters(ctx: IngeniumContext): boolean {
  const own = ctx as unknown as Record<PropertyKey, unknown>
  const proto = IngeniumContext.prototype as unknown as Record<PropertyKey, unknown>
  if (Object.getOwnPropertySymbols(ctx).length > 0) return false
  for (const key of Object.getOwnPropertyNames(ctx)) {
    if (PRISTINE_KEYS.has(key)) continue
    // Names outside the writer list are rejected WITHOUT being read: reading
    // one could run a lazy decorator's factory after the request is over.
    if (!RESTORED_WRITERS.has(key) || own[key] !== proto[key]) return false
  }
  return true
}
