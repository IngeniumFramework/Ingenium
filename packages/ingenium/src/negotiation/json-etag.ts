/**
 * `respondJsonWithEtag(ctx, body, opts)` — JSON response with auto ETag and
 * 304 short-circuit when `If-None-Match` matches.
 *
 * Behavior:
 *   1. Stringify `body` to JSON exactly once.
 *   2. Compute weak ETag (default) over the stringified bytes.
 *   3. If `If-None-Match` (after weak normalization) matches → set 304,
 *      clear body, mark written. Skip writing the JSON. Only for a successful
 *      GET or HEAD: answering 304 to a POST, or in place of a 404, tells the
 *      client nothing changed when something did.
 *   4. Otherwise: set `ETag` + `Content-Type` headers, write the body via
 *      the same internal shape `ctx.json` uses, and mark written.
 *
 * Uses the lower-level shape from `IngeniumContext` directly (rather than
 * calling `ctx.json`) so the JSON.stringify result can be reused without
 * a second pass.
 */

import type { IncomingHttpHeaders } from 'node:http'
import { computeEtag } from './etag.ts'
import { etagMatches } from './fresh.ts'
import type { ResponseBody } from '../context/context.ts'
import { IngeniumUnserializableError } from '../errors.ts'

/**
 * Strict `JSON.stringify` wrapper mirroring the one in `context.ts`. Kept
 * inline rather than shared to avoid a circular import between
 * `negotiation/` and `context/` (and so this helper stays consumable as a
 * standalone with the lightweight `JsonEtagCtx` shape).
 */
function strictStringifyForEtag(body: unknown): string {
  try {
    // `undefined` has no JSON form; send `null`, as `ctx.json()` does.
    return (JSON.stringify(body) as string | undefined) ?? 'null'
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    let reason: string
    if (/circular/i.test(msg)) reason = `circular structure (${msg})`
    else if (/BigInt/i.test(msg)) reason = `BigInt value (${msg})`
    else reason = msg
    try {
      process.emitWarning(
        `IngeniumUnserializableError: ${reason}`,
        { type: 'IngeniumUnserializableError' },
      )
    } catch {
      // emitWarning unavailable — swallow.
    }
    // Fixed text: `err` can come from a getter or toJSON() in application code
    // (a failed lazy DB load, say), and this message is sent to the client.
    throw new IngeniumUnserializableError('Response body could not be serialized', err)
  }
}

/** Options for `respondJsonWithEtag`. */
export interface JsonEtagOptions {
  /** Prefix the ETag with `W/`. Defaults to `true`. */
  weak?: boolean
  /** HTTP status to use for the success path. Defaults to `200`. */
  status?: number
}

/**
 * Minimal context shape required by `respondJsonWithEtag` — keeps the
 * helper testable with a plain stub and avoids a hard import cycle on
 * the full `IngeniumContext` class.
 */
export interface JsonEtagCtx {
  /** Request method. Stubs may omit it, which is treated as GET. */
  method?: string
  headers: IncomingHttpHeaders
  _statusCode: number
  _headers: Record<string, string | string[]>
  _body: ResponseBody
  _written: boolean
  /** The route's response filter, when the context is a real one. Stubs leave it out. */
  _responseFilter?: ((ctx: never, status: number, body: unknown) => unknown) | null
}

export function respondJsonWithEtag(
  ctx: JsonEtagCtx,
  body: unknown,
  opts: JsonEtagOptions = {},
): void {
  const weak = opts.weak ?? true
  const status = opts.status ?? 200
  // Here and not in `ctx.jsonWithEtag()`: this function is exported, and
  // called directly it wrote a body that the route's response schema never saw.
  if (ctx._responseFilter) body = ctx._responseFilter(ctx as never, status, body)
  const serialized = strictStringifyForEtag(body)
  const etag = computeEtag(serialized, weak)

  const inm = ctx.headers['if-none-match']
  const inmStr = Array.isArray(inm) ? inm.join(',') : inm
  const cacheable =
    (ctx.method === undefined || ctx.method === 'GET' || ctx.method === 'HEAD') &&
    status >= 200 &&
    status < 300
  if (cacheable && inmStr && etagMatches(inmStr, etag)) {
    // Short-circuit: cache hit.
    ctx._statusCode = 304
    ctx._headers['etag'] = etag
    // 304 must not carry a body.
    ctx._body = { kind: 'none' }
    ctx._written = true
    return
  }

  ctx._statusCode = status
  ctx._headers['etag'] = etag
  if (!ctx._headers['content-type']) {
    ctx._headers['content-type'] = 'application/json; charset=utf-8'
  }
  ctx._body = { kind: 'string', data: serialized }
  ctx._written = true
}
