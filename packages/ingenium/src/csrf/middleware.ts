import { createHash, createHmac, randomBytes } from 'node:crypto'
import { IngeniumError } from '../errors.ts'
import type { IngeniumMiddleware } from '../middleware/types.ts'
import type { IngeniumContext } from '../context/context.ts'
import type { CsrfCookieOptions, CsrfOptions, CsrfValueReader } from './types.ts'
import { assertCookieParts, cookieEnum, cookieMaxAge } from '../util/cookie-attrs.ts'
import { preventSharedCaching } from '../util/response-headers.ts'
import { safeEqual } from '../util/safe-equal.ts'

/** 403 Forbidden — CSRF token missing or mismatched. */
export class IngeniumCsrfError extends IngeniumError {
  constructor(message = 'CSRF token validation failed') {
    super(403, 'CSRF_FAILED', message)
  }
}

const IS_DEV = process.env.NODE_ENV !== 'production'

const TOKEN_BYTES = 18
/** Alphabet of the random half of a token (base64url, so never a `.`). */
const RAW_TOKEN_RE = /^[A-Za-z0-9_-]+$/
const SAFE_METHODS_DEFAULT: readonly string[] = ['GET', 'HEAD', 'OPTIONS', 'TRACE']
const COOKIE_NAME_DEFAULT = 'ingenium.csrf'
const HEADER_NAMES_DEFAULT: readonly string[] = ['x-csrf-token', 'x-xsrf-token']
/** How many issued tokens the development-only binding check remembers. */
const ISSUED_FOR_MAX = 512

interface ResolvedOptions {
  secrets: string[]                   // first signs, all verify (rotation)
  storage: 'cookie' | 'session'
  cookie: Required<CsrfCookieOptions>
  ignoreMethods: Set<string>
  value: CsrfValueReader
  skip: ((ctx: IngeniumContext) => boolean | Promise<boolean>) | null
  sessionBinding: CsrfOptions['sessionBinding'] | null
  allowedOrigins: ReadonlySet<string> | null
}

/**
 * CSRF protection middleware. Two modes:
 *
 * - `storage: 'cookie'` (default) — double-submit cookie pattern. A
 *   randomly-generated token is HMAC-signed, written to a non-HttpOnly
 *   cookie on safe requests, and the client must echo the cookie value
 *   back in a header (`X-CSRF-Token`) on unsafe requests. The signature
 *   prevents client-side forgery; the same-origin policy prevents
 *   cross-origin sites from reading the cookie.
 *
 * - `storage: 'session'` — synchronizer pattern. The token is stored on
 *   `ctx.session` and matched against the submitted token. Requires
 *   `sessionMiddleware` to run before this middleware. The token is created,
 *   and the session saved, when a handler first READS it; a request that never
 *   does leaves the session untouched (see `sessionMode` for why).
 *
 * Use `ctx.state.csrfToken` (or call `(ctx as IngeniumContext & { csrfToken(): string }).csrfToken()`)
 * to read the current token to embed in HTML forms or send to a JS client.
 */
