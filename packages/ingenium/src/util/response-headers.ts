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
 * directives stay, so the visitor's own browser can still cache.
 */
export function preventSharedCaching(ctx: HeaderTarget): void {
  const directives = tokens(ctx.getHeader('cache-control'))
  if (directives.some((d) => /^(?:private|no-store)$/i.test(d))) return
  const kept = directives.filter((d) => !/^(?:public|s-maxage|proxy-revalidate)\b/i.test(d))
  ctx.set('cache-control', ['private', ...kept].join(', '))
}
