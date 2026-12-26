import { randomUUID } from 'node:crypto'
import type { IngeniumContext } from '../context/context.ts'
import type { IngeniumMiddleware } from '../middleware/types.ts'
import { compileTrustProxy } from '../proxy/trust.ts'
import { warnSafely } from '../util/warn.ts'

/** Options for {@link requestId}. */
export interface RequestIdOptions {
  /**
   * Header that carries the ID: read from the request when
   * {@link RequestIdOptions.acceptInbound} allows it, and set on the response.
   * Default `x-request-id`.
   */
  header?: string
  /**
   * Response header that echoes the ID, or `false` to send none. Defaults to
   * {@link RequestIdOptions.header}.
   */
  responseHeader?: string | false
  /**
   * Whether to keep the ID the request arrived with.
   *
   * - `false` (default): never. Every request gets a fresh ID.
   * - `'trusted-proxy'`: only when the peer that connected to us is one of the
   *   proxies named by the app's `trustProxy` option. This is the setting for
   *   an app behind a load balancer that assigns the ID.
   * - `true`: from anyone. Only for services that are not reachable by
   *   untrusted clients.
   *
   * An ID ends up in every log line and in a response header, so a client that
   * chooses it can make its requests look like someone else's, or try to forge
   * log lines with it. That is why the default ignores it and why, in every
   * mode, an inbound ID that is too long or contains anything but
   * `A-Z a-z 0-9 _ . : = + / -` is replaced, not repaired.
   */
  acceptInbound?: boolean | 'trusted-proxy'
  /** Longest inbound ID that is kept. Default 128, at most 1024. */
  maxLength?: number
  /**
   * Make the ID for a request that did not bring an acceptable one. Default
   * `crypto.randomUUID()`. The result must be 1 to 255 printable ASCII
   * characters without spaces; anything else is replaced by a UUID, because it
   * could not be sent as a header.
   */
  generate?: (ctx: IngeniumContext) => string
}

/** Starts with a letter or digit, so that it never reads as an option or a formula. */
const ACCEPTABLE_ID = /^[A-Za-z0-9][A-Za-z0-9_.:=+/-]*$/

/** What a generator may return: one header-safe token. */
const GENERATED_ID = /^[\x21-\x7e]{1,255}$/

/** RFC 9110 `token`: the characters a header name may consist of. */
const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/

function headerName(option: string, value: unknown): string {
  if (typeof value !== 'string' || !HEADER_NAME.test(value)) {
    throw new TypeError(`ingenium: requestId({ ${option} }) must be a valid header name, got ${JSON.stringify(value)}`)
  }
  return value.toLowerCase()
}

/** Whether the socket peer is a proxy the app trusts to speak for the client. */
function peerIsTrustedProxy(ctx: IngeniumContext): boolean {
  const policy = ctx._trustProxy
  // Also the value on the fast path, where the app has no `trustProxy` at all.
  if (policy === false) return false
  // Hop 0 is the peer itself: the same question `ctx.ip` asks before it
  // believes `X-Forwarded-For`.
  return compileTrustProxy(policy)(ctx.remoteAddress, 0)
}

/**
 * Give every request an ID: `ctx.state.requestId` for handlers and log lines,
 * and a response header so that a client can quote it in a bug report.
 *
 * Plain middleware, so it does not take an app off the dispatch fast path. Add
 * it before anything that may answer the request itself. The header survives
 * the error boundary and the request timeout, so 4xx, 5xx and 503 responses
 * carry it too.
 *
 * @example
 *   app.use(requestId())                                    // always a fresh UUID
 *   app.use(requestId({ acceptInbound: 'trusted-proxy' }))  // keep the load balancer's
 */
export function requestId(options: RequestIdOptions = {}): IngeniumMiddleware {
  const header = headerName('header', options.header ?? 'x-request-id')
  const responseHeader =
    options.responseHeader === false
      ? false
      : headerName('responseHeader', options.responseHeader ?? header)
  const accept = options.acceptInbound ?? false
  if (accept !== true && accept !== false && accept !== 'trusted-proxy') {
    throw new TypeError(
      `ingenium: requestId({ acceptInbound }) must be true, false or 'trusted-proxy', got ${JSON.stringify(accept)}`,
    )
  }
  const maxLength = options.maxLength ?? 128
  if (!Number.isInteger(maxLength) || maxLength < 1 || maxLength > 1024) {
    throw new RangeError(`ingenium: requestId({ maxLength }) must be an integer from 1 to 1024, got ${String(maxLength)}`)
  }
  const generate = options.generate
  if (generate !== undefined && typeof generate !== 'function') {
    throw new TypeError('ingenium: requestId({ generate }) must be a function')
  }

  let warned = false
  const fresh = (ctx: IngeniumContext): string => {
    if (generate === undefined) return randomUUID()
    const id = generate(ctx)
    if (typeof id === 'string' && GENERATED_ID.test(id)) return id
    if (!warned) {
      warned = true
      warnSafely(
        'ingenium: requestId({ generate }) returned a value that cannot be sent as a header; using a UUID instead',
        'IngeniumRequestIdWarning',
      )
    }
    return randomUUID()
  }

  return function requestIdMiddleware(ctx, next) {
    let id: string | undefined
    if (accept !== false) {
      // A repeated header arrives joined by ", " and fails the pattern.
      const inbound = ctx.headers[header]
      if (
        typeof inbound === 'string' &&
        inbound.length <= maxLength &&
        ACCEPTABLE_ID.test(inbound) &&
        (accept === true || peerIsTrustedProxy(ctx))
      ) {
        id = inbound
      }
    }
    if (id === undefined) id = fresh(ctx)
    ctx.state.requestId = id
    // Before `next()`: a header set here outlives an error response.
    if (responseHeader !== false) ctx.set(responseHeader, id)
    return next()
  }
}
