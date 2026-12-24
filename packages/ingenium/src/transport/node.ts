import { createServer, type Server as HttpServer } from 'node:http'
import { bindServer, releaseKeepAlive } from './bind.ts'
import { createNodeListeners } from './node-http.ts'
import { resolveStallTimeout } from './stall.ts'
import type { ListeningServer, Transport, TransportHooks } from './types.ts'

/**
 * Called with the `http.Server` before it is bound, so an integration can
 * attach `'upgrade'` listeners before any client can connect. May return a
 * function that undoes the attachment; it runs if the bind fails.
 */
export type OnServerReady = (httpServer: HttpServer) => void | (() => void)

/** Options for {@link NodeAdapter}. */
export interface NodeAdapterOptions {
  /**
   * Disconnect a client that has stopped reading its response for this long
   * (ms). Default 120_000. `0` disables. Only counts while data of that response
   * is waiting to be sent, so slow handlers, quiet event streams and idle
   * keep-alive connections are unaffected. A slow client is fine as long as it
   * takes 64 KB per timeout, which is also why bodies larger than that are
   * written in pieces of 64 KB.
   */
  responseStallTimeoutMs?: number
}

/**
 * Node.js `node:http` transport. Owns a single `http.Server`; on each
 * request, populates a pooled `IngeniumContext` directly from the
 * `IncomingMessage` (no WinterCG translation), awaits dispatch, then writes
 * the context's response state to the `ServerResponse`.
 *
 * Slow-client protection is Node's own: 60 s to send the headers
 * (`headersTimeout`) and 300 s to send the whole request (`requestTimeout`).
 * Node has nothing for a client that stops reading, see
 * {@link NodeAdapterOptions.responseStallTimeoutMs}.
 */
export class NodeAdapter implements Transport {
  private hooks: TransportHooks | null = null
  private readonly serverReadyCallbacks: OnServerReady[] = []
  private readonly stallTimeoutMs: number

  constructor(options: NodeAdapterOptions = {}) {
    this.stallTimeoutMs = resolveStallTimeout(options.responseStallTimeoutMs)
  }

  attach(hooks: TransportHooks): void {
    this.hooks = hooks
  }

  /** @internal Used by `enableWebSockets()` to reach the underlying server. */
  _onServerReady(callback: OnServerReady): void {
    this.serverReadyCallbacks.push(callback)
  }

  async listen(port: number, host = '127.0.0.1'): Promise<ListeningServer> {
    if (!this.hooks) throw new Error(`${this.constructor.name}.listen() called before attach()`)
    const { onRequest, onCheckContinue } = createNodeListeners(this.hooks, this.stallTimeoutMs)

    const options: Parameters<typeof createServer>[0] & {
      shouldUpgradeCallback?: (this: HttpServer, req: { headers: { upgrade?: string } }) => boolean
    } = {}
    if (this.serverReadyCallbacks.length > 0) {
      // curl and Java's HttpClient offer `Upgrade: h2c` on ordinary requests.
      // With an 'upgrade' listener installed Node would divert those away from
      // the router. Supported since Node 24.9; older versions ignore the option.
      options.shouldUpgradeCallback = function (req) {
        return this.listenerCount('upgrade') > 0 && req.headers.upgrade?.toLowerCase() !== 'h2c'
      }
    }
    const server = createServer(options, onRequest)
    server.on('checkContinue', onCheckContinue)

    const undo = this.serverReadyCallbacks.map((callback) => callback(server))
    try {
      return await bindServer(server, port, host, () => releaseKeepAlive(server))
    } catch (err) {
      for (const fn of undo) fn?.()
      throw err
    }
  }
}
