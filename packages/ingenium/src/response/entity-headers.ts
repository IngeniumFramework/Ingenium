import type { IngeniumContext } from '../context/context.ts'
import { cachePolicyForError } from '../util/response-headers.ts'

/**
 * Headers that describe the representation a handler was ABOUT to send. Once
 * that representation is abandoned for an error body they are lies: a stale
 * `content-length` truncates or hangs the client, a stale `content-encoding`
 * makes the body undecodable, a stale validator lets a cache pair the error
 * with the real resource.
 */
const ENTITY_HEADERS: ReadonlySet<string> = new Set([
  'accept-ranges',
  'content-digest',
  'content-disposition',
  'content-encoding',
  'content-language',
  'content-length',
  'content-location',
  'content-md5',
  'content-range',
  'content-type',
  'digest',
  'etag',
  'expires',
  'last-modified',
  'location',
  'repr-digest',
  'trailer',
  'transfer-encoding',
])

/**
 * Cache policy headers: the failed handler's permission to store and reuse
 * must not pass to the error. See `cachePolicyForError` for what is kept.
 */
const CACHE_POLICY_HEADERS: ReadonlySet<string> = new Set([
  'cache-control',
  'cdn-cache-control',
  'surrogate-control',
])

const noop = (): void => {}

/**
 * Discard whatever response a failed handler had started, so the error body
 * that replaces it goes out with headers that describe the error body.
 *
 * Everything that is NOT about the abandoned representation survives on
 * purpose: `set-cookie`, `vary`, `www-authenticate`, `retry-after`, CORS and
 * security headers set by middleware must reach the client on errors too
 * (dropping CORS headers here would make every error opaque to browsers).
 *
 * A replaced stream body is destroyed: nobody will ever read it, so leaving it
 * open leaks its file descriptor or upstream socket.
 */
export function resetResponseForError(ctx: IngeniumContext): void {
  const body = ctx._body
  if (body.kind === 'stream') {
    // Destroying can surface a late 'error' (e.g. an fs open still in flight);
    // with no listener that would crash the process.
    body.data.on('error', noop)
    body.data.destroy()
  }
  ctx._body = { kind: 'none' }
  ctx._statusCode = 200
  ctx._written = false

  const previous = ctx._headers
  const kept = Object.create(null) as Record<string, string | string[]>
  for (const name of Object.keys(previous)) {
    // Direct `_headers` writers may not have lowercased the name.
    const key = name.toLowerCase()
    if (ENTITY_HEADERS.has(key)) continue
    const value = previous[name]!
    if (CACHE_POLICY_HEADERS.has(key)) {
      const policy = cachePolicyForError(value)
      if (policy !== undefined) kept[name] = policy
      continue
    }
    kept[name] = value
  }
  // Reassign rather than delete: `delete` would push the bag into dictionary
  // mode, and an orphaned handler may still hold the old reference.
  ctx._headers = kept
}
