/** The slice of the context these helpers need; keeps them usable with stubs. */
export interface HeaderTarget {
  getHeader(name: string): string | string[] | undefined
  set(name: string, value: string | string[]): unknown
}

function tokens(value: string | string[] | undefined): string[] {
  if (value === undefined) return []
  return (Array.isArray(value) ? value.join(',') : value)
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0)
}

/** Add `field` to `Vary` unless it (or `*`) is already listed. */
export function appendVary(ctx: HeaderTarget, field: string): void {
  const current = tokens(ctx.getHeader('vary'))
  const lower = field.toLowerCase()
  if (current.some((t) => t === '*' || t.toLowerCase() === lower)) return
  ctx.set('vary', [...current, field].join(', '))
}

/**
 * Keep a response that carries a per-user `Set-Cookie` out of shared caches.
 *
 * RFC 9111 does not treat `Set-Cookie` as a reason not to store a response. A
 * handler (or `ingenium.static`) that marks its output `public` would let a CDN
 * hand one visitor's session cookie to everyone who asks for that URL. Lifetime
 * directives stay, so the visitor's own browser can still cache. If the
 * response then turns into an error, `cachePolicyForError` takes them out.
 */
export function preventSharedCaching(ctx: HeaderTarget): void {
  const directives = tokens(ctx.getHeader('cache-control'))
  if (directives.some((d) => /^(?:private|no-store)$/i.test(d))) return
  const kept = directives.filter((d) => !/^(?:public|s-maxage|proxy-revalidate)\b/i.test(d))
  ctx.set('cache-control', ['private', ...kept].join(', '))
}

/** A directive that forbids reuse outright. `no-cache="field"` only withholds a field. */
const NO_REUSE_RE = /^(?:no-store|no-cache)$/i
const PRIVATE_RE = /^private(?:$|=)/i

/**
 * What is left of a cache policy when the response it was set for is replaced
 * by an error; `undefined` to drop the header.
 *
 * The lifetime belonged to the page the handler meant to send. Kept on the
 * error, `max-age=3600` makes a browser show the 500 for an hour after the
 * outage is over. Looking only for `public` is not enough: a session or CSRF
 * cookie refreshed on the way out has turned `public, max-age=3600` into
 * `private, max-age=3600` by then (see `preventSharedCaching`).
 *
 * So a policy survives whole only if it already forbids reuse (`no-store`,
 * `no-cache`). Of any other, `private` alone is kept, without a lifetime: the
 * error may carry that cookie, and a 404 with no policy at all may be stored
 * by a shared cache.
 */
export function cachePolicyForError(value: string | string[]): string | string[] | undefined {
  const directives = tokens(value)
  if (directives.some((d) => NO_REUSE_RE.test(d))) return value
  return directives.some((d) => PRIVATE_RE.test(d)) ? 'private' : undefined
}
