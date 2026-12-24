import type { IngeniumContext } from '../context/context.ts'

/**
 * Where the CSRF token lives between requests.
 *
 * - `'cookie'` (default): double-submit cookie pattern. Token is generated
 *   on safe requests, written to a non-HttpOnly cookie, and the client must
 *   echo it back via a header on unsafe requests. No session required.
 * - `'session'`: synchronizer pattern. Token is stored on `ctx.session`
 *   and validated against the submitted token on unsafe requests. Requires
 *   `sessionMiddleware` to run before this middleware. The token is only valid
 *   for the session id it was issued under, so `session.regenerate()` (login)
 *   voids it: read `ctx.csrfToken()` again afterwards.
 *
 *   The token is created when a handler reads `ctx.csrfToken()` or
 *   `ctx.state.csrfToken`, and that read is what saves the session. A request
 *   that never reads it stores nothing, so anonymous traffic does not fill the
 *   session store. An unsafe request must therefore follow a page that read the
 *   token; one that arrives first is refused, as it has no token to present.
 *   Read it while the request is still inside the session middleware (a handler,
 *   or middleware registered after it). A FIRST read in `app.onError` comes
 *   after the session was saved, so that token is never stored.
 */
export type CsrfStorage = 'cookie' | 'session'

/** How to extract the submitted token from an incoming request. */
export type CsrfValueReader = (ctx: IngeniumContext) => string | undefined | Promise<string | undefined>

export interface CsrfCookieOptions {
  /** Cookie name. Default `ingenium.csrf`. */
  name?: string
  /** Restrict cookie to a single subpath. Default `/`. */
  path?: string
  /** Restrict cookie to a domain. Default unset. */
  domain?: string
  /** SameSite policy. Default `'lax'`. */
  sameSite?: 'lax' | 'strict' | 'none'
  /**
   * Mark cookie Secure. **Default `true`** so the CSRF cookie is never sent
   * over plaintext HTTP where a network attacker could read it and forge the
   * double-submit header. Override to `false` only for local HTTP development;
   * doing so emits a dev-mode warning.
   */
  secure?: boolean
  /**
   * Mark cookie HttpOnly. **Default `false`** — clients must read the cookie
   * to copy the value into the request header. Setting `true` would break the
   * double-submit pattern; only enable with a custom value reader that pulls
   * the token from elsewhere.
   */
  httpOnly?: boolean
  /** Cookie max-age (seconds). Default 7 days. */
  maxAgeSeconds?: number
}

export interface CsrfOptions {
  /**
   * HMAC secret used to sign the token. Required for the cookie storage
   * mode (signed double-submit). For session storage the secret is optional
   * — the session id already authenticates the binding.
   */
  secret?: string | string[]
  /** Token storage strategy. Default `'cookie'`. */
  storage?: CsrfStorage
  /** Cookie options when `storage === 'cookie'`. */
  cookie?: CsrfCookieOptions
  /**
   * Bind a cookie-mode token to the visitor it was issued to, usually the
   * signed-in user.
   *
   * Without binding, a signed double-submit token is only proven to have been
   * minted by *this server* — any token the server ever issued is globally
   * valid for any user, so a leaked or shared token defeats the protection.
   * When this returns a value, the token is HMAC'd over `raw + '.' + binding`
   * and the binding is re-verified on unsafe requests, so a token minted for
   * one user cannot be replayed against another.
   *
   * The value MUST be the same on the request that renders a form and on the
   * one that submits it; a token is refused when it is not. That rules out
   * `ctx.session.id` on its own: a visitor whose session has not been saved
   * (the default before login, `saveUninitialized: false`) gets a new id on
   * every request, so no anonymous form could ever be submitted. Bind to what
   * the session holds instead:
   *
   * @example
   *   csrfMiddleware({
   *     secret: process.env.CSRF_SECRET!,
   *     // The signed-in user, or `undefined` (plain double-submit) before login.
   *     sessionBinding: (ctx) => ctx.session.get<string>('userId'),
   *   })
   *
   * May be async. The binding is evaluated again after an unsafe request, so a
   * login or logout that changes it reissues the token cookie right away. In
   * development, a token refused because its binding changed is reported once
   * (`IngeniumCsrfBindingChangedWarning`).
   *
   * Returning `undefined` (e.g. before login) falls back to plain
   * double-submit and emits a dev-mode warning. Has no effect in session
   * storage mode, where the session id already authenticates the binding.
   */
  sessionBinding?: (ctx: IngeniumContext) => string | undefined | Promise<string | undefined>
  /**
   * Extra check on the `Origin` header of unsafe requests. When set, a request
   * whose `Origin` is neither this host nor listed here is rejected with 403,
   * even if its token is valid. Pass `[]` to allow same-host requests only.
   *
   * WHY it exists: a sibling subdomain can plant cookies for the parent domain.
   * It can therefore plant a token the server really issued (to the attacker)
   * and submit the same value, which plain double-submit accepts. `Origin`
   * cannot be forged by a page. Off by default because split frontends would
   * need to list themselves first. Entries are full origins such as
   * `'https://app.example.com'`; requests without `Origin` still need a token.
   */
  allowedOrigins?: readonly string[]
  /** Methods that bypass validation. Default `['GET', 'HEAD', 'OPTIONS', 'TRACE']`. */
  ignoreMethods?: readonly string[]
  /**
   * How to extract the submitted token. Default reads (in order):
   *   1. `X-CSRF-Token` header
   *   2. `X-XSRF-Token` header (Angular convention)
   *   3. `_csrf` query string parameter
   */
  value?: CsrfValueReader
  /**
   * Per-request opt-out. Return `true` to skip validation entirely for
   * this request (and skip token issuance).
   */
  skip?: (ctx: IngeniumContext) => boolean | Promise<boolean>
}
