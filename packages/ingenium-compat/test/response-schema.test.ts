/**
 * A route's response schema and an Express handler behind `expressCompat`.
 * `ctx.json()` drops what the schema does not declare and refuses what does
 * not match. `res.json()` has to do the same, or wrapping a handler is a way
 * around the schema.
 */
import { setTimeout as sleep } from 'node:timers/promises'
import { describe, expect, it } from 'vitest'
import { expressCompat, type ExpressMiddleware } from '../src/index.ts'
import { boot, send } from './harness.ts'

/** A Standard Schema for `{ id: number, name: string }` that keeps only those two. */
const User = {
  '~standard': {
    version: 1 as const,
    vendor: 'test',
    validate(value: unknown) {
      const v = value as { id?: unknown; name?: unknown } | null
      if (v === null || typeof v !== 'object' || typeof v.id !== 'number' || typeof v.name !== 'string') {
        return { issues: [{ message: 'not a user', path: [] }] }
      }
      return { value: { id: v.id, name: v.name } }
    },
  },
}
const row = { id: 1, name: 'ada', passwordHash: '$2b$SECRET' }
const handler = (mw: ExpressMiddleware): never => expressCompat(mw) as never
const json = (reply: { body: Buffer }): unknown => JSON.parse(reply.body.toString())

describe('a response schema on a route with a wrapped Express handler', () => {
  const app = (): Promise<number> =>
    boot((a) => {
      a.get('/native', { response: User }, (ctx) => ctx.json(row))
      a.get('/json', { response: User }, handler((_req, res) => res.json(row)))
      a.get('/send', { response: User }, handler((_req, res) => res.send(row)))
      a.get('/created', { response: { 201: User } }, handler((_req, res) => res.status(201).json(row)))
      a.get('/native-bad', { response: User }, (ctx) => ctx.json({ nope: true }))
      a.get('/json-bad', { response: User }, handler((_req, res) => res.json({ nope: true, passwordHash: 'x' })))
      a.get(
        '/json-bad-later',
        { response: User },
        // From a callback, where a throw would reach nobody.
        handler((_req, res) => void setTimeout(() => res.json({ nope: true, passwordHash: 'x' }), 5)),
      )
      a.get('/no-schema', handler((_req, res) => res.json(row)))
    })

  it('res.json() and res.send(object) are filtered like ctx.json()', async () => {
    const port = await app()
    const native = await send(port, '/native')
    expect(json(native)).toEqual({ id: 1, name: 'ada' })
    for (const path of ['/json', '/send']) {
      const reply = await send(port, path)
      expect([reply.status, reply.headers['content-type'], json(reply)]).toEqual([200, native.headers['content-type'], { id: 1, name: 'ada' }])
    }
    const created = await send(port, '/created')
    expect([created.status, json(created)]).toEqual([201, { id: 1, name: 'ada' }])
  })

  it('a body that does not match is a 500, and none of it is sent', async () => {
    const port = await app()
    const native = await send(port, '/native-bad')
    expect([native.status, json(native)]).toMatchObject([500, { code: 'RESPONSE_VALIDATION_FAILED' }])
    for (const path of ['/json-bad', '/json-bad-later']) {
      const reply = await send(port, path)
      expect([reply.status, json(reply)]).toEqual([native.status, json(native)])
      expect(reply.body.toString()).not.toContain('passwordHash')
    }
    await sleep(20)
    expect((await send(port, '/native')).status).toBe(200)
  })

  it('a route without a schema sends what the handler gave it', async () => {
    expect(json(await send(await app(), '/no-schema'))).toEqual(row)
  })
})
