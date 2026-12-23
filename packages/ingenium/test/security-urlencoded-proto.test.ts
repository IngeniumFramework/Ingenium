import { describe, expect, it } from 'vitest'
import { ingenium } from '../src/index.ts'

describe('security: urlencoded() result has no inherited keys', () => {
  it('keeps __proto__ as plain data and exposes nothing from Object.prototype', async () => {
    const app = ingenium()
    let form: Record<string, string> = {}
    app.post('/', async (ctx) => {
      form = await ctx.body.urlencoded()
      return 'ok'
    })
    await app.inject({ method: 'POST', url: '/', body: '__proto__=x&a=1' })
    expect(Object.keys(form)).toEqual(['__proto__', 'a'])
    expect(form.constructor).toBeUndefined()
    expect(form.toString).toBeUndefined()
  })
})
