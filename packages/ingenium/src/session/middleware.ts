import { createHmac, randomBytes } from 'node:crypto'
import type { IngeniumMiddleware } from '../middleware/types.ts'
import type { IngeniumContext } from '../context/context.ts'
import { MemoryStore } from './store-memory.ts'
import type { Session, SessionCookieOptions, SessionOptions, SessionStore } from './types.ts'
import { assertCookieParts, cookieEnum, cookieMaxAge } from '../util/cookie-attrs.ts'
import { preventSharedCaching } from '../util/response-headers.ts'
import { safeEqual } from '../util/safe-equal.ts'

// ───── Constants ────────────────────────────────────────────────────────────

/**
 * Read once at module load so the dev-only warning branch is dead-code
 * eliminated in production builds. See `context/context.ts` for the pattern.
 */
const IS_DEV = process.env.NODE_ENV !== 'production'

const DEFAULT_COOKIE_NAME = 'ingenium.sid'
const DEFAULT_MAX_AGE_SECONDS = 60 * 60 * 24 * 7 // 7 days
/** ID byte length — 18 bytes → 24 base64url chars, ~144 bits of entropy. */
const ID_BYTES = 18

// ───── Cookie helpers ───────────────────────────────────────────────────────
// TODO: migrate to ctx.cookies — kept inline for now because session has
// specific behaviours (rolling, secret-rotation re-signing, destroy-on-commit)
// that don't map 1:1 onto the generic cookie API.

/**
 * Parse a `Cookie` request header into a name→value map. Handles:
 * - Multiple cookies separated by `;` (with optional whitespace)
 * - Quoted values: `name="quoted value"`
 * - Percent-encoded characters via `decodeURIComponent`
 * - Duplicate names: first occurrence wins (matches RFC 6265 §5.4 typical behaviour)
 *
 * Malformed pairs are skipped silently — this is a defensive parser that
 * never throws on user input.
 */
export function parseCookieHeader(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = Object.create(null) as Record<string, string>
  if (!header) return out

  const parts = header.split(';')
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i]!
    const eq = part.indexOf('=')
    if (eq < 0) continue
    const name = part.slice(0, eq).trim()
    if (!name || name in out) continue
    let value = part.slice(eq + 1).trim()
    // Strip surrounding double quotes.
    if (value.length >= 2 && value.charCodeAt(0) === 0x22 && value.charCodeAt(value.length - 1) === 0x22) {
      value = value.slice(1, -1)
    }
    try {
      out[name] = decodeURIComponent(value)
    } catch {
      // Bad percent-encoding — keep raw value rather than throwing.
      out[name] = value
    }
  }
  return out
}

/**
 * Serialize a single `Set-Cookie` value. We implement this inline to avoid
 * pulling in `cookie` as a dependency.
 *
 * `maxAge` is in seconds; when supplied we also emit an absolute `Expires`
 * for older clients that ignore `Max-Age`.
 */
export function serializeCookie(
  name: string,
  value: string,
  opts: SessionCookieOptions & { maxAge?: number } = {},
): string {
  assertCookieParts(name, opts.path, opts.domain)
  // Encode the value so semicolons / whitespace cannot break the header.
  const segments: string[] = [`${name}=${encodeURIComponent(value)}`]
  if (opts.domain) segments.push(`Domain=${opts.domain}`)
  segments.push(`Path=${opts.path ?? '/'}`)

  if (opts.maxAge !== undefined) {
    const ma = cookieMaxAge(opts.maxAge)
    segments.push(`Max-Age=${ma}`)
    const expires = new Date(Date.now() + ma * 1000)
    // A lifetime past the end of the Date range has no representable Expires;
    // Max-Age alone is enough for any browser made since 2012.
    if (!Number.isNaN(expires.getTime())) segments.push(`Expires=${expires.toUTCString()}`)
  }

  if (opts.httpOnly !== false) segments.push('HttpOnly')
  if (opts.secure) segments.push('Secure')
  segments.push(`SameSite=${cookieEnum('sameSite', opts.sameSite ?? 'lax', ['lax', 'strict', 'none'])}`)

  return segments.join('; ')
}

/**
 * Append a `Set-Cookie` value to the response, preserving any existing
 * `Set-Cookie` header(s) from earlier middleware.
 */
function appendSetCookie(ctx: IngeniumContext, value: string): void {
  const existing = ctx.getHeader('set-cookie')
  if (!existing) {
    ctx.set('set-cookie', value)
  } else if (Array.isArray(existing)) {
    ctx.set('set-cookie', [...existing, value])
  } else {
    ctx.set('set-cookie', [existing, value])
  }
}

// ───── Signing ──────────────────────────────────────────────────────────────

/** HMAC-SHA-256 the id with `secret`, base64url-encoded. */
function signId(id: string, secret: string): string {
  return createHmac('sha256', secret).update(id).digest('base64url')
}

