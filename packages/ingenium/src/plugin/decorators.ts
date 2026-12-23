import type { IngeniumContext } from '../context/context.ts'
import type { Decorator, EagerDecorator, LazyDecorator } from './types.ts'

interface LazyEntry {
  name: string
  /** Accessor descriptor shared by every context; see {@link lazyDescriptor}. */
  descriptor: PropertyDescriptor
}

interface EagerEntry {
  name: string
  factory: EagerDecorator
}

/**
 * Per-app registry of decorators. Decorators are NOT installed onto
 * `IngeniumContext.prototype` — that would mutate a shared class and leak across
 * apps in the same process. Instead, `applyTo(ctx)` writes them onto each
 * pooled context instance at request start.
 *
 * # Lazy vs eager — perf trade-off
 *
 * - **Lazy** (`decorate`): installed via `Object.defineProperty` with a
 *   getter that computes on first access and caches the value for the rest
 *   of the request. Use this for values that may not be needed (e.g. `ctx.user` on public
 *   routes), and for values whose computation is non-trivial (DB lookups,
 *   token decoding).
 *
 * - **Eager** (`decorateRequest`): factory is invoked at request start,
 *   value assigned directly. Use this for cheap values that virtually every
 *   handler will read (e.g. `ctx.startedAt = Date.now()`). Avoids the
 *   accessor and its cache lookup.
 *
 * # Pool reuse
 *
 * `IngeniumContext.reset()` does not know about decorator names, so the pool
 * discards any context that carries one (see `IngeniumContextPool.release`).
 * Relying on the next `applyTo(ctx)` to overwrite old values is not enough:
 * `onRequest` hooks run before it and would read the previous request's value.
 */
export class DecoratorRegistry {
  private readonly lazy: LazyEntry[] = []
  private readonly eager: EagerEntry[] = []

  /** Register a lazy decorator. Computed on first access; cached thereafter. */
  decorate<T>(name: string, factory: LazyDecorator<T>): void {
    this.lazy.push({ name, descriptor: lazyDescriptor(name, factory as Decorator) })
  }

  /** Register an eager decorator. Factory runs at the start of every request. */
  decorateRequest<T>(name: string, factory: EagerDecorator<T>): void {
    this.eager.push({ name, factory: factory as Decorator })
  }

  /** True when any decorator is registered (lets the hot path skip work). */
  hasAny(): boolean {
    return this.lazy.length > 0 || this.eager.length > 0
  }

  /**
   * Install all registered decorators onto a single context instance.
   * Called by `app.handle` after `onRequest` hooks and before dispatch.
   */
  applyTo(ctx: IngeniumContext): void {
    // Eager: simple assignment.
    for (let i = 0; i < this.eager.length; i++) {
      const entry = this.eager[i]!
      ;(ctx as unknown as Record<string, unknown>)[entry.name] = entry.factory(ctx)
    }
    // Lazy: caching accessor.
    for (let i = 0; i < this.lazy.length; i++) {
      const entry = this.lazy[i]!
      Object.defineProperty(ctx, entry.name, entry.descriptor)
    }
  }
}

/**
 * Build an accessor that computes on first read and keeps the value in
 * `ctx._lazy` for the rest of the request.
 *
 * One accessor per decorator, not one per context: V8 can only share a hidden
 * class between contexts that carry the same getter function. A closure per
 * context would give each of them a class of its own and make every property
 * access in the dispatch path megamorphic. Replacing the accessor with a data
 * property after the first read has the same effect, hence the side table.
 *
 * The setter lets a handler override a decorator (`ctx.user = other`) whether
 * or not it was read before.
 */
function lazyDescriptor(name: string, factory: LazyDecorator): PropertyDescriptor {
  return {
    configurable: true,
    enumerable: true,
    get(this: IngeniumContext) {
      const cache = lazyCache(this)
      if (name in cache) return cache[name]
      return (cache[name] = factory(this))
    },
    set(this: IngeniumContext, value: unknown) {
      lazyCache(this)[name] = value
    },
  }
}

function lazyCache(ctx: IngeniumContext): Record<string, unknown> {
  return (ctx._lazy ??= Object.create(null) as Record<string, unknown>)
}
