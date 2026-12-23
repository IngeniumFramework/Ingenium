import { IngeniumError, IngeniumHeaderInjectionError } from '../errors.ts'

/**
 * Printable ASCII minus space, `;` and `=`. Wider than the RFC 6265 token
 * grammar because names such as `user[id]` are in real use and browsers accept
 * them; the excluded characters are the ones that change how the header parses.
 */
const NAME_RE = /^[\x21-\x3A\x3C\x3E-\x7E]+$/
/** Printable ASCII (space included) minus `;`. */
const PATH_RE = /^[\x20-\x3A\x3C-\x7E]*$/
const DOMAIN_RE = /^\.?[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*$/
const CRLF_RE = /[\r\n]/

function reject(what: string, value: unknown): never {
  const shown = JSON.stringify(value) ?? String(value)
  // CR/LF keeps its dedicated error: it is response splitting, not just a
  // malformed cookie, and callers already match on that class.
  if (typeof value === 'string' && CRLF_RE.test(value)) {
    throw new IngeniumHeaderInjectionError(
      `Cookie ${what} contains CR/LF (possible header injection): ${shown}`,
    )
  }
  throw new IngeniumError(500, 'INVALID_COOKIE', `Invalid cookie ${what}: ${shown}`)
}

/**
 * Validate the parts of a `Set-Cookie` that are written verbatim.
 *
 * Only the VALUE is percent-encoded on the wire. Name, `Path` and `Domain` are
 * interpolated as they are, so one `;` in any of them appends attributes of the
 * attacker's choosing (`Path=/x; Domain=evil`). The generic CR/LF header guard
 * does not see that.
 */
export function assertCookieParts(
  name: string,
  path: string | undefined,
  domain: string | undefined,
): void {
  if (typeof name !== 'string' || !NAME_RE.test(name)) reject('name', name)
  if (path !== undefined && (typeof path !== 'string' || !PATH_RE.test(path))) reject('path', path)
  // Empty means "no Domain attribute" for every serializer in the framework.
  if (domain !== undefined && domain !== '' && (typeof domain !== 'string' || !DOMAIN_RE.test(domain))) {
    reject('domain', domain)
  }
}

/**
 * Floor `maxAge` to whole seconds, rejecting anything that is not a usable
 * number. A NaN would go out as `Max-Age=NaN`, which browsers ignore, quietly
 * turning a short-lived cookie into one that lasts the whole browser session.
 */
export function cookieMaxAge(maxAge: number): number {
  const seconds = Math.floor(maxAge)
  if (typeof maxAge !== 'number' || !Number.isSafeInteger(seconds)) reject('maxAge', maxAge)
  return seconds
}

/** Normalize an enumerated attribute, rejecting values outside `allowed`. */
export function cookieEnum(what: string, value: string, allowed: readonly string[]): string {
  const lower = String(value).toLowerCase()
  if (!allowed.includes(lower)) reject(what, value)
  return lower[0]!.toUpperCase() + lower.slice(1)
}
