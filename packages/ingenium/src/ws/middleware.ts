/**
 * WebSocket registrar — the small piece of state that holds path → handler
 * mappings and knows how to wire `'upgrade'` on a Node `http.Server`.
 *
 * Design: the `ws` package is loaded via dynamic `import('ws')` so apps that
 * never use WebSockets pay no cost (no module load, no peer-dep requirement).
 * An app with WebSocket routes loads it when its server is attached, see
 * `./load.ts`.
 */

import type { Server as HttpServer, IncomingMessage } from 'node:http'
import type { Socket } from 'node:net'
import { IngeniumContext } from '../context/context.ts'
import type { HttpMethod } from '../router/types.ts'
import type { TrustProxy } from '../proxy/trust.ts'
import { ignoreError } from '../body/limit.ts'
import { applyRequestTarget, UNKNOWN_PEER } from '../transport/request-target.ts'
import { describeError, warnSafely } from '../util/warn.ts'
import { guardListeners } from './listeners.ts'
import { loadWs, type WsModule } from './load.ts'
import type {
  WebSocketHandler,
  WebSocketHandlerOptions,
  WebSocketOriginOption,
  WsRegistrar,
  WsRoute,
} from './types.ts'

/**
 * Read once at module load so V8 dead-code-eliminates the dev warning in
 * production builds (`if (false) { ... }`). See CLAUDE.md.
 */
const IS_DEV = process.env.NODE_ENV !== 'production'

/**
 * Default upgrade-handshake deadline. A client that opens the socket and stalls
 * (never finishing the handshake, or never sending a frame) would otherwise pin
 * the file descriptor forever — a slowloris-style DoS. We arm `socket.setTimeout`
 * before `handleUpgrade` and clear it the moment the handshake completes.
 */
const DEFAULT_HANDSHAKE_TIMEOUT_MS = 10_000

/** Construction-time options for the registrar. */
export interface WsRegistrarOptions {
  /** Carried in from the app so `ctx.ip` inside a WS handler honors trust-proxy. */
  trustProxy?: TrustProxy
  /** Carried in from the app so signed cookies can be verified inside a WS handler. */
  cookieSecrets?: readonly string[]
  /**
   * @internal Runs on every handler context before the handler does. Lets the
   * app stamp what `handle()` stamps on HTTP contexts (queues, app reference).
   */
  prepareContext?: (ctx: IngeniumContext) => void
  /** Upgrade-handshake deadline in ms. Default 10_000. `0` disables. */
  handshakeTimeoutMs?: number
  /** @internal Replaces the loader of the `ws` package, for tests. */
  loadWs?: () => Promise<WsModule>
}

/**
 * Attempt to detect whether `ws` is installed. Used by the test suite to
 * `describe.skipIf` the WS suite when the optional peer dep is missing.
 */
export async function peerHasWs(): Promise<boolean> {
  try {
    await import('ws')
    return true
  } catch {
    return false
  }
}

/**
 * Build a registrar bound to an app. The registrar is intentionally
 * decoupled from `IngeniumApp` — the app calls `add()` from `app.ws()`, and
 * `enableWebSockets()` (or the app's `listen()` integration) calls `attach()`
 * once the underlying `http.Server` is created.
 */
