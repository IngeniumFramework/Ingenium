/**
 * The known bypasses, replayed on every run. See `regression-cases.ts`.
 *
 * Each case must pass the guard property, and where the request is known to
 * get through it must also be seen to reach its route with the guard in front:
 * a case that the parser started to refuse would otherwise pass for nothing.
 */
import { describe, expect, it } from 'vitest'
import { IngeniumApp } from '../../src/app.ts'
import type { TraceEvent } from './app-model.ts'
import type { TransportName } from './guard-oracle.ts'
import { checkGuardCase, showGuardCase, type GuardCase } from './guard-property.ts'
import { REGRESSIONS } from './regression-cases.ts'

const TRANSPORTS: [TransportName, string][] = [
  ['inject', 'inject'],
  ['http1', 'HTTP/1'],
  ['http2', 'HTTP/2'],
]

describe('fuzz regressions: known prefix middleware bypasses', () => {
  for (const regression of REGRESSIONS) {
    for (const [transport, label] of TRANSPORTS) {
      it(`${regression.name}, over ${label}`, async () => {
        const c: GuardCase = { transport, spec: regression.spec, requests: [regression.request] }
        let trace: TraceEvent[] = []
        const violation = await checkGuardCase(c, { cases: 0, requests: 0, counters: {} }, (_index, seen) => {
          trace = seen.trace
        })
        const context = `${showGuardCase(c)}\n\nclosed by: ${regression.fixed}`
        if (violation !== null) expect.fail(`${violation.message}\n\n${context}`)

        if (!regression.reaches.includes(transport)) return
        const order = trace.map((e) => (e.kind === 'guard' ? `guard${e.id}` : e.kind === 'route' ? `route${e.id}` : 'fallback'))
        expect(order, context).toEqual([`guard${regression.guard}`, `route${regression.route}`])
      })
    }
  }
})

/**
 * Found while building these tests and left as it is. `it.fails` passes for
 * as long as the gap exists and fails the day it is closed, which is the
 * moment to move the case into `regression-cases.ts`.
 */
describe('fuzz findings: known gaps', () => {
  function tracedApp(): { app: IngeniumApp; ran: string[] } {
    const app = new IngeniumApp()
    const ran: string[] = []
    // A prefix literal with an escaped slash is ONE segment, `a/b`. Only the
    // router's reading of a request can contain such a segment.
    app.use('/a%2Fb/:id([^/]+)', async (_ctx, next) => {
      ran.push('guard')
      await next()
    })
    app.get('/a%2Fb/*', (ctx) => {
      ran.push(`route ${String(ctx.params['wildcard'])}`)
      return 'ok'
    })
    return { app, ran }
  }

  it('control: the guard covers /a%2Fb/x', async () => {
    const { app, ran } = tracedApp()
    await app.inject({ url: '/a%2Fb/x' })
    expect(ran).toEqual(['guard', 'route x'])
  })

  // In the router's reading the second segment is `/x`, which `[^/]+` refuses.
  // The readings that would split it off cannot match the literal `a/b`. So the
  // guard is skipped, and the handler gets `/x`: for `path.join(root, value)`
  // the same file as `x`. It takes an escaped slash in a middleware prefix to
  // get here, so this is a gap in "any spelling", not a hole in a plain setup.
  it.fails('a wildcard value that starts with an escaped slash, behind a prefix literal with one', async () => {
    const { app, ran } = tracedApp()
    await app.inject({ url: '/a%2Fb/%2Fx' })
    expect(ran).toEqual(['guard', 'route /x'])
  })
})
