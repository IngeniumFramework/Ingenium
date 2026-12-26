import { Buffer } from 'node:buffer'
import { Readable } from 'node:stream'
import type { IngeniumContext } from '../context/context.ts'

/**
 * Dev-mode gate. Captured ONCE at module load; in production V8 dead-code-
 * eliminates the branch bodies behind `if (IS_DEV)`. Every dev diagnostic
 * MUST check this first so it pays nothing on the hot path.
 */
const IS_DEV = process.env.NODE_ENV !== 'production'

/**
 * @internal Once-per-process flag for the fetch-style `Response` warning.
 * Exposed via `_resetReflectFootgunWarnings()` for tests.
 */
let _responseObjectWarned = false

/** @internal Test-only — clear the once-flag for the fetch-Response warning. */
export function _resetReflectFootgunWarnings(): void {
  _responseObjectWarned = false
}

/**
 * Whether {@link reflectReturn} would send `value` as JSON. Route response
 * schemas use it to validate a returned value before it is serialized, and
 * must agree with the branches below: a value this accepts and reflection
 * sends as text would be validated as one thing and sent as another.
 */
export function reflectsAsJson(ctx: IngeniumContext, value: unknown): boolean {
  if (value === undefined || value === null || value === ctx) return false
  if (typeof value === 'string') return false
  if (typeof value === 'object') {
    if ((value as { [Symbol.toStringTag]?: unknown })[Symbol.toStringTag] === 'Response') return false
    if (value instanceof Uint8Array || value instanceof Readable) return false
  }
  return true
}

/**
 * Reflect a handler's return value to the response per the contract:
 *
 * | return type            | wire output                       |
 * |------------------------|-----------------------------------|
 * | `undefined` / `null`   | 204 (unless ctx wrote)            |
 * | string starting w/ `<` | 200 text/html                     |
 * | other string           | 200 text/plain                    |
 * | `Buffer` / `Uint8Array`| 200 application/octet-stream      |
 * | `Readable`             | 200 streamed                      |
 * | any object/array       | 200 application/json              |
 *
 * If a `ctx.json/text/html/stream/redirect/send` helper has already been
 * called, the return value is ignored. Returning `ctx` itself counts as
 * returning nothing, except that a status set through it is kept.
 */
export function reflectReturn(ctx: IngeniumContext, value: unknown): void {
  if (ctx._written) return

  if (value === undefined || value === null) {
    // A status the handler chose stands: `ctx.status(403)` without a return used
    // to answer 204, which reads as success to a client.
    if (ctx._statusCode === 200) ctx.status(204)
    return
  }

  // `(ctx) => ctx.status(201)` returns the context itself, because `status()`
  // and `set()` chain. That is "I set a status, there is no body", never a
  // request to serialize the context: doing so would send the request headers,
  // the app object and the cookie signing secrets to the client.
  if (value === ctx) {
    if (ctx._statusCode === 200) ctx.status(204)
    return
  }

  // Catch the common mistake of returning a fetch-style `Response` object (e.g.
  // `return new Response('hi')`). Ingenium handlers return plain values; interop
  // with the Fetch Response shape is intentionally not supported. The answer is
  // 204 in every mode: gating it on `IS_DEV` made production send the object's
  // enumerable bag as JSON. Only the warning is for development.
  //
  // The tag, not `instanceof`: touching the global makes Node load all of fetch.
  if (typeof value === 'object' && (value as { [Symbol.toStringTag]?: unknown })[Symbol.toStringTag] === 'Response') {
    if (IS_DEV && !_responseObjectWarned) {
      _responseObjectWarned = true
      try {
        process.emitWarning(
          'Handler returned a fetch-style Response object. Ingenium handlers return plain values or call ctx.json/text/etc. The Response was ignored.',
          { type: 'IngeniumResponseObjectWarning' },
        )
      } catch {
        // process.emitWarning can throw in unusual runtimes (workers); swallow.
      }
    }
    ctx.status(204)
    return
  }

  if (typeof value === 'string') {
    if (value.length > 0 && value.charCodeAt(0) === 60 /* '<' */) {
      ctx.html(value)
    } else {
      ctx.text(value)
    }
    return
  }

  if (Buffer.isBuffer(value)) {
    ctx.send(value)
    return
  }

  if (value instanceof Uint8Array) {
    ctx.send(Buffer.from(value))
    return
  }

  if (value instanceof Readable) {
    ctx.stream(value)
    return
  }

  // Default: JSON-serialize anything else (objects, arrays, numbers, booleans).
  ctx.json(value)
}
