import { describe, expect, it } from 'vitest'
import * as z4 from 'zod/v4'
import * as z3 from 'zod/v3'
import { ingenium } from '../src/index.ts'

// The `zod` peer range spans two majors whose schema classes, issue objects
// and error types differ. The other schema tests use hand-written fakes, which
// would keep passing if a real major changed shape, so these run the real thing.
describe.each([
  ['zod 3', z3.z.object({ name: z3.z.string().min(2), age: z3.z.coerce.number().int().default(1) })],
  ['zod 4', z4.z.object({ name: z4.z.string().min(2), age: z4.z.coerce.number().int().default(1) })],
] as const)('peer range: real %s schemas', (_label, schema) => {
  const build = () => {
    const app = ingenium()
    app.post('/body', async (ctx) => ({ got: await ctx.body.json(schema as never) }))
    return app
  }

  it('parses, coerces and applies defaults through ctx.body.json()', async () => {
    const app = build()
    const res = await app.inject({ method: 'POST', url: '/body', body: { name: 'Ada', age: '36' } })
    expect(res.status).toBe(200)
    expect(res.json()).toEqual({ got: { name: 'Ada', age: 36 } })
    const defaulted = await app.inject({ method: 'POST', url: '/body', body: { name: 'Ada' } })
    expect(defaulted.json()).toEqual({ got: { name: 'Ada', age: 1 } })
  })

  it('maps issues to the framework validation error with field paths', async () => {
    const res = await build().inject({ method: 'POST', url: '/body', body: { name: 'A', age: 'x' } })
    expect(res.status).toBe(422)
    const body = res.json() as { code: string; fields: Record<string, string> }
    expect(Object.keys(body.fields).sort()).toEqual(['age', 'name'])
  })
})
