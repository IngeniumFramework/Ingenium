/**
 * WebSocket adapter for Ingenium (optional `ws` peer dependency).
 *
 * # Usage
 * ```ts
 * import { ingenium, enableWebSockets } from 'ingenium'
 *
 * const app = ingenium()
 * enableWebSockets(app)
 * app.ws('/echo', (sock) => {
 *   sock.on('message', (m) => sock.send(m))
 * })
 * await app.listen(3000)
 * ```
 *
 * # Why a monkey-patch?
 * `enableWebSockets(app)` augments the app instance with `app.ws()` and
 * hooks into the app's `NodeAdapter` so the registrar gets attached to the
 * underlying `http.Server` just before it is bound. We chose this over extending `IngeniumApp` to
 * avoid pulling `./ws/middleware.ts` into the core import graph (which would
 * create a soft dep on `ws` types from every `app.ts` consumer). This is a
 * known pattern in WS-extending frameworks (e.g. `express-ws`).
 *
 * The trade-off: TypeScript can't statically see `app.ws` until
 * `enableWebSockets(app)` has been called on that variable; its assertion
 * signature then adds the methods. See {@link WebSocketMethods}.
 */

import type { IngeniumApp } from '../app.ts'
import { NodeAdapter } from '../transport/node.ts'
import type { ListeningServer, Transport } from '../transport/types.ts'
import type { TrustProxy } from '../proxy/trust.ts'
import { warnSafely } from '../util/warn.ts'
import { createWebSocketRegistrar, peerHasWs } from './middleware.ts'
import type {
  WebSocketHandler,
  WebSocketHandlerOptions,
  WsIntegrator,
  WsRegistrar,
} from './types.ts'

export type {
  WebSocketHandler,
  WebSocketHandlerOptions,
  WebSocketOriginOption,
  WebSocketOriginVerifier,
  WsIntegrator,
  WsRegistrar,
  WebSocket,
} from './types.ts'
export { createWebSocketRegistrar, peerHasWs } from './middleware.ts'

/**
 * The methods `enableWebSockets()` adds to an app.
 *
 * Typed through an assertion signature instead of a `declare module`
 * augmentation of the app class. The augmentation named a source file
 * (`'../app.ts'`), which does not exist in the bundled `.d.ts`, so with the
 * published package `app.ws(...)` worked at runtime but failed to compile.
 *
 * To pass a WebSocket-enabled app around, type it as {@link WebSocketApp}.
 */
export interface WebSocketMethods {
  /** Register a WebSocket handler for an exact path. */
  ws(path: string, handler: WebSocketHandler, options?: WebSocketHandlerOptions): WebSocketApp
  /** Hand the underlying `http.Server` to another integration, e.g. socket.io. */
  upgradeWith(integrator: WsIntegrator): WebSocketApp
}

/** An app that `enableWebSockets()` has been called on. */
export type WebSocketApp = IngeniumApp & WebSocketMethods

/** Per-app state attached by `enableWebSockets`. Internal. */
interface WsAppState {
  registrar: WsRegistrar
  integrators: WsIntegrator[]
  enabled: true
}

const APP_STATE: WeakMap<IngeniumApp, WsAppState> = new WeakMap()

/** Options for `enableWebSockets`. Reserved for future use. */
export interface EnableWebSocketsOptions {
  /**
   * When `true`, probes for the `ws` peer dependency right away and prints a
   * warning if it is missing. Default: `false`: an app with `app.ws()` routes
   * finds out when it starts listening, an app without them never needs `ws`.
   */
  warnOnMissingPeer?: boolean
}

/**
 * Augment a `IngeniumApp` with WebSocket support. Idempotent — calling more than
 * once on the same app is a no-op.
 */
export function enableWebSockets(
  app: IngeniumApp,
  opts: EnableWebSocketsOptions = {},
): asserts app is WebSocketApp {
  if (APP_STATE.has(app)) return

  // Thread app config into the registrar so a WS handler sees the same `ctx` an
  // HTTP handler would: `ctx.ip` resolves XFF, signed cookies verify, and
  // `ctx.queue(name)` finds the app's queues. The two underscore fields are
  // TypeScript-private (not hidden at runtime); bracket-access them.
  const { _trustProxy: trustProxy = false, _cookieSecrets: cookieSecrets = [] } =
    app as unknown as { _trustProxy?: TrustProxy; _cookieSecrets?: readonly string[] }
  const registrar = createWebSocketRegistrar({
    trustProxy,
    cookieSecrets,
    prepareContext: (ctx) => {
      ctx._queues = app.queues
      ctx.state._ingeniumApp = app
    },
  })
  const state: WsAppState = { registrar, integrators: [], enabled: true }
  APP_STATE.set(app, state)

  if (opts.warnOnMissingPeer) {
    void peerHasWs().then((ok) => {
      if (!ok) {
        warnSafely(
          'ingenium: enableWebSockets() called but `ws` is not installed. ' +
            'Install it with `npm install ws`.',
        )
      }
    })
  }

  const methods: WebSocketMethods = {
    ws(path, handler, options) {
      registrar.add(path, handler, options)
      return app as WebSocketApp
    },
    upgradeWith(integrator) {
      state.integrators.push(integrator)
      return app as WebSocketApp
    },
  }
  Object.assign(app, methods)

  // Reach the underlying `http.Server` through the app's own transport. We do
  // this via bracket-access because `IngeniumApp#transport` is `private`
  // (TypeScript-only: `private` doesn't actually hide the field at runtime).
  // `instanceof` rather than the class name: a minified bundle renames the
  // class, and the check then silently disabled WebSockets. Subclasses keep
  // working too, because the transport is hooked into instead of replaced.
  const { transport } = app as unknown as { transport: Transport }
  if (transport instanceof NodeAdapter) {
    transport._onServerReady((httpServer) => {
      registrar.attach(httpServer)
      for (const integrator of state.integrators) integrator(httpServer)
      // A failed bind (port in use) must leave the app able to listen again.
      return () => registrar.detach(httpServer)
    })
  } else {
    warnSafely(
      'ingenium.ws: a custom Transport is in use — WebSockets will only be wired ' +
        'if you call `app.upgradeWith((httpServer) => registrar.attach(httpServer))` from your transport.',
    )
  }

  // Wrap close() of the eventual ListeningServer so open WebSockets are closed
  // too: otherwise `server.close()` waits on them forever.
  const originalListen = app.listen.bind(app)
  ;(app as unknown as { listen: IngeniumApp['listen'] }).listen = async function (
    port: number,
    host?: string,
  ): Promise<ListeningServer> {
    const server = await (host === undefined ? originalListen(port) : originalListen(port, host))
    return {
      ...server,
      // In parallel, so both share one deadline and the port stops accepting
      // connections right away instead of after the last WebSocket is gone.
      close: async (closeOpts) => {
        await Promise.all([registrar.close(closeOpts), server.close(closeOpts)])
      },
    }
  }
}

// Re-export the WS-aware Node transport for advanced users who want to
// construct it manually (e.g. when wiring a custom Transport stack).
export { WsNodeAdapter } from './ws-node-adapter.ts'
