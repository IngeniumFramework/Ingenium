import { createHmac } from 'node:crypto'
import type { IngeniumContext } from './context.ts'
import { IngeniumError } from '../errors.ts'
import { assertCookieParts, cookieEnum, cookieMaxAge } from '../util/cookie-attrs.ts'
import { safeEqual } from '../util/safe-equal.ts'

/**
 * Options accepted by {@link IngeniumCookies.set}. Maps 1:1 to RFC 6265 cookie
 * attributes plus a few modern extensions (`Priority`, `Partitioned`).
 *
 * `sameSite: true` is normalized to `'strict'` (Express compatibility);
 * `sameSite: false` omits the attribute entirely so the browser falls back
 * to its default policy.
 */
export interface CookieSetOptions {
  /** `Domain=` attribute. Omitted when undefined. */
  domain?: string
  /** `Path=` attribute. Defaults to `'/'`. */
  path?: string
  /** `Expires=` attribute. Serialized via `Date.toUTCString()`. */
  expires?: Date
  /** `Max-Age=` (seconds). Floored to an integer. */
  maxAge?: number
  /** `HttpOnly` flag. */
  httpOnly?: boolean
  /** `Secure` flag. */
  secure?: boolean
  /** `SameSite=` attribute. `true` → `'strict'`; `false`/omitted → no attr. */
  sameSite?: 'strict' | 'lax' | 'none' | true | false
  /** `Priority=` attribute (CHIPS / RFC 9220). Capitalized on the wire. */
  priority?: 'low' | 'medium' | 'high'
  /** `Partitioned` flag (CHIPS). */
  partitioned?: boolean
  /**
   * When `true`, the cookie value is HMAC-SHA-256 signed with the app's
   * `cookieSecrets[0]`. On the wire: `name=value.signature`. Throws
   * `IngeniumError(500, 'COOKIE_SECRET_MISSING')` if no secrets are configured.
   *
   * The signature covers the cookie NAME as well as the value, so a value
   * signed for one cookie is rejected when presented under another name.
   */
  signed?: boolean
}

/** Options accepted by {@link IngeniumCookies.get}. */
export interface CookieGetOptions {
  /**
   * When `true`, the cookie value is treated as `value.signature` and the
   * HMAC is verified against every configured secret (rotation-safe).
   * Returns `null` on tamper, missing signature, or no configured secrets.
   */
  signed?: boolean
}

/**
 * First-class cookie API exposed via `ctx.cookies`. Pool-bound and lazy —
 * the holder is allocated on first access and dropped to `null` on context
 * reset, so routes that never touch cookies pay zero overhead.
 *
 * Read side parses `ctx.headers.cookie` once and caches the resulting record.
 * Write side appends to the response `set-cookie` header, preserving prior
 * values (a single response may carry multiple `Set-Cookie` headers).
 */
export interface IngeniumCookies {
  /**
   * Read a cookie by name. With `{ signed: true }`, verifies the HMAC
   * suffix and returns `null` on mismatch. Returns `null` when the cookie
   * is absent.
   */
  get(name: string, opts?: CookieGetOptions): string | null
  /**
   * Snapshot of all parsed cookies. Signed cookies appear with their raw
   * `value.signature` suffix — call `.get(name, { signed: true })` to verify.
   */
  all(): Record<string, string>
  /**
   * Write a `Set-Cookie` header. Multiple calls accumulate (the response
   * carries one `Set-Cookie` header per call). With `{ signed: true }`,
   * the value is HMAC-SHA-256 signed.
   */
  set(name: string, value: string, opts?: CookieSetOptions): void
  /**
   * Expire a cookie. Emits `Max-Age=0` plus an `Expires` in the past, and
   * mirrors `path` / `domain` so the browser actually removes the right
   * cookie (a `Set-Cookie` only matches the existing cookie on those attrs).
   *
   * Pass `partitioned` for a cookie that was set with it, since it lives in a
   * separate jar. `Secure` is added by itself for `__Host-` and `__Secure-`
   * names: browsers discard the whole header without it, so the cookie would
   * survive a logout.
   */
  clear(name: string, opts?: CookieClearOptions): void
}

/** Options accepted by {@link IngeniumCookies.clear}. */
export type CookieClearOptions = Pick<
  CookieSetOptions,
  'domain' | 'path' | 'secure' | 'sameSite' | 'partitioned'
