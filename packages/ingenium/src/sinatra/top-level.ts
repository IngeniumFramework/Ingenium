/**
 * Sinatra-style top-level shorthand.
 *
 * Lets users skip the app object entirely:
 *
 * ```ts
 * import { get, post, listen } from 'ingenium'
 *
 * get('/', () => 'hi')
 * get('/users/:id', (ctx) => ({ id: ctx.params.id }))
 * post('/echo', async (ctx) => ctx.body.json())
 *
 * await listen(3000)
 * ```
 *
 * All exported verbs route to a lazy singleton `IngeniumApp` created on first
 * call. The instance is retained for the lifetime of the process; tests can
 * call `_resetDefaultApp()` to drop it (this throws in production).
 */

import { IngeniumApp, type IngeniumErrorHandler, type RouteOptions } from '../app.ts'
import type { IngeniumHandler, IngeniumMiddleware } from '../middleware/types.ts'
import { Router } from '../router/router.ts'
import type { HttpMethod, VerbParams } from '../router/types.ts'
import type { ListeningServer } from '../transport/types.ts'

let _defaultApp: IngeniumApp | null = null

/**
 * Get the lazy default app. Created on first call, retained for the
 * lifetime of the process (or until `_resetDefaultApp()` is invoked).
 *
 * The same instance is returned on every subsequent call, so all
 * top-level verb functions and `listen()` operate on a single coherent
 * registration journal.
 */
export function defaultApp(): IngeniumApp {
  if (!_defaultApp) _defaultApp = new IngeniumApp()
  return _defaultApp
}

/**
 * Reset the default app — for tests only. The next call to any top-level
 * function will lazily create a fresh `IngeniumApp`. Throws when
 * `NODE_ENV === 'production'` so accidental production calls are loud.
 */
export function _resetDefaultApp(): void {
  if (process.env.NODE_ENV === 'production') {
    throw new Error('_resetDefaultApp is a test-only API')
  }
  _defaultApp = null
}

// ───── HTTP verb shorthand ──────────────────────────────────────────────────
//
// Signatures mirror `IngeniumApp.get/post/...` exactly, leading options object
// and inline middleware included. Forwarding only two arguments would register
// `get('/x', requireAuth, handler)` with `requireAuth` as the handler.

type RestArgs<P extends string> = [...IngeniumMiddleware[], IngeniumHandler<VerbParams<P>>]

function register(method: HttpMethod, path: string, args: unknown[]): IngeniumApp {
  const app = defaultApp()
  return (app.method as (m: HttpMethod, p: string, ...a: unknown[]) => IngeniumApp).call(
    app,
    method,
    path,
    ...args,
  )
}

export function get<P extends string>(path: P, handler: IngeniumHandler<VerbParams<P>>): IngeniumApp
export function get<P extends string>(
  path: P,
  optsOrFirst: RouteOptions | IngeniumMiddleware,
  ...rest: RestArgs<P>
): IngeniumApp
export function get(path: string, ...args: unknown[]): IngeniumApp {
  return register('GET', path, args)
}

export function post<P extends string>(path: P, handler: IngeniumHandler<VerbParams<P>>): IngeniumApp
export function post<P extends string>(
  path: P,
  optsOrFirst: RouteOptions | IngeniumMiddleware,
  ...rest: RestArgs<P>
): IngeniumApp
export function post(path: string, ...args: unknown[]): IngeniumApp {
  return register('POST', path, args)
}

export function put<P extends string>(path: P, handler: IngeniumHandler<VerbParams<P>>): IngeniumApp
export function put<P extends string>(
  path: P,
  optsOrFirst: RouteOptions | IngeniumMiddleware,
  ...rest: RestArgs<P>
): IngeniumApp
export function put(path: string, ...args: unknown[]): IngeniumApp {
  return register('PUT', path, args)
}

