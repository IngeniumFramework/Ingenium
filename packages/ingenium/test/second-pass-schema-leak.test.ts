import { afterEach, describe, expect, it, vi } from 'vitest'

afterEach(() => {
  vi.unstubAllEnvs()
  vi.resetModules()
})

/**
 * What a `parse()` schema throws is its validation message. A TypeError is a
 * bug in the schema instead, and its text describes the server's code.
 */
describe('messages thrown by a plain parse() schema', () => {
  async function ask(env: string, thrown: Error): Promise<string> {
    vi.stubEnv('NODE_ENV', env)
    vi.resetModules()
    const { ingenium } = await import('../src/index.ts')
    const app = ingenium()
    app.get('/', (ctx) => ctx.query.parse({ parse: () => { throw thrown } }))
    const res = await app.inject({ url: '/?a=1' })
    expect(res.status).toBe(422)
    return res.json<{ fields: { _: string } }>().fields._
  }

  it('a validation message reaches the client in production', async () => {
    expect(await ask('production', new Error('email is required'))).toBe('email is required')
  })

  it('a TypeError does not', async () => {
    const bug = new TypeError("Cannot read properties of undefined (reading 'dsn')")
    expect(await ask('production', bug)).toBe('validation failed')
    expect(await ask('development', bug)).toContain('Cannot read properties')
  })
})