>

// ───── Parser (RFC 6265 §5.2, defensive) ────────────────────────────────────

/**
 * Hard cap on the number of distinct cookies retained from a single `Cookie`
 * header. A `Cookie: a=1; b=2; ...` header with thousands of pairs would
 * otherwise force unbounded object growth on every request. Browsers silently
 * cap per-domain cookie counts well below this, so legitimate traffic is never
 * affected. We BREAK rather than throw: this parser is on the dispatch hot path
 * and must never crash on attacker input (see the function JSDoc).
 */
const MAX_COOKIES = 150

/**
 * Parse a `Cookie` request header into a name → value map. Mirrors the
 * `parseCookieHeader` helper in `session/middleware.ts` but kept inline here
 * so the cookie holder has no cross-module dependency on the session module.
 *
 * - First occurrence wins (RFC 6265 §5.4 typical browser behavior).
 * - At most {@link MAX_COOKIES} distinct cookies are retained; extras are
 *   silently dropped (DoS guard — never throws).
 * - Quoted values: surrounding `"` are stripped.
 * - Percent-encoded values are decoded via `decodeURIComponent`; bad encodings
 *   fall back to the raw value rather than throwing — this parser is exposed
 *   to attacker-controlled input and must never crash dispatch.
 */
function parseCookieHeader(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = Object.create(null) as Record<string, string>
  if (!header) return out

  let stored = 0
  const parts = header.split(';')
  for (let i = 0; i < parts.length; i++) {
    if (stored >= MAX_COOKIES) break
    const part = parts[i]!
    const eq = part.indexOf('=')
    if (eq < 0) continue
    const name = part.slice(0, eq).trim()
    if (!name || name in out) continue
    let value = part.slice(eq + 1).trim()
    if (
      value.length >= 2 &&
      value.charCodeAt(0) === 0x22 &&
      value.charCodeAt(value.length - 1) === 0x22
    ) {
      value = value.slice(1, -1)
    }
    try {
      out[name] = decodeURIComponent(value)
    } catch {
      out[name] = value
    }
    stored++
  }
  return out
}

// ───── Serializer ───────────────────────────────────────────────────────────

/**
 * Serialize a single `Set-Cookie` value per RFC 6265 §4.1.1. The value is
 * `encodeURIComponent`-escaped so semicolons, whitespace, and control chars
 * cannot break the header (the read side mirrors this with `decodeURIComponent`).
 * Everything else is written verbatim and therefore validated first.
 */
function serializeSetCookie(name: string, value: string, opts: CookieSetOptions): string {
  assertCookieParts(name, opts.path, opts.domain)
  const segments: string[] = [`${name}=${encodeURIComponent(value)}`]
  if (opts.domain) segments.push(`Domain=${opts.domain}`)
  segments.push(`Path=${opts.path ?? '/'}`)

  if (opts.expires) {
    if (Number.isNaN(opts.expires.getTime())) {
      throw new IngeniumError(500, 'INVALID_COOKIE', 'Invalid cookie expires: not a valid Date')
    }
    segments.push(`Expires=${opts.expires.toUTCString()}`)
  }
  if (opts.maxAge !== undefined) segments.push(`Max-Age=${cookieMaxAge(opts.maxAge)}`)
  if (opts.httpOnly) segments.push('HttpOnly')
  if (opts.secure) segments.push('Secure')

  if (opts.sameSite !== undefined && opts.sameSite !== false) {
    // `true` → 'strict' for Express compat.
    const ss = opts.sameSite === true ? 'strict' : opts.sameSite
    segments.push(`SameSite=${cookieEnum('sameSite', ss, ['strict', 'lax', 'none'])}`)
  }
  if (opts.priority) {
    segments.push(`Priority=${cookieEnum('priority', opts.priority, ['low', 'medium', 'high'])}`)
  }
  if (opts.partitioned) segments.push('Partitioned')

  return segments.join('; ')
}

/**
 * Append a `Set-Cookie` value to the response, preserving any existing
 * values. The header bag normalizes to an array on the second `.set()` so
 * the transport writes multiple `Set-Cookie` lines (per RFC 7230 §3.2.2,
 * `Set-Cookie` is the canonical exception to header-folding rules).
 */