export function createWebSocketRegistrar(options: WsRegistrarOptions = {}): WsRegistrar {
  const trustProxy = options.trustProxy ?? false
  const cookieSecrets = options.cookieSecrets ?? []
  const handshakeTimeoutMs = options.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS
  const load = options.loadWs ?? loadWs
  const routes: Map<string, WsRoute> = new Map()
  let attachedServer: HttpServer | null = null
  // The `ws` `WebSocketServer` instance, lazy-initialized on first upgrade.
  // We use one server per registered path so per-handler options apply.
  const wssByPath: Map<string, unknown> = new Map()

  // Single shared upgrade listener — installed exactly once.
  let upgradeListener: ((req: IncomingMessage, socket: Socket, head: Buffer) => void) | null = null

  function add(path: string, handler: WebSocketHandler, routeOptions: WebSocketHandlerOptions = {}): void {
    if (routes.has(path)) {
      throw new Error(`ingenium.ws: path "${path}" already has a WebSocket handler`)
    }
    // `ws` compares message sizes against this, so NaN would mean "no limit".
    const { maxPayload } = routeOptions
    if (maxPayload !== undefined && (typeof maxPayload !== 'number' || !(maxPayload >= 0))) {
      throw new RangeError(
        `ingenium.ws: maxPayload must be a non-negative number, got ${String(maxPayload)}`,
      )
    }
    // WS handlers run OUTSIDE the middleware pipeline, so a route with no
    // `origin` policy is open to Cross-Site WebSocket Hijacking — a browser
    // attaches the victim's cookies to a cross-origin upgrade. Nudge the
    // developer to opt into an Origin check (or authenticate explicitly).
    if (IS_DEV && routeOptions.origin === undefined) {
      warnSafely(
        `ingenium.ws: WebSocket route "${path}" registered without an \`origin\` option. ` +
          'WS handlers run outside the middleware pipeline and the browser sends the ' +
          "user's cookies on cross-origin upgrades: restrict the Origin (e.g. " +
          '`{ origin: true }` for same-origin) or authenticate inside the handler to ' +
          'prevent Cross-Site WebSocket Hijacking (CSWSH).',
      )
    }
    routes.set(path, { path, handler, options: routeOptions })
    // A route added after listen(): see attach().
    if (attachedServer !== null) load().catch(ignoreError)
  }

  function attach(httpServer: HttpServer): void {
    if (attachedServer === httpServer) return // idempotent
    if (attachedServer !== null) {
      throw new Error('ingenium.ws: registrar already attached to a different http.Server')
    }
    attachedServer = httpServer
    // Before the server accepts connections, not during the first upgrade. Not
    // for an app without routes, which may leave upgrades to another library
    // and not have `ws` at all. A failure is reported by the loader.
    if (routes.size > 0) load().catch(ignoreError)

    upgradeListener = (req, socket, head) => {
      // Once 'upgrade' fires Node has let go of the socket, including its error
      // handler. Until `ws` takes over, a client that resets the connection
      // would raise an unhandled 'error' and crash the process.
      socket.on('error', ignoreError)

      // Slowloris defense: a client can open the TCP socket and stall the
      // handshake (including across the lazy `import('ws')` below), pinning the
      // FD indefinitely. We use an ABSOLUTE deadline, not `socket.setTimeout`
      // (an idle timer an active trickle of bytes would keep resetting): the
      // handshake must complete within `handshakeTimeoutMs` of the upgrade
      // arriving, full stop. Cleared the instant the handshake completes, and
      // on socket teardown so the timer can't outlive the socket.
      let onDeadline = (): void => {
        socket.destroy()
      }
      let handshakeTimer: ReturnType<typeof setTimeout> | null = null
      if (handshakeTimeoutMs > 0) {
        handshakeTimer = setTimeout(() => onDeadline(), handshakeTimeoutMs)
        // Don't keep the event loop alive solely for this guard.
        if (typeof handshakeTimer.unref === 'function') handshakeTimer.unref()
        socket.once('close', () => {
          if (handshakeTimer) clearTimeout(handshakeTimer)
        })
      }
      const clearHandshakeTimer = (): void => {
        if (handshakeTimer) {
          clearTimeout(handshakeTimer)
          handshakeTimer = null
        }
      }

      const ctx = buildMinimalContext(req, trustProxy, cookieSecrets)
      options.prepareContext?.(ctx)
      const route = routes.get(ctx.path)
      if (!route) {
        // Another integration (socket.io via `app.upgradeWith()`) may own this
        // path. Its listener sees the same event, so refusing here would break
        // it. If nobody has answered by the deadline, close the socket.
        if (httpServer.listenerCount('upgrade') > 1) {
          const writtenBefore = socket.bytesWritten
          onDeadline = () => {
            if (socket.bytesWritten === writtenBefore) socket.destroy()
          }
          return
        }
        refuseUpgrade(socket, 404, 'Not Found')
        return
      }

      void acceptUpgrade(route, req, socket, head, ctx, clearHandshakeTimer).catch((err: unknown) => {
        warnSafely(`ingenium.ws: upgrade for ${route.path} failed: ${describeError(err)}`)
        socket.destroy()
      })
    }

    httpServer.on('upgrade', upgradeListener)
  }

  async function acceptUpgrade(
    route: WsRoute,
    req: IncomingMessage,
    socket: Socket,
    head: Buffer,
    ctx: IngeniumContext,
    onHandshakeDone: () => void,
  ): Promise<void> {
    const server = attachedServer

    // CSWSH defense: enforce the Origin policy BEFORE `handleUpgrade`, so a
    // rejected cross-origin request never completes the handshake. We reply
    // with a real `403` handshake response (not a bare destroy) so the
    // browser surfaces the rejection rather than a generic socket error.
    if (
      route.options.origin !== undefined &&
      !(await isOriginAllowed(route.options.origin, req.headers.origin, req, route.path))
    ) {
      refuseUpgrade(socket, 403, 'Forbidden')
      return
    }

    // Normally loaded long ago, by attach(). Without `ws` there is nothing to
    // answer with; the loader has said why.
    let wsModule: WsModule
    try {
      wsModule = await load()
    } catch {
      socket.destroy()
      return
    }

    // The client may have left, or the server may have been closed, while we
    // were waiting. Completing the handshake after close() would leave a socket
    // open that nothing tracks any more.
    if (socket.destroyed) return
    if (server === null || attachedServer !== server) {
      refuseUpgrade(socket, 503, 'Service Unavailable')
      return
    }

    let wss = wssByPath.get(route.path) as
      | InstanceType<typeof import('ws').WebSocketServer>
      | undefined
    if (!wss) {
      wss = new wsModule.WebSocketServer({
        noServer: true,
        // `ws` defaults maxPayload to 100 MiB/frame when undefined: a
        // single hostile peer can pin that much memory per message. Cap at
        // a conservative 1 MiB unless the route explicitly opts into more.
        maxPayload: route.options.maxPayload ?? 1024 * 1024,
        perMessageDeflate: route.options.perMessageDeflate ?? false,
      })
      wssByPath.set(route.path, wss)
    }

    wss.handleUpgrade(req, socket, head, (ws) => {
      // Handshake is done: disarm the deadline so a long-lived connection
      // isn't torn down mid-session. (The handler owns liveness from here.)
      onHandshakeDone()
      // `ws` reports malformed frames, oversized messages and resets as an
      // 'error' on the socket, all of them under the client's control. Without
      // this listener a handler that forgot its own lets any client crash the
      // process with a few bytes. `ws` closes the connection by itself, and a
      // handler's own 'error' listener still fires.
      ws.on('error', ignoreError)
      let failed = false
      const fail = (what: string, err: unknown): void => {
        // Once per connection. Frames that arrive before the close is through
        // still reach a listener that throws on each of them, and how much a
        // client can make the server log must not be up to the client.
        if (!failed) warnSafely(`ingenium.ws: handler for ${route.path} ${what}: ${describeError(err)}`)
        failed = true
        try { ws.close(1011, 'handler error') } catch { /* socket may already be dead */ }
      }
      // Before the handler runs, so that the listeners it adds are covered.
      guardListeners(ws, fail)
      try {
        const ret = route.handler(ws, ctx)
        if (ret && typeof (ret as Promise<unknown>).then === 'function') {
          ;(ret as Promise<unknown>).then(undefined, (err: unknown) => fail('rejected', err))
        }
      } catch (err) {
        fail('threw', err)
      }
    })
  }

  function detach(httpServer: HttpServer): void {
    if (attachedServer !== httpServer) return
    // Detach the upgrade listener so a re-listen on the same server doesn't
    // double-up handlers.
    if (upgradeListener) httpServer.off('upgrade', upgradeListener)
    upgradeListener = null
    attachedServer = null
  }

  async function close(opts?: { gracefulTimeoutMs?: number }): Promise<void> {
    if (attachedServer) detach(attachedServer)

    const servers = [...wssByPath.values()] as InstanceType<typeof import('ws').WebSocketServer>[]
    wssByPath.clear()
    const terminateAll = (): void => {
      for (const server of servers) {
        for (const client of server.clients) {
          try { client.terminate() } catch { /* ignore */ }
        }
      }
    }

    // `ws.WebSocketServer.close(cb)` fires once all clients have disconnected;
    // we await each in parallel.
    const closed = Promise.all(
      servers.map((server) => new Promise<void>((resolve) => server.close(() => resolve()))),
    )

    const timeoutMs = opts?.gracefulTimeoutMs
    if (typeof timeoutMs !== 'number' || !(timeoutMs > 0)) {
      terminateAll()
      await closed
      return
    }
    // 1001 "going away" lets clients tell a deploy from a network failure and
    // reconnect accordingly; terminating looks like a crash (code 1006).
    for (const server of servers) {
      for (const client of server.clients) {
        try { client.close(1001, 'server shutting down') } catch { /* ignore */ }
      }
    }
    const timer = setTimeout(terminateAll, Math.min(timeoutMs, 2 ** 31 - 1))
    await closed
    clearTimeout(timer)
  }

  return { add, attach, detach, close }
}

