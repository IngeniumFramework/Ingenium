/**
 * Graceful shutdown helper. Wires POSIX signal handlers to drain a
 * {@link ListeningServer}, run a user cleanup hook, then exit.
 *
 * Most production deployments (Kubernetes, systemd, PM2, ECS, Fly, …) send
 * SIGTERM when they want a process to stop. By default Node simply dies on
 * SIGTERM, which kills in-flight requests and leaves keep-alive sockets
 * dangling. Calling {@link gracefulShutdown} after `app.listen()` opts the
 * process into a clean drain instead.
 */

import { describeError } from '../util/warn.ts'
import type { ListeningServer } from './types.ts'

/** Options for {@link gracefulShutdown}. */
export interface ShutdownOptions {
  /**
   * Maximum time (ms) to wait for sockets to drain before they are forcibly
   * destroyed. Defaults to `10_000` (10s) — matches Kubernetes' default
   * `terminationGracePeriodSeconds` headroom.
   */
  gracefulTimeoutMs?: number

  /**
   * Signals to listen for. Defaults to `['SIGTERM', 'SIGINT']`.
   */
  signals?: NodeJS.Signals[]

  /**
   * User cleanup hook: runs AFTER the server has stopped accepting
   * connections and in-flight requests have finished (or were force-closed at
   * `gracefulTimeoutMs`), but BEFORE the process exits. Use for closing DB
   * pools, flushing logs, etc. It has to come last: requests that are still
   * running need the database. Runs even if closing the server failed.
   * Awaited; throwing exits with code 1.
   */
  onShutdown?: () => void | Promise<void>

  /** Logger used to announce shutdown lifecycle events. Defaults to `console.log`. */
  logger?: (msg: string) => void
}

/**
 * Wire signal handlers that gracefully shut down `server` on SIGTERM/SIGINT
 * (or whichever signals you pass). Returns an unsubscribe function that
 * removes the listeners — mostly useful for tests.
 *
 * @example
 *   const server = await app.listen(3000)
 *   gracefulShutdown(server, { onShutdown: async () => db.close() })
 */
export function gracefulShutdown(
  server: ListeningServer,
  opts: ShutdownOptions = {},
): () => void {
  const gracefulTimeoutMs = opts.gracefulTimeoutMs ?? 10_000
  const signals: NodeJS.Signals[] = opts.signals ?? ['SIGTERM', 'SIGINT']
  const log = opts.logger ?? ((msg: string) => console.log(msg))

  let shuttingDown = false

  const handler = (signal: NodeJS.Signals): void => {
    if (shuttingDown) {
      // Second signal during an in-progress drain → bail immediately.
      log(`ingenium: received ${signal} during shutdown — forcing exit`)
      process.exit(1)
      return
    }
    shuttingDown = true
    log(`ingenium: received ${signal}, shutting down (timeout ${gracefulTimeoutMs}ms)`)

    void (async () => {
      let failed = false
      const attempt = async (step: () => void | Promise<void>): Promise<void> => {
        try {
          await step()
        } catch (err) {
          failed = true
          log(`ingenium: shutdown failed: ${describeError(err)}`)
        }
      }
      await attempt(() => server.close({ gracefulTimeoutMs }))
      if (opts.onShutdown) await attempt(opts.onShutdown)
      if (!failed) log('ingenium: shutdown complete')
      process.exit(failed ? 1 : 0)
    })()
  }

  for (const signal of signals) process.on(signal, handler)

  return (): void => {
    for (const signal of signals) process.off(signal, handler)
  }
}
