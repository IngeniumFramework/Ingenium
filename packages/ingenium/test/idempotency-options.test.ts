import { describe, it, expect } from 'vitest'
import { ingenium } from '../src/index.ts'
import type { IdempotencyOptions } from '../src/idempotency/types.ts'

// `methods: ['post']` never matched `ctx.method` ('POST'), and `header: ''`
// never named a header: both switched the middleware off without a word.
describe('idempotency: options that would switch it off', () => {
  const runsFor = async (opts: unknown, headerName = 'idempotency-key'): Promise<number> => {
    const app = ingenium()
    let runs = 0
    app.use(ingenium.idempotency(opts as IdempotencyOptions))
    app.post('/p', () => ({ n: ++runs }))
    for (let i = 0; i < 2; i++) {
      await app.inject({ method: 'POST', url: '/p', headers: { authorization: 'Bearer t', [headerName]: 'k' } })
    }
    return runs
  }

  it.each([[['post']], [['Post', 'delete']], [[' post ']]])('methods %j are matched whatever their case', async (methods) => {
    expect(await runsFor({ methods })).toBe(1)
  })

  it('a header name is matched whatever its case and padding', async () => {
    expect(await runsFor({ header: ' X-Request-Key ' }, 'x-request-key')).toBe(1)
  })

  it.each([
    ['header', ''],
    ['header', '   '],
    ['header', 5],
    ['header', 'bad name'],
    ['header', 'x:y'],
    ['methods', []],
    ['methods', 'POST'],
    ['methods', ['']],
    ['methods', [5]],
    ['methods', ['POST', null]],
  ])('%s: %j throws a TypeError', (name, value) => {
    expect(() => ingenium.idempotency({ [name]: value } as unknown as IdempotencyOptions)).toThrow(TypeError)
    expect(() => ingenium.idempotency({ [name]: value } as unknown as IdempotencyOptions)).toThrow(new RegExp(`idempotency: \`?${name}`))
  })

  it('the defaults still apply when the options are left out', async () => {
    expect(await runsFor({})).toBe(1)
    expect(await runsFor({ header: undefined, methods: undefined })).toBe(1)
  })
})
