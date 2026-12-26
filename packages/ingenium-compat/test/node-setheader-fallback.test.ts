/**
 * `cookie-session` writes its cookie through Node's own
 * `OutgoingMessage.prototype.setHeader`, which the shim supports by leaning on
 * how Node stores headers. On a Node version that stores them differently the
 * support has to switch itself off completely: warn, and leave everything else
 * working.
 */
import http from 'node:http'
import { syncBuiltinESMExports } from 'node:module'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { boot, send } from './harness.ts'

const RealOutgoingMessage = http.OutgoingMessage

afterEach(() => {
  http.OutgoingMessage = RealOutgoingMessage
  syncBuiltinESMExports()
  vi.restoreAllMocks()
  vi.resetModules()
})

/** Stand-ins for a Node release that changed how `OutgoingMessage` keeps its headers. */
function fakeNode(variant: 'flat' | 'map' | 'renamed'): void {
  const store = Symbol(variant === 'renamed' ? 'kHeaders' : 'kOutHeaders')
  class OutgoingMessage {
    [key: symbol]: unknown
    constructor() {
      this[store] = null
    }
    setHeader(name: string, value: unknown): this {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      let headers = this[store] as any
      if (headers === null) this[store] = headers = variant === 'map' ? new Map() : Object.create(null)
      if (variant === 'map') headers.set(name.toLowerCase(), [name, value])
      else if (variant === 'flat') headers[name.toLowerCase()] = value // no [name, value] pair any more
      else headers[name.toLowerCase()] = [name, value]
      return this
    }
  }
  http.OutgoingMessage = OutgoingMessage as unknown as typeof http.OutgoingMessage
  syncBuiltinESMExports()
}

/** Load the shim as a process on that Node would, and collect its warnings. */
async function load(): Promise<{ expressCompat: typeof import('../src/index.ts').expressCompat; warnings: string[] }> {
  const warnings: string[] = []
  vi.spyOn(process, 'emitWarning').mockImplementation(((message: string, options: { type?: string }) => {
    if (options?.type === 'IngeniumCompatWarning') warnings.push(message)
  }) as typeof process.emitWarning)
  vi.resetModules()
  const { expressCompat } = await import('../src/index.ts')
  return { expressCompat, warnings }
}

/** What the `cookies` package does: around `res`, and any failure swallowed by its caller. */
const cookiesStyle = (_req: unknown, res: unknown, next: () => void): void => {
  try {
    http.OutgoingMessage.prototype.setHeader.call(res as http.OutgoingMessage, 'Set-Cookie', ['cs=1; path=/', 'cs.sig=abc; path=/'])
  } catch {
    // cookie-session logs this with `debug` and goes on.
  }
  next()
}

describe('Node-internal header storage the shim does not recognise', () => {
  it.each(['flat', 'map', 'renamed'] as const)('%s: warns at load and leaves ordinary cookies working', async (variant) => {
    fakeNode(variant)
    const { expressCompat, warnings } = await load()
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toContain('cookie-session')

    const port = await boot((app) => {
      app.use(expressCompat(cookiesStyle))
      app.use(expressCompat((_req, res, next) => (res.setHeader('x-ok', 'yes'), next())))
      app.get('/', (ctx) => {
        ctx.set('set-cookie', 'native=1')
        return { ok: true }
      })
    })
    const reply = await send(port, '/')
    // Not a 500 with a cookie value for a header name, which is what a
    // half-installed hook produced.
    expect([reply.status, reply.headers['set-cookie'], reply.headers['x-ok']]).toEqual([200, ['native=1'], 'yes'])
    expect(JSON.parse(reply.body.toString())).toEqual({ ok: true })
  })

  it('on this Node there is no warning, and the header arrives', async () => {
    const { expressCompat, warnings } = await load()
    expect(warnings).toEqual([])
    const port = await boot((app) => {
      app.use(expressCompat(cookiesStyle))
      app.get('/', () => 'ok')
    })
    expect((await send(port, '/')).headers['set-cookie']).toEqual(['cs=1; path=/', 'cs.sig=abc; path=/'])
  })
})
