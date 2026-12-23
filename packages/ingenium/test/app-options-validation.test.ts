/** Bad limits used to be accepted and to switch the protection off silently. */
import { describe, it, expect } from 'vitest'
import { IngeniumApp, type IngeniumAppOptions } from '../src/app.ts'

describe('IngeniumApp option validation', () => {
  const bad: IngeniumAppOptions[] = [
    { requestTimeoutMs: NaN },
    { requestTimeoutMs: 0 },
    { requestTimeoutMs: -1 },
    { requestTimeoutMs: '5000' as unknown as number },
    { maxRequestBytes: NaN },
    { maxRequestBytes: -1 },
    { maxRequestBytes: '1mb' as unknown as number },
    { poolSize: NaN },
    { poolSize: -1 },
    { queueDrainTimeoutMs: NaN },
    { queueDrainTimeoutMs: -5 },
  ]
  for (const options of bad) {
    const [name, value] = Object.entries(options)[0]!
    it(`rejects ${name}: ${JSON.stringify(value) ?? value} (${String(value)})`, () => {
      expect(() => new IngeniumApp(options)).toThrow(new RegExp(`${name} must be`))
    })
  }

  it('rejects empty cookie secrets, which would sign with an empty key', () => {
    for (const cookieSecrets of ['', ['good', ''], [undefined as unknown as string]]) {
      expect(() => new IngeniumApp({ cookieSecrets })).toThrow(/cookieSecrets/)
    }
  })

  it('rejects a malformed trustProxy at construction', () => {
    for (const trustProxy of [NaN, 1.5, -1, '10.0.0.0/33', ['nonsense']]) {
      expect(() => new IngeniumApp({ trustProxy })).toThrow(/trustProxy/)
    }
    expect(() => new IngeniumApp({ trustProxy: ['loopback', '10.0.0.0/8'] })).not.toThrow()
  })

  it('accepts the documented extremes', async () => {
    const app = new IngeniumApp({ requestTimeoutMs: Infinity, maxRequestBytes: Infinity, poolSize: 0 })
    app.get('/', async () => { await new Promise((r) => setTimeout(r, 5)); return 'ok' })
    expect((await app.inject({ url: '/' })).body).toBe('ok')
    // Above setTimeout's range, which would otherwise fire after 1 ms.
    const long = new IngeniumApp({ requestTimeoutMs: 1e12 })
    long.get('/', async () => { await new Promise((r) => setTimeout(r, 5)); return 'ok' })
    expect((await long.inject({ url: '/' })).body).toBe('ok')
  })
})
