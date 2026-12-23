import type { IngeniumApp } from '../app.ts'
import type { IngeniumContext } from '../context/context.ts'
import type { IngeniumHandler } from '../middleware/types.ts'
import type { Router } from '../router/router.ts'
import { generateOpenApi, type GenerateOpenApiOptions } from './generate.ts'
import type { OpenApiSpec } from './types.ts'

/** Shape of the app internals this module reads. */
interface AppInternals {
  router?: Router
  _routeDescriptorVersion?: number
}

/**
 * Build a route handler that serves the generated OpenAPI spec as JSON.
 *
 * The spec is generated lazily on the first request that hits this handler
 * and cached. The cache invalidates when a route is added anywhere in the
 * router tree or a descriptor changes, so live-registered routes are reflected
 * on the next request. Cached per app, because one handler can be registered
 * on several apps and must not serve one app's routes from another.
 *
 * @example
 * app.get('/openapi.json', ingenium.openapiHandler({
 *   info: { title: 'My API', version: '1.0.0' },
 * }))
 */
export function openapiHandler(opts: GenerateOpenApiOptions): IngeniumHandler {
  type Cache = { registrations: number; descriptorVer: number; spec: OpenApiSpec }
  const caches = new WeakMap<IngeniumApp, Cache>()

  return (ctx: IngeniumContext): void => {
    const app = resolveApp(ctx)
    if (!app) {
      ctx.json(
        { error: 'openapiHandler: no app on this context. Register it as a route on an IngeniumApp.' },
        500,
      )
      return
    }

    const internals = app as unknown as AppInternals
    const registrations = internals.router ? countRegistrations(internals.router) : 0
    // Bumped by `app.describe()` so descriptor edits invalidate the cache too.
    const descriptorVer = internals._routeDescriptorVersion ?? 0

    let cache = caches.get(app)
    if (
      cache === undefined
      || cache.registrations !== registrations
      || cache.descriptorVer !== descriptorVer
    ) {
      cache = { registrations, descriptorVer, spec: generateOpenApi(app, opts) }
      caches.set(app, cache)
    }
    ctx.json(cache.spec)
  }
}

/**
 * Pull the owning IngeniumApp off the context. `app.handle()` stashes a
 * reference under `ctx.state._ingeniumApp` for app-aware handlers like this
 * one; `ctx.state.app` is the fallback for contexts built by hand.
 */
function resolveApp(ctx: IngeniumContext): IngeniumApp | null {
  const fromState = (ctx.state as Record<string, unknown>)._ingeniumApp
    ?? (ctx.state as Record<string, unknown>).app
  return (fromState as IngeniumApp | undefined) ?? null
}

/**
 * Number of registrations in a router and everything mounted below it. A
 * journal only ever grows, so this sum works as a version number; the top
 * level's length alone misses routes added to an already mounted router.
 */
function countRegistrations(router: Router): number {
  let n = router.journal.length
  for (const entry of router.journal) {
    if (entry.kind === 'use-router') n += countRegistrations(entry.router)
  }
  return n
}
