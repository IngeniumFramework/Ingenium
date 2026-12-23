import { AsyncLocalStorage } from 'node:async_hooks'
import type { IngeniumContext } from 'ingenium'

/**
 * Handling for downstream work that outlives the middleware in front of it.
 *
 * Express lets a middleware answer after it called `next()`: `connect-timeout`
 * calls `next(err)` from a timer, and an aborted upload fails a middleware that
 * reads the body. The request then ends at once, but a promise cannot be
 * cancelled, so the native handler runs on with a context that is about to be
 * pooled. Its `Set-Cookie` and body would go to whoever gets that context next.
 */
export interface Downstream {
  /** The enclosing wrapper's downstream, when compat middleware is stacked. */
  readonly parent: Downstream | undefined
  orphaned: boolean
}

/**
 * Tells an orphan's writes from those of the error boundary and of outer
 * middleware, which use the same context object at the same time. Nothing on
 * the context can do that. The cost is one `run()` per `next()`.
 */
const running = new AsyncLocalStorage<Downstream>()

/** The downstream the calling code belongs to, if any. */
export function currentDownstream(): Downstream | undefined {
  return running.getStore()
}

/** Has a wrapper around this code already ended the request? */
export function isOrphaned(downstream: Downstream | undefined): boolean {
  for (let d = downstream; d !== undefined; d = d.parent) if (d.orphaned) return true
  return false
}

/** Run the rest of the chain. A synchronous throw becomes a rejection. */
export function runDownstream(downstream: Downstream, next: () => Promise<void>): Promise<void> {
  return running.run(downstream, async () => next())
}

/** The part of the context a response lives in. */
type Response = Pick<IngeniumContext, '_statusCode' | '_headers' | '_body' | '_written'>

/** `live` is what gets sent; `late` collects what orphans write. */
const responses = new WeakMap<object, { live: Response; late: Response }>()

function responseFor(ctx: object): Response {
  const both = responses.get(ctx)!
  return isOrphaned(running.getStore()) ? both.late : both.live
}

function split<K extends keyof Response>(key: K): PropertyDescriptor {
  return {
    configurable: true,
    enumerable: true,
    get(this: object) {
      return responseFor(this)[key]
    },
    set(this: object, value: Response[K]) {
      const target = responseFor(this)
      target[key] = value
      if (target === responses.get(this)!.late) discardStream(target)
    },
  }
}

/** Nobody will read a late stream body, so its file or socket would stay open. */
function discardStream(late: Response): void {
  if (late._body.kind !== 'stream') return
  late._body.data.on('error', () => {})
  late._body.data.destroy()
  late._body = { kind: 'none' }
}

/**
 * Shared by all contexts, so that each one gets the same hidden class. With
 * per-context closures, every aborted upload would add a new shape to the
 * property caches in the dispatch path.
 */
const SPLIT_RESPONSE: PropertyDescriptorMap = {
  _statusCode: split('_statusCode'),
  _headers: split('_headers'),
  _body: split('_body'),
  _written: split('_written'),
}

/**
 * End the request while `downstream` is still running.
 *
 * `_timedOut` makes the pool drop the context instead of reusing it, exactly as
 * after a request timeout. That protects the next request, not this one: the
 * response may still be in the making (an async `onError`, outer middleware, a
 * stream whose headers are not out yet), so late writes are diverted as well.
 */
export function abandon(ctx: IngeniumContext, downstream: Downstream): void {
  downstream.orphaned = true
  ctx._timedOut = true
  if (responses.has(ctx)) return
  const { _statusCode, _headers, _body, _written } = ctx
  responses.set(ctx, {
    live: { _statusCode, _headers, _body, _written },
    late: { _statusCode, _headers: { ..._headers }, _body: { kind: 'none' }, _written },
  })
  Object.defineProperties(ctx, SPLIT_RESPONSE)
}