export function csrfMiddleware(opts: CsrfOptions = {}): IngeniumMiddleware {
  const resolved = resolveOptions(opts)
  if (resolved.storage === 'cookie' && resolved.secrets.length === 0) {
    throw new Error("csrfMiddleware: `secret` is required when storage is 'cookie'")
  }

  // Once per middleware: the message is about configuration, and repeating it
  // on every request would bury everything else in the log.
  let unboundWarned = false
  let unstableWarned = false
  /** Development only: what each recently issued token was bound to. */
  const issuedFor = new Map<string, string | undefined>()

  const readBinding = async (ctx: IngeniumContext): Promise<string | undefined> =>
    resolved.sessionBinding ? resolved.sessionBinding(ctx) : undefined

  const mintBound = (binding: string | undefined): string => {
    const token = mintToken(resolved, binding)
    if (IS_DEV && resolved.sessionBinding) {
      // Bounded: one entry per issued token, the oldest dropped first.
      if (issuedFor.size >= ISSUED_FOR_MAX) issuedFor.delete(issuedFor.keys().next().value as string)
      issuedFor.set(token.slice(0, token.lastIndexOf('.')), binding)
    }
    return token
  }

  /**
   * A token this process issued was refused because the binding is no longer
   * what it was issued for. Legitimate now and then (signed in from another
   * tab), but a binding that differs on EVERY request makes the middleware
   * refuse everything, and from the outside that looks like a wrong token.
   */
  const warnIfBindingChanged = (submitted: unknown, binding: string | undefined): void => {
    if (unstableWarned || typeof submitted !== 'string') return
    const raw = submitted.slice(0, Math.max(0, submitted.lastIndexOf('.')))
    if (!issuedFor.has(raw) || issuedFor.get(raw) === binding) return
    unstableWarned = true
    try {
      process.emitWarning(
        'csrfMiddleware: a token was refused because `sessionBinding` returned a different value than on the request that issued it. The binding must be the same when a form is rendered and when it is submitted. `ctx.session.id` is not, for a visitor whose session has not been saved yet (the default, `saveUninitialized: false`): each request gets a new id. Bind to something stable, such as the signed-in user id, and return `undefined` before login.',
        { type: 'IngeniumCsrfBindingChangedWarning' },
      )
    } catch {
      // process.emitWarning can throw in unusual runtimes (workers); swallow.
    }
  }

  /**
   * Synchronizer mode. Nothing is minted up front: writing a token to the
   * session of every request that has none saves a session, and sets a cookie,
   * for each cookieless request to any path. That is the flood
   * `saveUninitialized: false` exists to prevent, and enough anonymous requests
   * push every signed-in user out of a bounded store.
   *
   * So the token comes into being when it is read. A page that renders a form
   * reads it, which saves the session and sends its cookie, and the POST that
   * follows finds it there. An unsafe request whose session holds no token was
   * never given one and is refused without writing anything.
   */
  const sessionMode = async (ctx: IngeniumContext, next: () => Promise<void>): Promise<void> => {
    // Fail on the first request, not on the first form: without a session
    // there is nowhere to keep a token.
    requireSession(ctx)
    // Looked up on each read: once the handler calls `session.regenerate()`
    // the token from the start of the request is void, and a page rendered
    // after that needs the new one.
    const current = (): string => {
      let token = readSessionToken(ctx)
      if (token === null) {
        token = mintToken(resolved, undefined)
        writeSession(ctx, token)
      }
      return token
    }
    Object.defineProperty(ctx.state, 'csrfToken', {
      get: current,
      // Still an ordinary slot for anyone who assigns to it.
      set: (value: unknown) => {
        Object.defineProperty(ctx.state, 'csrfToken', { value, writable: true, enumerable: true, configurable: true })
      },
      // Enumerable so that `render(view, { ...ctx.state })` passes it on. That
      // spread is a read, and issues a token like any other.
      enumerable: true,
      configurable: true,
    })
    ;(ctx as IngeniumContext & { csrfToken: () => string }).csrfToken = current

    if (!resolved.ignoreMethods.has(ctx.method)) {
      if (resolved.allowedOrigins && !originAllowed(ctx, resolved.allowedOrigins)) {
        throw new IngeniumCsrfError('CSRF origin check failed')
      }
      const submitted = await resolved.value(ctx)
      const expected = readSessionToken(ctx)
      // `typeof` rather than truthiness: a custom reader that returns a parsed
      // body field may hand back an array or object.
      if (expected === null || typeof submitted !== 'string' || !safeEqual(submitted, expected)) {
        throw new IngeniumCsrfError()
      }
    }
    await next()
  }

  return async (ctx, next) => {
    if (resolved.skip && (await resolved.skip(ctx))) {
      await next()
      return
    }
    if (resolved.storage === 'session') return sessionMode(ctx, next)

    // Per-session binding. When present, the token's signature covers this
    // value so a token minted for one session can't be replayed against
    // another. `undefined` falls back to plain double-submit.
    const binding = await readBinding(ctx)
    if (IS_DEV && !unboundWarned && binding === undefined) {
      unboundWarned = true
      try {
        process.emitWarning(
          'csrfMiddleware: cookie-mode token has no session binding. Double-submit without binding assumes no XSS and a strict SameSite cookie — any token the server mints is globally valid. Provide `sessionBinding` to tie the token to a session/user.',
          { type: 'IngeniumCsrfUnboundTokenWarning' },
        )
      } catch {
        // process.emitWarning can throw in unusual runtimes (workers); swallow.
      }
    }

    // Resolve / mint the expected token for this request.
    let expected = readCookieToken(ctx, resolved, binding)
    // Hand out a new token BEFORE validating and before the handler runs. If it
    // were issued afterwards, a 403 or a throwing handler would drop it: an
    // error page would render a token the client has no cookie for, and a client
    // holding an outdated token would keep getting 403 with no way to recover.
    let issuedCookie = false
    if (expected === null) {
      expected = mintBound(binding)
      writeCookie(ctx, expected, resolved.cookie)
      issuedCookie = true
    }

    // Expose token to handlers via ctx.state.csrfToken AND a method.
    ctx.state.csrfToken = expected
    ;(ctx as IngeniumContext & { csrfToken: () => string }).csrfToken = () => expected as string

    const isUnsafe = !resolved.ignoreMethods.has(ctx.method)
    try {
      if (isUnsafe) {
        if (resolved.allowedOrigins && !originAllowed(ctx, resolved.allowedOrigins)) {
          throw new IngeniumCsrfError('CSRF origin check failed')
        }
        const submitted = await resolved.value(ctx)
        // `typeof` rather than truthiness: a custom reader that returns a parsed
        // body field may hand back an array or object.
        if (typeof submitted !== 'string' || !safeEqual(submitted, expected)) {
          if (IS_DEV) warnIfBindingChanged(submitted, binding)
          throw new IngeniumCsrfError()
        }
        // Refresh the cookie lifetime on use.
        if (!issuedCookie) {
          writeCookie(ctx, expected, resolved.cookie)
          issuedCookie = true
        }
      }

      await next()

      // A login or logout handler changes what the token must be bound to. Reissue
      // now, or the client's very next unsafe request fails with a stale token.
      if (isUnsafe && resolved.sessionBinding) {
        const current = await readBinding(ctx)
        if (current !== binding) {
          expected = mintBound(current)
          ctx.state.csrfToken = expected
          writeCookie(ctx, expected, resolved.cookie)
        }
      }
    } finally {
      // Also when something threw: the error page carries the new cookie, and a
      // shared cache may store a 404 without being told to.
      if (issuedCookie) preventSharedCaching(ctx)
    }
  }
}