/** Reject an upgrade with a real HTTP response, then drop the connection. */
function refuseUpgrade(socket: Socket, status: number, reason: string): void {
  if (socket.destroyed) return
  // `end` with a callback, not `write` followed by `destroy`: destroying right
  // away can discard the response before it is flushed.
  socket.end(
    `HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`,
    () => socket.destroy(),
  )
}

/**
 * Decide whether an upgrade Origin passes the configured policy. Centralized
 * so the listener stays readable and the boolean/string/array/function arms
 * are tested in one place.
 *
 * `true` means same host: the `Origin` URL's host (incl. port) must match the
 * request `Host` header. The scheme is not compared, on purpose: see
 * {@link WebSocketOriginOption}. A missing `Origin` (non-browser clients never
 * send one) is rejected under `true` because we cannot prove same-origin —
 * browser-facing sockets are the threat model here; trusted backend clients
 * should use an explicit allowlist or a custom verifier instead.
 */
async function isOriginAllowed(
  policy: WebSocketOriginOption,
  origin: string | undefined,
  req: IncomingMessage,
  path: string,
): Promise<boolean> {
  if (typeof policy === 'function') {
    try {
      // Exactly `true`, after awaiting. An async verifier returns a Promise,
      // which is truthy, so a plain truthiness check let every origin in.
      return (await policy(origin, req)) === true
    } catch (err) {
      warnSafely(`ingenium.ws: origin verifier for ${path} failed: ${describeError(err)}`)
      return false
    }
  }

  if (policy === false) return true // explicitly disabled — allow all
  if (policy === true) {
    if (origin === undefined) return false
    let originHost: string
    try {
      originHost = new URL(origin).host
    } catch {
      return false // malformed Origin header
    }
    // Host names are case-insensitive; `URL` already lowercased the origin's.
    return originHost === req.headers.host?.toLowerCase()
  }

  // string | string[] — exact allowlist match against the raw Origin header.
  if (origin === undefined) return false
  return Array.isArray(policy) ? policy.includes(origin) : policy === origin
}

/**
 * Build a minimal `IngeniumContext` for a WebSocket handler. We don't run the
 * full request pipeline (no middleware, no decorators) because the upgrade
 * has already taken place — the handler owns the socket from here.
 */
function buildMinimalContext(
  req: IncomingMessage,
  trustProxy: TrustProxy,
  cookieSecrets: readonly string[],
): IngeniumContext {
  const ctx = new IngeniumContext()
  ctx.method = (req.method ?? 'GET') as HttpMethod
  ctx.headers = req.headers
  const authority = applyRequestTarget(ctx, req.url ?? '/')
  if (authority !== undefined) ctx.headers.host = authority
  // Surface the real peer address and the app's trust-proxy config so a handler
  // that authorizes on `ctx.ip` resolves it the same way the HTTP path does.
  // Without this, `ctx.ip` would return the pool default and ignore XFF policy.
  const socket = req.socket as (Socket & { encrypted?: boolean }) | null
  ctx.remoteAddress = socket?.remoteAddress ?? UNKNOWN_PEER
  ctx.baseProtocol = socket?.encrypted ? 'https' : 'http'
  ctx._trustProxy = trustProxy
  ctx._cookieSecrets = cookieSecrets
  return ctx
}
