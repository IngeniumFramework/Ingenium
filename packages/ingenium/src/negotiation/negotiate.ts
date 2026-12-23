/**
 * Higher-level `accepts*` helpers, parameterized over a context-like object
 * with a `headers` map. Kept context-agnostic so they're trivially testable
 * with a plain `{ headers: {...} }` stub.
 */

import type { IncomingHttpHeaders } from 'node:http'
import { parseAcceptHeader, selectBest, sortByPreference } from './accept.ts'

/** Minimal shape we depend on — `IngeniumContext` satisfies it. */
export interface NegotiableCtx {
  headers: IncomingHttpHeaders
}

function readHeader(ctx: NegotiableCtx, name: string): string | undefined {
  const v = ctx.headers[name]
  if (Array.isArray(v)) return v.join(',')
  return v
}

/** Everything the client accepts, best first, without what it refuses (`q=0`). */
function acceptedTypes(header: string | undefined): string[] {
  return sortByPreference(parseAcceptHeader(header).filter((e) => e.quality > 0)).map((e) => e.type)
}

/**
 * `accepts(ctx)` → list of accepted media types in preference order
 * (after expanding shorthand inputs is a no-op here — it returns the raw
 * mime strings the client sent).
 *
 * `accepts(ctx, ...types)` → best matching offered type, or `false`.
 * Each `type` may be a shorthand (`'json'`, `'html'`) or full mime
 * (`'application/json'`).
 */
export function accepts(ctx: NegotiableCtx): string[]
export function accepts(ctx: NegotiableCtx, ...types: string[]): string | false
export function accepts(ctx: NegotiableCtx, ...types: string[]): string | false | string[] {
  const header = readHeader(ctx, 'accept')
  if (types.length === 0) return acceptedTypes(header)
  // Returns the caller's own token, so shorthand in means shorthand out.
  return selectBest(header, types)
}

/**
 * `acceptsCharsets(ctx)` → all charsets in preference order.
 * `acceptsCharsets(ctx, ...charsets)` → best match or `false`.
 */
export function acceptsCharsets(ctx: NegotiableCtx): string[]
export function acceptsCharsets(ctx: NegotiableCtx, ...charsets: string[]): string | false
export function acceptsCharsets(
  ctx: NegotiableCtx,
  ...charsets: string[]
): string | false | string[] {
  const header = readHeader(ctx, 'accept-charset')
  if (charsets.length === 0) return acceptedTypes(header)
  return selectBest(header, charsets)
}

/**
 * `acceptsLanguages(ctx)` → all languages in preference order.
 * `acceptsLanguages(ctx, ...langs)` → best match or `false`.
 *
 * Language matching is treated like opaque tokens with `*` as wildcard;
 * partial-tag matching (e.g. `en` matching `en-US`) is **not** performed —
 * use exact tags for predictable behavior, mirroring Express's default.
 */
export function acceptsLanguages(ctx: NegotiableCtx): string[]
export function acceptsLanguages(ctx: NegotiableCtx, ...langs: string[]): string | false
export function acceptsLanguages(
  ctx: NegotiableCtx,
  ...langs: string[]
): string | false | string[] {
  const header = readHeader(ctx, 'accept-language')
  if (langs.length === 0) return acceptedTypes(header)
  return selectBest(header, langs)
}

/**
 * `acceptsEncodings(ctx)` → all encodings in preference order.
 * `acceptsEncodings(ctx, ...encodings)` → best match or `false`.
 *
 * Per RFC 9110 §12.5.4, when `Accept-Encoding` is absent, the server
 * MAY assume the client accepts any encoding — we follow Express and
 * return the first offered. `identity` stays acceptable unless the client
 * rules it out with `identity;q=0` or `*;q=0`, so offering it is a safe way to
 * ask "may I send this uncompressed?".
 */
export function acceptsEncodings(ctx: NegotiableCtx): string[]
export function acceptsEncodings(ctx: NegotiableCtx, ...encodings: string[]): string | false
export function acceptsEncodings(
  ctx: NegotiableCtx,
  ...encodings: string[]
): string | false | string[] {
  const header = readHeader(ctx, 'accept-encoding')
  if (encodings.length === 0) return acceptedTypes(header)
  const best = selectBest(header, encodings)
  if (best !== false) return best
  const identity = encodings.find((e) => e.toLowerCase() === 'identity')
  const ruledOut = parseAcceptHeader(header).some((e) => e.type === 'identity' || e.type === '*')
  return identity !== undefined && !ruledOut ? identity : false
}
