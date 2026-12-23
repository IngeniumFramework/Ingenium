import { describe, it, expect, vi, afterEach } from 'vitest'
import { ingenium } from '../src/index.ts'
import type { CorsOptions } from '../src/cors/types.ts'

function probe(opts: CorsOptions) {
  const app = ingenium()
  app.use(ingenium.cors(opts))
  app.get('/', () => 'ok')
  return async (origin?: string) => (await app.inject({ url: '/', headers: origin ? { origin } : {} })).headers
}
const APP = 'https://app.example.com'
afterEach(() => { vi.restoreAllMocks() })

describe('security: cors RegExp origins', () => {
  it.each([/^https:\/\/app\.example\.com$/g, /https:\/\/app\.example\.com/y])(
    '%s answers the same way every time',
    async (origin) => {
      const send = probe({ origin })
      for (let i = 0; i < 4; i++) expect((await send(APP))['access-control-allow-origin']).toBe(APP)
    },
  )

  it('a sticky pattern stays anchored at the start', async () => {
    const send = probe({ origin: /https:\/\/app/y })
    expect((await send('xhttps://app'))['access-control-allow-origin']).toBeUndefined()
  })

  it('leaves the caller\'s own RegExp untouched', async () => {
    const mine = /^https:\/\/app\.example\.com$/g
    mine.lastIndex = 3
    await probe({ origin: mine })(APP)
    expect(mine.lastIndex).toBe(3)
  })

  it('a loose pattern does not grant the opaque "null" origin', async () => {
    expect((await probe({ origin: /.*/ })('null'))['access-control-allow-origin']).toBeUndefined()
    expect((await probe({ origin: ['null'] })('null'))['access-control-allow-origin']).toBe('null')
  })

  it('warns about an unanchored pattern only', () => {
    const warn = vi.spyOn(process, 'emitWarning').mockImplementation(() => {})
    ingenium.cors({ origin: /^https:\/\/app\.example\.com$/ })
    expect(warn).not.toHaveBeenCalled()
    ingenium.cors({ origin: /example\.com/ })
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('not anchored'), {
      code: 'INGENIUM_CORS_UNANCHORED_ORIGIN',
    })
  })
})

describe('cors caching', () => {
  it('sends Vary: Origin even to a request without an Origin', async () => {
    for (const origin of [APP, [APP], /^x$/, true] as CorsOptions['origin'][]) {
      expect((await probe({ origin: origin! })()).vary).toBe('Origin')
    }
    expect((await probe({ origin: '*' })()).vary).toBeUndefined()
  })

  it('rejects a maxAge that is not a number of seconds', () => {
    for (const maxAge of [NaN, Infinity, -5]) expect(() => ingenium.cors({ maxAge })).toThrow(RangeError)
    expect(() => ingenium.cors({ maxAge: -1 })).not.toThrow() // documented "do not cache"
  })
})
