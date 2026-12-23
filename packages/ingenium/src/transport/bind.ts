import type { Server as HttpServer, ServerResponse } from 'node:http'
import type { Server as NetServer, Socket } from 'node:net'
import { MAX_TIMER_MS } from '../util/timers.ts'
import { warnSafely } from '../util/warn.ts'
import type { CloseOptions, ListeningServer } from './types.ts'

const KEEP_ALIVE_SWEEP_MS = 50

/**
 * Make the open HTTP/1 connections of a closing server end after their current
 * response.
 *
 * `server.close()` only closes connections that are idle at that moment. One
 * that was busy stayed open for the keep-alive timeout, and a client that kept
 * sending requests on it held up shutdown until the forced close, which then
 * cut off a request in progress.
 */
export function releaseKeepAlive(server: HttpServer): void {
  // For requests that still arrive on open connections.
  server.prependListener('request', (_req, res: ServerResponse) => {
    res.shouldKeepAlive = false
  })
  // For the ones already running, whose headers may have been sent.
  const sweep = setInterval(() => server.closeIdleConnections(), KEEP_ALIVE_SWEEP_MS)
  sweep.unref()
  server.once('close', () => clearInterval(sweep))
}

/**
 * Bind a server and wrap it in a {@link ListeningServer}. Shared by every
 * Node-family adapter so shutdown behaves the same on each of them.
 *
 * `onClosing` runs as soon as `close()` is called, for protocols whose idle
 * connections have to be told to go away.
 */
export function bindServer(
  server: NetServer,
  port: number,
  host: string,
  onClosing?: () => void,
): Promise<ListeningServer> {
  // Track every open socket so close() can force-kill what `server.close()`
  // alone would wait on forever (slow handlers, idle or upgraded connections).
  const sockets = new Set<Socket>()
  const track = (socket: Socket): void => {
    // Resolve the peer address while the connection is certainly alive; the
    // socket caches it. After a reset the lookup returns nothing.
    void socket.remoteAddress
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
  }
  server.on('connection', track)
  // TLS servers hand requests the TLSSocket, not the raw one tracked above.
  server.on('secureConnection', track)

  return new Promise<ListeningServer>((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, host, () => {
      server.off('error', reject)
      // A bound server emits 'error' for failed accepts, for example EMFILE
      // when a flood of connections uses up the file descriptors. Unhandled,
      // that kills the process at the moment it should be shedding load. One
      // warning per code, so the flood does not fill the logs as well.
      const reported = new Set<string>()
      server.on('error', (err: NodeJS.ErrnoException) => {
        const code = err.code ?? err.name
        if (reported.has(code)) return
        reported.add(code)
        warnSafely(`ingenium: server error: ${err.message}`)
      })

      const addr = server.address()
      if (!addr || typeof addr === 'string') {
        reject(new Error('Failed to determine bound address'))
        return
      }
      resolve({
        port: addr.port,
        host: addr.address,
        close: (opts?: CloseOptions) =>
          new Promise<void>((res, rej) => {
            let timer: NodeJS.Timeout | null = null

            server.close((err) => {
              if (timer) clearTimeout(timer)
              if (err) rej(err)
              else res()
            })
            onClosing?.()

            const timeoutMs = opts?.gracefulTimeoutMs
            if (typeof timeoutMs === 'number' && Number.isFinite(timeoutMs)) {
              timer = setTimeout(() => {
                // server.close()'s callback fires once these are gone.
                for (const socket of sockets) socket.destroy()
              }, Math.min(Math.max(0, timeoutMs), MAX_TIMER_MS))
              // Don't keep the event loop alive just for the force-close timer.
              timer.unref()
            }
          }),
      })
    })
  })
}