/** Same host as the request, or explicitly listed. No `Origin` means no opinion. */
function originAllowed(ctx: IngeniumContext, allowed: ReadonlySet<string>): boolean {
  const origin = ctx.headers['origin']
  if (typeof origin !== 'string') return true
  if (allowed.has(origin)) return true
  // Only the host is compared: behind a TLS-terminating proxy the app sees
  // plain http, and a scheme mismatch there would reject legitimate requests.
  const host = ctx.headers['host']
  if (typeof host !== 'string') return false
  try {
    return new URL(origin).host === host.toLowerCase()
  } catch {
    return false // includes the opaque `Origin: null`
  }
}

// ───── Token mint / verify ─────────────────────────────────────────────────

function mintToken(opts: ResolvedOptions, binding: string | undefined): string {
  const raw = randomBytes(TOKEN_BYTES).toString('base64url')
  if (opts.storage === 'session' || opts.secrets.length === 0) return raw
  // Signed for double-submit so a forged cookie value can't pass verification.
  // When a binding is present it's folded into the signature so the token is
  // only valid for the session/user it was minted for.
  const sig = signToken(raw, opts.secrets[0]!, binding)
  return `${raw}.${sig}`
}

/**
 * HMAC the token body. The binding (when present) is mixed into the signed
 * message so the same `raw` value produces a different signature per session —
 * a token can't be lifted from one user's cookie and replayed by another.
 * The binding is never stored in the token; it's re-derived from the request
 * at verify time, so it doesn't leak the session id to the client.
 */
function signToken(raw: string, secret: string, binding?: string | undefined): string {
  const message = binding === undefined ? raw : `${raw}.${binding}`
  return createHmac('sha256', secret).update(message).digest('base64url')
}

