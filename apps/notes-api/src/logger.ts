// Pino logger + a Ingenium plugin that decorates every ctx with a
// per-request child logger and emits structured request/response lines via
// the framework's lifecycle hooks.

import { randomUUID } from 'node:crypto'
import { pino, type LevelWithSilent, type Logger } from 'pino'
import type { IngeniumPlugin } from 'ingenium'

declare module 'ingenium' {
  interface IngeniumContext {
    /** Per-request child logger. Includes `reqId`, `method`, `path`. */
    log: Logger
    /** Wall-clock start time (ms since epoch) — used to compute response latency. */
    startedAt: number
  }
}

export interface LoggerPluginOpts {
  level: LevelWithSilent
  /** Set false in tests to silence output without changing log structure. */
  enabled?: boolean
}

/** Build a base pino instance. Kept separate so tests can inject a silent one. */
export function createLogger(opts: LoggerPluginOpts): Logger {
  return pino({
    level: opts.enabled === false ? 'silent' : opts.level,
    base: null, // drop default pid/hostname noise
    timestamp: pino.stdTimeFunctions.isoTime,
  })
}

export const loggerPlugin: IngeniumPlugin<{ logger: Logger }> = (app, opts) => {
  const root = opts.logger

  // Eager: cheap, every request reads `reqId` for downstream correlation.
  app.decorateRequest('startedAt', () => Date.now())
  app.decorateRequest('log', (ctx) =>
    root.child({ reqId: randomUUID(), method: ctx.method, path: ctx.path }),
  )

  // onRequest runs BEFORE decorators are applied, so `ctx.log` does not exist
  // here yet: log through the root logger.
  app.hooks.onRequest((ctx) => {
    root.debug({ method: ctx.method, path: ctx.path }, 'request received')
  })

  app.hooks.onResponse((ctx) => {
    // `_statusCode` is technically @internal in IngeniumContext but it's the only
    // way today to observe the resolved response status from a hook. Adding
    // a public `ctx.statusCode` getter would let us drop this cast.
    const status = (ctx as unknown as { _statusCode: number })._statusCode
    ctx.log.info({ status, durMs: Date.now() - ctx.startedAt }, 'request completed')
  })

  // onResponse only fires on success. This is its counterpart for requests that
  // ended in the error boundary (401, 404, 422, 500, ...).
  app.hooks.onError((err, ctx) => {
    const log = ctx.log ?? root
    const { name, code } = err as { name?: string; code?: string }
    log.info({ err: name, code, durMs: Date.now() - ctx.startedAt }, 'request failed')
  })
}
