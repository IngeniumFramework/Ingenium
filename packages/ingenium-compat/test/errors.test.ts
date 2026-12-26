/**
 * What an error passed to `next(err)` becomes on its way to `app.onError`.
 */
import { describe, expect, it } from 'vitest'
import { IngeniumContext, IngeniumError } from 'ingenium'
import { expressCompat } from '../src/index.ts'

/** The shape `http-errors` gives its errors. */
function httpError(status: number, message: string, extra: object = {}): Error {
  return Object.assign(new Error(message), { status, statusCode: status, expose: status < 500, ...extra })
}

async function thrownBy(err: unknown): Promise<unknown> {
  const run = expressCompat((_req, _res, next) => next(err))(new IngeniumContext(), async () => {})
  return Promise.resolve(run).then(
    () => undefined,
    (e: unknown) => e,
  )
}

describe('errors from Express middleware', () => {
  it('a 4xx that is marked safe to expose keeps its status and message', async () => {
    const out = (await thrownBy(httpError(413, 'request entity too large', { limit: 10, type: 'entity.too.large' }))) as IngeniumError
    expect(out).toBeInstanceOf(IngeniumError)
    expect([out.statusCode, out.code, out.message]).toEqual([413, 'PAYLOAD_TOO_LARGE', 'request entity too large'])
    expect(out).toMatchObject({ limit: 10, type: 'entity.too.large' })
  })

  it('a 5xx keeps its status but not its message', async () => {
    // connect-timeout: createError(503, 'Response timeout', { code: 'ETIMEDOUT' })
    const original = httpError(503, 'Response timeout on db-7.internal', { timeout: 5000 })
    const out = (await thrownBy(original)) as IngeniumError
    expect([out.statusCode, out.code, out.message]).toEqual([503, 'SERVICE_UNAVAILABLE', 'Service Unavailable'])
    expect(out.cause).toBe(original)
    expect(out).toMatchObject({ timeout: 5000 })
  })

  it('a 5xx that its author marked as safe to expose keeps its message', async () => {
    const out = (await thrownBy(httpError(503, 'back at 14:00', { expose: true }))) as IngeniumError
    expect([out.statusCode, out.message]).toEqual([503, 'back at 14:00'])
  })

  it('an error that only happens to carry a status is not passed on as ours', async () => {
    // A failed upstream call (`fetch`, axios) has `status` and no `expose`.
    const upstream = Object.assign(new Error('upstream said no'), { status: 503 })
    expect(await thrownBy(upstream)).toBe(upstream)
    const hidden = httpError(401, 'token for bob expired', { expose: false })
    expect(await thrownBy(hidden)).toBe(hidden)
    const plain500 = httpError(500, 'boom')
    expect(await thrownBy(plain500)).toBe(plain500)
  })
})

describe('what expressCompat refuses to wrap', () => {
  it('an error-handling middleware, which Express tells apart by its four parameters', () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const handler = ((_err: unknown, _req: unknown, _res: unknown, _next: unknown) => {}) as any
    expect(() => expressCompat(handler)).toThrow(/error-handling middleware.*app\.onError/)
  })

  it('an array of middleware, or anything else that is not a function', () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect(() => expressCompat([() => {}] as any)).toThrow(/got an array/)
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect(() => expressCompat(undefined as any)).toThrow(/got undefined/)
  })
})