/**
 * Verify `cookieValue` (`<id>.<sig>`) against any of the supplied secrets.
 * Returns the id and the index of the matching secret, or `null`.
 */
function verifySigned(
  cookieValue: string,
  secrets: readonly string[],
): { id: string; secretIndex: number } | null {
  const dot = cookieValue.lastIndexOf('.')
  if (dot <= 0 || dot >= cookieValue.length - 1) return null
  const id = cookieValue.slice(0, dot)
  const sig = cookieValue.slice(dot + 1)
  for (let i = 0; i < secrets.length; i++) {
    if (safeEqual(sig, signId(id, secrets[i]!))) return { id, secretIndex: i }
  }
  return null
}

/** Generate a fresh, opaque session id. */
function newId(): string {
  return randomBytes(ID_BYTES).toString('base64url')
}

// ───── Session implementation ───────────────────────────────────────────────

/**
 * @internal Mutable-by-design implementation of {@link Session}. The public
 * `data` field is exposed via `Object.freeze` to keep callers from mutating
 * around the dirty-tracking surface.
 */
class SessionImpl implements Session {
  /** Tracks whether the session needs to be persisted on response. */
  dirty: boolean
  /** True after `destroy()` — middleware will clear cookie + store. */
  destroyed = false

  /** The id the store holds this session under; `null` when it holds none. */
  storedId: string | null
  /** True when `regenerate()` found the loaded session already destroyed. */
  lost = false
  /**
   * The id of a validly signed cookie that the store no longer had. Usually an
   * expired session; it is also what a logout carries when a parallel request
   * has just regenerated the session away from under it.
   */
  presentedId: string | null = null

  private _id: string
  /** Keys that came from the store, as opposed to added by this request. */
  private readonly loadedKeys: readonly string[]
  private _data: Record<string, unknown>

  constructor(
    id: string,
    data: Record<string, unknown>,
    isNew: boolean,
    private readonly store: SessionStore,
    private readonly maxAgeSeconds: number,
    /** Set to `true` when secret rotation requires re-signing on response. */
    public needsResign: boolean,
  ) {
    this._id = id
    this._data = data
    this.storedId = isNew ? null : id
    this.loadedKeys = Object.keys(data)
    // A brand-new session with no data is NOT dirty — we don't want to
    // create empty rows or cookies for every anonymous request.
    this.dirty = false
  }

  get id(): string {
    return this._id
  }

  get data(): Readonly<Record<string, unknown>> {
    return Object.freeze({ ...this._data })
  }

  get<T = unknown>(key: string): T | undefined {
    return this._data[key] as T | undefined
  }

  set(key: string, value: unknown): void {
    this._data[key] = value
    this.dirty = true
  }

  delete(key: string): void {
    if (key in this._data) {
      delete this._data[key]
      this.dirty = true
    }
  }

  async destroy(): Promise<void> {
    await this.store.destroy(this._id)
    // The session this request was sent for may live on under another id: a
    // parallel request regenerated it before we loaded anything. The store
    // knows where it went (see `SessionStore.rename`), if asked by the old id.
    if (this.presentedId !== null) await this.store.destroy(this.presentedId)
    this._data = Object.create(null) as Record<string, unknown>
    this.destroyed = true
    this.dirty = false
  }

  async regenerate(): Promise<void> {
    const id = newId()
    // Old id must die so a stolen cookie cannot resurrect the session.
    if (this.storedId !== null) {
      if (await renameSession(this.store, this.storedId, id, this.snapshot(), this.maxAgeSeconds)) {
        this.storedId = id
      } else {
        // Logged out while we were running. Carrying on under a new id would
        // undo that, and hand whoever sent this request a working cookie.
        this.storedId = null
        this.lost = true
        const kept = this.snapshot()
        this._data = Object.assign(Object.create(null) as Record<string, unknown>, kept)
      }
    }
    this._id = id
    this.dirty = true
    this.needsResign = true
  }

  /**
   * @internal What to persist; a shallow clone. After losing the session this
   * leaves out every key that was loaded from it, including one the handler has
   * written since: `set('user', get('user'))` must not bring the user back.
   */
  snapshot(): Record<string, unknown> {
    const out = { ...this._data }
    if (this.lost) for (const key of this.loadedKeys) delete out[key]
    return out
  }
}

// ───── Middleware factory ───────────────────────────────────────────────────