function appendSetCookie(ctx: IngeniumContext<unknown>, value: string): void {
  const existing = ctx.getHeader('set-cookie')
  if (!existing) {
    ctx.set('set-cookie', value)
  } else if (Array.isArray(existing)) {
    ctx.set('set-cookie', [...existing, value])
  } else {
    ctx.set('set-cookie', [existing, value])
  }
}

// ───── HMAC sign / verify ───────────────────────────────────────────────────

/**
 * HMAC-SHA-256 over the cookie name AND value, base64url-encoded.
 *
 * WHY the name is covered: with the value alone, any signed cookie vouches for
 * any other. A user who can get `admin` signed as their `theme` could present
 * it as `role`. The name is length-prefixed so the boundary between name and
 * value cannot be shifted, and the fixed prefix keeps these signatures distinct
 * from session ids and CSRF tokens signed with the same secret.
 */
function sign(name: string, value: string, secret: string): string {
  return createHmac('sha256', secret)
    .update(`ingenium.cookie:${name.length}:${name}:${value}`)
    .digest('base64url')
}

/**
 * Verify a `value.signature` cookie against any of the provided secrets.
 * Returns the un-signed value or `null`. Splits on the LAST `.` so the
 * underlying value may itself contain dots.
 */
function verifySigned(name: string, raw: string, secrets: readonly string[]): string | null {
  const dot = raw.lastIndexOf('.')
  if (dot < 0 || dot === raw.length - 1) return null
  const value = raw.slice(0, dot)
  const sig = raw.slice(dot + 1)
  for (const secret of secrets) {
    if (safeEqual(sig, sign(name, value, secret))) return value
  }
  return null
}

// ───── Factory ──────────────────────────────────────────────────────────────

/**
 * Build the lazy cookie holder bound to `ctx`. The parsed-cookies cache is
 * populated on first read; the closed-over `parsed` reference is local to
 * the holder so a context that's reset and re-acquired gets a fresh holder
 * (because `ctx._cookies` is nulled on `reset()`).
 *
 * Secrets are read from `ctx._cookieSecrets`, which the app stamps at
 * dispatch entry when configured — same pattern as `_trustProxy`. The read
 * happens at sign/verify time (NOT at holder construction) so an app that
 * registers secrets after the holder is allocated still picks them up.
 */
export function makeIngeniumCookies<Params>(ctx: IngeniumContext<Params>): IngeniumCookies {
  let parsed: Record<string, string> | null = null

  const requireSecrets = (): readonly string[] => {
    const secrets = ctx._cookieSecrets
    // An empty secret (typically an unset env var) signs with a key everyone
    // knows, so it counts as missing rather than as configured.
    if (!secrets || secrets.length === 0 || secrets.some((secret) => !secret)) {
      throw new IngeniumError(
        500,
        'COOKIE_SECRET_MISSING',
        'Signed cookies require `cookieSecrets` to be configured on the app.',
      )
    }
    return secrets
  }

  return {
    get(name, opts) {
      if (!parsed) parsed = parseCookieHeader(ctx.headers.cookie as string | undefined)
      const raw = parsed[name]
      if (raw === undefined) return null
      if (opts?.signed) {
        // Verify uses ALL secrets so rotation (new key first, old keys kept)
        // doesn't lock existing clients out mid-deploy.
        const secrets = requireSecrets()
        return verifySigned(name, raw, secrets)
      }
      return raw
    },
    all() {
      if (!parsed) parsed = parseCookieHeader(ctx.headers.cookie as string | undefined)
      return parsed
    },
    set(name, value, opts) {
      let wireValue = value
      if (opts?.signed) {
        // First secret signs; remaining secrets are verify-only (rotation).
        const secrets = requireSecrets()
        wireValue = `${value}.${sign(name, value, secrets[0]!)}`
      }
      appendSetCookie(ctx, serializeSetCookie(name, wireValue, opts ?? {}))
    },
    clear(name, opts) {
      // Max-Age=0 + an Expires in the distant past. Browsers only match on
      // (name, domain, path) when expiring, so mirror those from the caller.
      appendSetCookie(
        ctx,
        serializeSetCookie(name, '', {
          ...opts,
          ...(/^__(?:Host|Secure)-/i.test(name) ? { secure: true } : {}),
          maxAge: 0,
          expires: new Date(0),
        }),
      )
    },
  }
}
