// Notes API — bootstrap.
//
// Reading order: load config → open DB → build app (logger plugin, auth
// plugin, error boundary, mount routers) → listen → register signal handlers
// for a clean shutdown. The exported `buildApp()` is reused by the
// integration tests so they can spin up real HTTP servers on ephemeral ports.

import { pathToFileURL } from 'node:url'
import {
  gracefulShutdown,
  ingenium,
  IngeniumError,
  IngeniumNotFoundError,
  IngeniumUnauthorizedError,
  IngeniumValidationError,
  type IngeniumApp,
} from 'ingenium'
import { loadConfig, type AppConfig } from './config.ts'
import { openDatabase, type DB } from './db.ts'
import { authPlugin } from './auth.ts'
import { createLogger, loggerPlugin } from './logger.ts'
import { healthRouter } from './routes/health.ts'
import { usersRouter } from './routes/users.ts'
import { notesRouter } from './routes/notes.ts'
import type { Logger } from 'pino'

export interface BuildAppOptions {
  config: AppConfig
  db: DB
  logger: Logger
}

export async function buildApp(opts: BuildAppOptions): Promise<IngeniumApp> {
  const app = ingenium()

  await app.register(loggerPlugin, { logger: opts.logger })
  await app.register(authPlugin, { db: opts.db })

  // Centralized error boundary: distinguish framework errors so clients see
  // useful status codes, but never leak stack traces. Unknowns are logged
  // with full context and surfaced as a generic 500.
  app.onError((err, ctx) => {
    if (err instanceof IngeniumValidationError) {
      ctx.json({ error: err.message, code: err.code, fields: err.fields }, 422)
      return
    }
    if (err instanceof IngeniumUnauthorizedError) {
      ctx.json({ error: err.message, code: err.code }, 401)
      return
    }
    if (err instanceof IngeniumNotFoundError) {
      ctx.json({ error: err.message, code: err.code }, 404)
      return
    }
    // Other framework errors (400, 405, 413, ...): rethrow to the built-in
    // boundary, which honors their status and sets headers such as `Allow`.
    if (err instanceof IngeniumError) throw err
    // Truly unknown: log with context, return a generic message. `ctx.log` is
    // missing if the failure happened before decorators were applied.
    const log = ctx.log ?? opts.logger
    log.error({ err }, 'unhandled error')
    ctx.json({ error: 'Internal Server Error', code: 'INTERNAL_ERROR' }, 500)
  })

  app.use('/api/health', healthRouter(opts.db))
  app.use('/api/users', usersRouter(opts.db))
  app.use('/api/notes', notesRouter(opts.db))

  return app
}

/** Entry-point used by `npm run dev` / `npm start`. */
async function main(): Promise<void> {
  const config = loadConfig()
  const logger = createLogger({ level: config.LOG_LEVEL })
  const db = openDatabase(config.DATABASE_FILE)
  const app = await buildApp({ config, db, logger })

  const server = await app.listen(config.PORT)
  logger.info(
    { port: server.port, db: config.DATABASE_FILE },
    'notes-api listening',
  )

  // SIGINT/SIGTERM: stop accepting, let in-flight requests finish, and only then
  // close the database they are using.
  gracefulShutdown(server, {
    gracefulTimeoutMs: 5_000,
    logger: (msg) => logger.info(msg),
    onShutdown: () => {
      db.close()
    },
  })
}

// Cross-platform entry-point detection: compare the file URL of this module
// with the file URL of the script `node`/`tsx` was invoked with.
const isEntry =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href
if (isEntry) {
  main().catch((err) => {
    // eslint-disable-next-line no-console
    console.error('fatal:', err)
    process.exit(1)
  })
}