/**
 * Cookie-backed session middleware.
 *
 * The middleware attaches a {@link Session} instance at `ctx.session`. To
 * make this typesafe in user code, augment the `IngeniumContext` interface in
 * your own project:
 *
 * @example
 * ```ts
 * declare module 'ingenium' {
 *   interface IngeniumContext { session: import('ingenium').Session }
 * }
 *
 * import { ingenium, sessionMiddleware } from 'ingenium'
 * const app = ingenium()
 * app.use(sessionMiddleware({ secret: process.env.SESSION_SECRET! }))
 *
 * app.get('/me', (ctx) => ({ user: ctx.session.get('user') }))
 * app.post('/login', async (ctx) => {
 *   ctx.session.set('user', { id: 1 })
 *   await ctx.session.regenerate() // mitigate session fixation
 * })
 * ```
 *
 * Security choices:
 * - HMAC-SHA-256 over the session id, base64url-encoded; verified with
 *   `timingSafeEqual`.
 * - 144-bit (18-byte) random ids.
 * - Defaults: `HttpOnly`, `SameSite=Lax`, `Path=/`. `Secure` defaults ON in
 *   production (`NODE_ENV==='production'`) and OFF in dev so http://localhost
 *   keeps working; set `cookie.secure: false` to force it off in production
 *   (a dev warning fires), or `true` to force it on everywhere.
 * - Tampered or unknown cookies silently issue a fresh session — never an
 *   error response, since this is an attacker-influenced surface.
 */
export function sessionMiddleware(opts: SessionOptions): IngeniumMiddleware {
  // ── Construction-time validation ─────────────────────────────────────────
  const secrets: readonly string[] = Array.isArray(opts.secret)
    ? opts.secret.slice()
    : [opts.secret]
  if (secrets.length === 0 || secrets.some((s) => typeof s !== 'string' || s.length === 0)) {
    throw new Error('sessionMiddleware: `secret` must be a non-empty string or non-empty string[]')
  }

  const cookieName = opts.cookieName ?? DEFAULT_COOKIE_NAME
  const maxAgeOpt = opts.maxAgeSeconds ?? DEFAULT_MAX_AGE_SECONDS
  // NaN would make every session expire at `NaN`, i.e. never; zero or less
  // would log everyone out on the response that logged them in.
  if (!Number.isSafeInteger(Math.floor(maxAgeOpt)) || maxAgeOpt <= 0) {
    throw new RangeError(
      `sessionMiddleware: \`maxAgeSeconds\` must be a positive number, got ${String(maxAgeOpt)}`,
    )
  }
  // Whole seconds: both Max-Age and Redis `EX` reject fractions.
  const maxAgeSeconds = Math.max(1, Math.floor(maxAgeOpt))
  const rolling = opts.rolling ?? false
  const saveUninitialized = opts.saveUninitialized ?? false
  const baseCookieOpts: SessionCookieOptions = opts.cookie ?? {}
  // Surface a bad cookie name or attribute at startup, not on the first login.
  serializeCookie(cookieName, '', baseCookieOpts)
  const store: SessionStore = opts.store ?? new MemoryStore()

  // Safe-by-default `Secure`: when the caller didn't say either way, enable it
  // outside dev so a session cookie can't ride a plaintext-HTTP request and be
  // sniffed. An explicit `secure: false` still wins — that's the escape hatch
  // for serving over http in local/dev environments. We resolve this once and
  // bake it into the cookie options so every Set-Cookie below is consistent.
  const resolvedSecure = baseCookieOpts.secure ?? !IS_DEV
  const cookieOpts: SessionCookieOptions = { ...baseCookieOpts, secure: resolvedSecure }

  // In production, a session cookie without `Secure` is a real exposure; surface
  // it loudly but exactly once. The IS_DEV gate is inverted here on purpose —
  // we only care about the missing flag when NOT in dev.
  if (!IS_DEV && resolvedSecure === false) {
    try {
      process.emitWarning(
        'ingenium: sessionMiddleware is issuing a session cookie WITHOUT the Secure ' +
          'attribute in production (cookie.secure === false). The cookie can be sent ' +
          'over plaintext HTTP and intercepted. Remove `cookie.secure: false` to use ' +
          'the safe production default, or terminate TLS in front of the app.',
        { type: 'IngeniumSessionInsecureCookieWarning' },
      )
    } catch {
      /* worker contexts may throw on emitWarning */
    }
  }

  return async (ctx, next) => {
    const cookies = parseCookieHeader(ctx.headers.cookie as string | undefined)
    const raw = cookies[cookieName]

    let id: string
    let data: Record<string, unknown>
    let isNew: boolean
    let needsResign = false
    let presentedId: string | null = null

    if (raw) {
      const verified = verifySigned(raw, secrets)
      if (verified) {
        const loaded = await store.get(verified.id)
        if (loaded) {
          id = verified.id
          // Null prototype: `session.get('constructor')` on a user-supplied key
          // must be undefined, not something inherited from Object.prototype.
          data = Object.assign(Object.create(null) as Record<string, unknown>, loaded)
          isNew = false
          // If verified by anything other than the active key, re-sign.
          if (verified.secretIndex !== 0) needsResign = true
        } else {
          // Cookie validly signed but store has nothing — treat as new.
          presentedId = verified.id
          id = newId()
          data = Object.create(null) as Record<string, unknown>
          isNew = true
        }
      } else {
        // Bad signature → silently issue a new session.
        id = newId()
        data = Object.create(null) as Record<string, unknown>
        isNew = true
      }
    } else {
      id = newId()
      data = Object.create(null) as Record<string, unknown>
      isNew = true
    }

    const session = new SessionImpl(id, data, isNew, store, maxAgeSeconds, needsResign)
    session.presentedId = presentedId
    // Decorator-by-assignment. Type augmentation (see JSDoc above) keeps
    // this typesafe in user code without polluting the shared prototype.
    ;(ctx as unknown as { session: Session }).session = session

    const save = (): Promise<void> =>
      commit(ctx, session, secrets[0]!, cookieName, maxAgeSeconds, rolling, cookieOpts, store, saveUninitialized)
    try {
      await next()
    } catch (err) {
      try {
        await save()
      } catch {
        // The handler's error is the one worth reporting; a store that is also
        // down must not replace it.
      }
      throw err
    }
    await save()
  }
}