export function patch<P extends string>(path: P, handler: IngeniumHandler<VerbParams<P>>): IngeniumApp
export function patch<P extends string>(
  path: P,
  optsOrFirst: RouteOptions | IngeniumMiddleware,
  ...rest: RestArgs<P>
): IngeniumApp
export function patch(path: string, ...args: unknown[]): IngeniumApp {
  return register('PATCH', path, args)
}

/**
 * Default-app shorthand for `app.delete(path, handler)`.
 * Exported as `del` because `delete` is a reserved word in JavaScript and
 * cannot be used as a top-level identifier. `index.ts` re-exports this as
 * `{ del as delete }` so the public name is `delete`.
 */
export function del<P extends string>(path: P, handler: IngeniumHandler<VerbParams<P>>): IngeniumApp
export function del<P extends string>(
  path: P,
  optsOrFirst: RouteOptions | IngeniumMiddleware,
  ...rest: RestArgs<P>
): IngeniumApp
export function del(path: string, ...args: unknown[]): IngeniumApp {
  return register('DELETE', path, args)
}

export function head<P extends string>(path: P, handler: IngeniumHandler<VerbParams<P>>): IngeniumApp
export function head<P extends string>(
  path: P,
  optsOrFirst: RouteOptions | IngeniumMiddleware,
  ...rest: RestArgs<P>
): IngeniumApp
export function head(path: string, ...args: unknown[]): IngeniumApp {
  return register('HEAD', path, args)
}

export function options<P extends string>(path: P, handler: IngeniumHandler<VerbParams<P>>): IngeniumApp
export function options<P extends string>(
  path: P,
  optsOrFirst: RouteOptions | IngeniumMiddleware,
  ...rest: RestArgs<P>
): IngeniumApp
export function options(path: string, ...args: unknown[]): IngeniumApp {
  return register('OPTIONS', path, args)
}

// ───── use / onError / listen ───────────────────────────────────────────────

/**
 * Mount middleware on the default app. Same overload set as `app.use`:
 *   - `use(mw)` — global
 *   - `use(prefix, mw | Router)` — prefix-scoped
 */
export function use(mw: IngeniumMiddleware): IngeniumApp
export function use(prefix: string, mw: IngeniumMiddleware | Router): IngeniumApp
export function use(
  arg1: string | IngeniumMiddleware,
  arg2?: IngeniumMiddleware | Router,
): IngeniumApp {
  const app = defaultApp()
  if (typeof arg1 === 'string') {
    return app.use(arg1, arg2 as IngeniumMiddleware | Router)
  }
  return app.use(arg1)
}

/** Default-app shorthand for `app.onError(handler)`. */
export function onError(handler: IngeniumErrorHandler): IngeniumApp {
  return defaultApp().onError(handler)
}

/**
 * Bind the default app to a port. Returns a `ListeningServer` whose
 * `.close()` shuts down the underlying transport. Pass `0` for an
 * ephemeral port (useful in tests).
 */
export function listen(port: number, host?: string): Promise<ListeningServer> {
  return host !== undefined ? defaultApp().listen(port, host) : defaultApp().listen(port)
}

// ───── Sinatra-style filter shorthand ───────────────────────────────────────
//
// Mirrors `IngeniumApp.before/after` overloads exactly.

export function before(handler: IngeniumMiddleware): IngeniumApp
export function before(pattern: string, handler: IngeniumMiddleware): IngeniumApp
export function before(
  arg1: string | IngeniumMiddleware,
  arg2?: IngeniumMiddleware,
): IngeniumApp {
  const app = defaultApp()
  if (typeof arg1 === 'string') return app.before(arg1, arg2 as IngeniumMiddleware)
  return app.before(arg1)
}

export function after(handler: IngeniumMiddleware): IngeniumApp
export function after(pattern: string, handler: IngeniumMiddleware): IngeniumApp
export function after(
  arg1: string | IngeniumMiddleware,
  arg2?: IngeniumMiddleware,
): IngeniumApp {
  const app = defaultApp()
  if (typeof arg1 === 'string') return app.after(arg1, arg2 as IngeniumMiddleware)
  return app.after(arg1)
}