function verifySignedToken(
  token: string,
  secrets: readonly string[],
  binding: string | undefined,
): boolean {
  const dot = token.lastIndexOf('.')
  if (dot <= 0) return false
  const raw = token.slice(0, dot)
  const sig = token.slice(dot + 1)
  // The signed message is `raw.binding`. If `raw` could contain a dot, a token
  // for binding `x.victim` would also verify for binding `victim` once `.x` is
  // moved across the boundary. We never mint such a `raw`, so refuse it.
  if (!RAW_TOKEN_RE.test(raw)) return false
  for (const secret of secrets) {
    if (safeEqual(sig, signToken(raw, secret, binding))) return true
  }
  return false
}

// ───── Storage ─────────────────────────────────────────────────────────────

function readCookieToken(
  ctx: IngeniumContext,
  opts: ResolvedOptions,
  binding: string | undefined,
): string | null {
  const cookies = parseCookies(ctx.headers['cookie'])
  const token = cookies[opts.cookie.name]
  if (!token) return null
  // Verify against the current request's binding: a token signed for another
  // session won't match this request's binding and is rejected here, forcing
  // a fresh mint rather than silently trusting a cross-session token.
  if (opts.secrets.length > 0 && !verifySignedToken(token, opts.secrets, binding)) return null
  return token
}

/** The parts of a session this middleware uses; `id` may be absent on stand-ins. */
interface TokenSession {
  id?: string
  get(key: string): unknown
  set(key: string, value: unknown): void
}

function requireSession(ctx: IngeniumContext): TokenSession {
  const session = (ctx as IngeniumContext & { session?: TokenSession }).session
  if (!session) {
    throw new Error("csrfMiddleware: storage='session' requires sessionMiddleware to run first")
  }
  return session
}

/**
 * The session's token, or `null` when there is none for the CURRENT session id.
 *
 * `regenerate()` keeps the session data, token included. Without this check, an
 * attacker who plants their own anonymous session on a victim (session
 * fixation) still knows the token after the victim logs in, although the id was
 * rotated precisely to shut them out.
 */
function readSessionToken(ctx: IngeniumContext): string | null {
  const session = requireSession(ctx)
  const token = session.get('csrfToken')
  if (typeof token !== 'string' || token.length === 0) return null
  return session.get('csrfTokenFor') === sessionMark(session) ? token : null
}

/** Digest of the id, so that dumping `session.data` does not reveal the id. */
function sessionMark(session: TokenSession): string | undefined {
  if (session.id === undefined) return undefined
  return createHash('sha256').update(session.id).digest('base64url')
}

// TODO: migrate to ctx.cookies — kept inline because csrf uses the
// double-submit pattern with a non-HttpOnly cookie + HMAC value, which the
// generic cookie API doesn't model directly.
function writeCookie(ctx: IngeniumContext, token: string, cookie: Required<CsrfCookieOptions>): void {
  const parts: string[] = [`${cookie.name}=${encodeURIComponent(token)}`]
  parts.push(`Path=${cookie.path}`)
  if (cookie.domain) parts.push(`Domain=${cookie.domain}`)
  parts.push(`Max-Age=${cookie.maxAgeSeconds}`)
  parts.push(`SameSite=${cookieEnum('sameSite', cookie.sameSite, ['lax', 'strict', 'none'])}`)
  if (cookie.secure) parts.push('Secure')
  if (cookie.httpOnly) parts.push('HttpOnly')
  setOwnCookie(ctx, cookie.name, parts.join('; '))
}

function writeSession(ctx: IngeniumContext, token: string): void {
  const session = (ctx as IngeniumContext & { session?: TokenSession }).session
  if (!session) return
  session.set('csrfToken', token)
  const mark = sessionMark(session)
  if (mark !== undefined) session.set('csrfTokenFor', mark)
}

/**
 * Set this middleware's cookie, replacing a value it already wrote for the same
 * response but keeping cookies set by anyone else.
 */
function setOwnCookie(ctx: IngeniumContext, name: string, value: string): void {
  const existing = ctx.getHeader('set-cookie')
  const others = (existing === undefined ? [] : Array.isArray(existing) ? existing : [existing]).filter(
    (c) => !c.startsWith(`${name}=`),
  )
  ctx.set('set-cookie', [...others, value])
}

