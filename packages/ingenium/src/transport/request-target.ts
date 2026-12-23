import type { IngeniumContext } from '../context/context.ts'

/** `scheme://authority` prefix of an absolute-form request target. */
const ABSOLUTE_FORM_RE = /^[a-z][a-z0-9+.-]*:\/\/([^/?#]*)/i

/**
 * Peer address reported when the runtime can no longer tell us who connected
 * (the client reset the connection right after sending its request).
 *
 * This must never be a loopback address. `127.0.0.1` used to be the fallback,
 * which let a remote client that resets quickly enough be treated as localhost
 * by IP allowlists, and as a trusted proxy by `trustProxy: 'loopback'`.
 * `0.0.0.0` parses as an address, so consumers do not choke on it, but it is
 * never a real peer.
 */
export const UNKNOWN_PEER = '0.0.0.0'

/**
 * Write `url`, `path` and `rawQuery` onto the context without allocating a
 * `URL`.
 *
 * Clients talking to a proxy send the absolute form (`GET http://host/path`),
 * and RFC 9112 section 3.2.2 requires every server to accept it. Left alone, the
 * whole URL ended up in `ctx.path`: no route matched, and prefix-scoped
 * middleware compared against a string that starts with `http://`.
 *
 * @returns the authority of an absolute-form target, which per the RFC replaces
 * the `Host` header, or `undefined` for the ordinary origin form.
 */
export function applyRequestTarget(ctx: IngeniumContext, target: string): string | undefined {
  let url = target
  let authority: string | undefined
  // 0x2f is '/': the origin form is nearly every request, so test one char code.
  if (url.charCodeAt(0) !== 0x2f) {
    const match = ABSOLUTE_FORM_RE.exec(url)
    if (match) {
      const rest = url.slice(match[0].length)
      url = rest.startsWith('/') ? rest : `/${rest}`
      const authorityPart = match[1] as string
      // Userinfo is not part of a host and must not reach `ctx.hostname`.
      authority = authorityPart.slice(authorityPart.lastIndexOf('@') + 1)
    } else if (url !== '*') {
      // Neither origin form nor absolute form. HTTP/1 parsers refuse it, but
      // node:http2 lets `:path: admin/report` through when `:scheme` is not
      // http(s). The router ignores a missing first slash, so the request was
      // routed as `/admin/report` while prefix middleware saw a path that does
      // not start with `/admin`: an auth bypass. One reading for everyone.
      url = `/${url}`
    }
  }
  ctx.url = url
  const qIdx = url.indexOf('?')
  if (qIdx >= 0) {
    ctx.path = url.slice(0, qIdx)
    ctx.rawQuery = url.slice(qIdx + 1)
  } else {
    ctx.path = url
    ctx.rawQuery = ''
  }
  return authority
}
