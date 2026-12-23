import type { IngeniumMiddleware } from '../middleware/types.ts'
import { toProblemDetails } from './serialize.ts'
import { IngeniumHaltError } from '../errors.ts'
import { resetResponseForError } from '../response/entity-headers.ts'
import type {
  ProblemDetailsOptions,
  ResolvedProblemDetailsOptions,
} from './types.ts'

const PROBLEM_CONTENT_TYPE = 'application/problem+json; charset=utf-8'

/**
 * RFC 7807 Problem Details middleware. Wraps downstream handlers in a
 * try/catch and serializes any `IngeniumError` (or unknown error) as
 * `application/problem+json` instead of the framework's default
 * `{ error, code, fields? }` shape.
 *
 * Composition notes:
 * - This sits as a regular middleware in front of user handlers, NOT in
 *   place of `app.onError`. If `app.onError` is configured AND it re-throws
 *   (or the user handler throws past the onError), this middleware catches
 *   the error before it reaches the default boundary.
 * - Composes cleanly with other middleware (e.g. idempotency) — the
 *   try/catch is the only thing it does on the way out.
 *
 * @example
 *   app.use(ingenium.problemDetails({
 *     typeBaseUrl: 'https://api.example.com/errors/',
 *     includeStack: process.env.NODE_ENV !== 'production',
 *   }))
 */
export function problemDetailsMiddleware(opts: ProblemDetailsOptions = {}): IngeniumMiddleware {
  const resolved: ResolvedProblemDetailsOptions = {
    typeBaseUrl: opts.typeBaseUrl ?? 'about:blank',
    includeStack: opts.includeStack ?? false,
    instance: opts.instance ?? ((ctx) => ctx.path),
  }

  return async (ctx, next) => {
    try {
      await next()
    } catch (err) {
      // If something downstream already wrote a response (e.g. handler
      // partially wrote then threw), don't clobber it.
      // The same goes for a request that timed out: the 503 is on its way, and
      // swallowing the error here would tell outer middleware it succeeded.
      if (ctx._written || ctx._timedOut) throw err

      // `ctx.halt(204)` or `ctx.halt(302)` uses an error to stop early, but its
      // outcome is not a problem. The default boundary knows how to write it.
      if (err instanceof IngeniumHaltError && err.statusCode < 400) throw err

      // The handler may have described the response it was about to send
      // (content-length, encoding, `public` caching) before it threw. Those
      // headers would corrupt this body or let a cache keep the error.
      resetResponseForError(ctx)

      const problem = toProblemDetails(err, resolved, ctx)

      // Force the problem+json content-type even if a handler pre-set
      // application/json on the context.
      ctx.set('content-type', PROBLEM_CONTENT_TYPE)
      ctx._statusCode = problem.status
      ctx._body = { kind: 'string', data: JSON.stringify(problem) }
      ctx._written = true
    }
  }
}