function parseCookies(header: string | string[] | undefined): Record<string, string> {
  // Null-prototype: a cookie named `constructor`/`toString`/`__proto__` must be
  // stored as plain own-data, not collide with inherited members (which would
  // make the `k in out` first-wins guard mis-fire). Mirrors the session parser.
  const out: Record<string, string> = Object.create(null)
  if (!header) return out
  const flat = Array.isArray(header) ? header.join('; ') : header
  for (const piece of flat.split(';')) {
    const eq = piece.indexOf('=')
    if (eq < 0) continue
    const k = piece.slice(0, eq).trim()
    const v = piece.slice(eq + 1).trim()
    if (!k || k in out) continue // first occurrence wins
    try {
      out[k] = decodeURIComponent(v)
    } catch {
      out[k] = v
    }
  }
  return out
}

// ───── Options resolution ──────────────────────────────────────────────────

function resolveOptions(opts: CsrfOptions): ResolvedOptions {
  const secrets =
    typeof opts.secret === 'string'
      ? [opts.secret]
      : Array.isArray(opts.secret)
        ? [...opts.secret]
        : []
  // An empty secret (typically an unset env var) is a key everyone knows: any
  // visitor could sign their own tokens with it.
  if (secrets.some((secret) => typeof secret !== 'string' || secret.length === 0)) {
    throw new Error('csrfMiddleware: `secret` must be a non-empty string or an array of them')
  }
  const storage = opts.storage ?? 'cookie'
  // Compared with `=== 'cookie'` everywhere else, so `'Session'` would be
  // neither mode: read from the session, signed like a cookie.
  if (storage !== 'cookie' && storage !== 'session') {
    throw new TypeError(
      `csrfMiddleware: \`storage\` must be 'cookie' or 'session', got ${typeof storage === 'string' ? JSON.stringify(storage) : String(storage)}`,
    )
  }
  const cookie: Required<CsrfCookieOptions> = {
    name: opts.cookie?.name ?? COOKIE_NAME_DEFAULT,
    path: opts.cookie?.path ?? '/',
    domain: opts.cookie?.domain ?? '',
    sameSite: opts.cookie?.sameSite ?? 'lax',
    // Secure-by-default: a plaintext CSRF cookie is readable by a network
    // attacker, who can then forge the double-submit header.
    secure: opts.cookie?.secure ?? true,
    httpOnly: opts.cookie?.httpOnly ?? false,
    maxAgeSeconds: cookieMaxAge(opts.cookie?.maxAgeSeconds ?? 7 * 24 * 60 * 60),
  }
  // Fail at construction, not on the first request.
  assertCookieParts(cookie.name, cookie.path, cookie.domain)
  cookieEnum('sameSite', cookie.sameSite, ['lax', 'strict', 'none'])
  if (storage === 'cookie' && cookie.secure === false && IS_DEV) {
    try {
      process.emitWarning(
        'csrfMiddleware: CSRF cookie issued with Secure=false — the token is sent over plaintext HTTP and can be read by a network attacker. Only disable Secure for local HTTP development.',
        { type: 'IngeniumCsrfInsecureCookieWarning' },
      )
    } catch {
      // process.emitWarning can throw in unusual runtimes (workers); swallow.
    }
  }
  const ignoreMethods = new Set((opts.ignoreMethods ?? SAFE_METHODS_DEFAULT).map((m) => m.toUpperCase()))
  const value = opts.value ?? defaultValueReader
  return {
    secrets,
    storage,
    cookie,
    ignoreMethods,
    value,
    skip: opts.skip ?? null,
    sessionBinding: opts.sessionBinding ?? null,
    allowedOrigins: opts.allowedOrigins ? new Set(opts.allowedOrigins) : null,
  }
}

const defaultValueReader: CsrfValueReader = (ctx) => {
  for (const name of HEADER_NAMES_DEFAULT) {
    const v = ctx.headers[name]
    if (v) return Array.isArray(v) ? v[0] : v
  }
  const q = ctx.query.get('_csrf')
  return q ?? undefined
}