/**
 * Persist session changes and write the appropriate `Set-Cookie` header.
 * Runs after handler errors too, so a login that then throws is not lost.
 */
async function commit(
  ctx: IngeniumContext,
  session: SessionImpl,
  signingSecret: string,
  cookieName: string,
  maxAgeSeconds: number,
  rolling: boolean,
  cookieOpts: SessionCookieOptions,
  store: SessionStore,
  saveUninitialized: boolean,
): Promise<void> {
  const writeCookie = (value: string, maxAge: number): void => {
    appendSetCookie(ctx, serializeCookie(cookieName, value, { ...cookieOpts, maxAge }))
    preventSharedCaching(ctx)
  }
  const writeSessionCookie = (): void =>
    writeCookie(`${session.id}.${signId(session.id, signingSecret)}`, maxAgeSeconds)

  if (session.destroyed) {
    // Clear cookie. Max-Age=0 is the cross-browser way to expire immediately.
    writeCookie('', 0)
    return
  }

  // Persist + cookie when the session was written to (dirty), or when it's new
  // AND the app opted into `saveUninitialized`. Persisting EMPTY new sessions by
  // default is a memory-DoS vector: an unauthenticated cookieless request flood
  // would create one full-TTL store entry per request. Defaulting off means anon
  // sessions are persisted lazily on first write; set `saveUninitialized: true`
  // to restore stable-anon-id behavior (CSRF tokens, A/B buckets).
  const isNew = session.storedId === null
  const data = session.snapshot()
  // Lost to a parallel logout and nothing of this request's own to save. Stay
  // silent: the logout response has already settled what the cookie should be.
  if (session.lost && Object.keys(data).length === 0) return
  const shouldPersist = session.dirty || (isNew && saveUninitialized)

  if (shouldPersist) {
    if (isNew) {
      // Nobody else can know this id yet.
      await store.set(session.id, data, maxAgeSeconds)
    } else if (!(await replaceSession(store, session.id, data, maxAgeSeconds))) {
      // Destroyed or regenerated by a parallel request while we were running.
      // Drop our changes, and do NOT send a cookie: the other response may have
      // just issued a fresh id under the same name, and ours could arrive last.
      return
    }
    writeSessionCookie()
    return
  }

  // Unchanged. Still refresh the cookie after secret rotation, and the cookie
  // plus the store TTL for rolling sessions.
  if (isNew || !(rolling || session.needsResign)) return
  if (rolling && store.touch) {
    if ((await store.touch(session.id, maxAgeSeconds)) === false) return
  }
  writeSessionCookie()
}

/** Overwrite an existing session; `false` when it has since been destroyed. */
async function replaceSession(
  store: SessionStore,
  id: string,
  data: Record<string, unknown>,
  ttlSeconds: number,
): Promise<boolean> {
  if (store.replace) return store.replace(id, data, ttlSeconds)
  if ((await store.get(id)) === null) return false
  await store.set(id, data, ttlSeconds)
  return true
}

/** Move a session to `newId`; `false` when `oldId` has since been destroyed. */
async function renameSession(
  store: SessionStore,
  oldId: string,
  newId: string,
  data: Record<string, unknown>,
  ttlSeconds: number,
): Promise<boolean> {
  if (store.rename) return store.rename(oldId, newId, data, ttlSeconds)
  // Write the new id first, so that the check is the last thing before the old
  // id goes. Nobody has seen the new id, so taking it back is safe.
  await store.set(newId, data, ttlSeconds)
  if (!(await replaceSession(store, oldId, data, ttlSeconds))) {
    await store.destroy(newId)
    return false
  }
  await store.destroy(oldId)
  return true
}
