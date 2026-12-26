/**
 * Property: whenever a route handler (or the catch-all that stands in for a
 * static file server) answers a request, every middleware registered on a
 * prefix of that request ran first.
 *
 * Three ways into the app, because each has let a request slip past before:
 * `app.inject()`, the HTTP/1 request line, and the HTTP/2 `:path` header.
 * See `guard-oracle.ts` for what "a prefix of that request" means here.
 */
import { genGuardCase, checkGuardCase, showGuardCase, shrinkGuardCase, type GuardCase } from './guard-property.ts'
import type { TransportName } from './guard-oracle.ts'
import { fuzzSuite, property, type FuzzProperty } from './harness.ts'

function guardProperty(
  transport: TransportName,
  label: string,
  opts: { seed: number; iterations: number; requests: number; weight: number },
): FuzzProperty {
  return property<GuardCase>({
    name: `guards run before handlers over ${label}`,
    seed: opts.seed,
    iterations: opts.iterations,
    weight: opts.weight,
    generate: (rng) => genGuardCase(rng, transport, opts.requests),
    check: (c, stats) => checkGuardCase(c, stats),
    shrink: shrinkGuardCase,
    show: showGuardCase,
  })
}

fuzzSuite('packages/ingenium/test/fuzz/guard.fuzz.test.ts', 'fuzz: prefix middleware cannot be bypassed', [
  // In-process requests cost microseconds, so the short run sends most of its
  // cases this way. The wire transports get fewer, but through the real
  // parsers, and in a long run the same share of the time.
  guardProperty('inject', 'inject', { seed: 0x1a2b0000, iterations: 1500, requests: 12, weight: 1 }),
  guardProperty('http1', 'HTTP/1', { seed: 0x1a2c0000, iterations: 120, requests: 25, weight: 1 }),
  guardProperty('http2', 'HTTP/2', { seed: 0x1a2d0000, iterations: 120, requests: 25, weight: 1 }),
])
