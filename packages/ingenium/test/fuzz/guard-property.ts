/**
 * The guard property as one checkable case: an app, a transport, and the
 * requests to send. Shared by the fuzz run and by the regression cases, so a
 * regression is judged by exactly the code that would have found it.
 */
import { Http2cAdapter } from '../../src/transport/http2.ts'
import type { ListeningServer } from '../../src/transport/types.ts'
import type { AppSpec } from './app-model.ts'
import { buildApp, flatten, showSpec, type TraceEvent } from './app-model.ts'
import { genApp, genRequest, shrinkApp, shrinkRequest } from './generate.ts'
import { judge, type FuzzRequest, type GuardViolation, type Outcome, type TransportName } from './guard-oracle.ts'
import type { Stats, Violation } from './harness.ts'
import type { Rng } from './prng.ts'
import { Http2Client, RawHttp1Client, type WireClient } from './wire.ts'

export interface GuardCase {
  transport: TransportName
  spec: AppSpec
  requests: FuzzRequest[]
}

/** What one request did, for callers that want to assert more than "no violation". */
export interface Observation {
  outcome: Outcome
  trace: TraceEvent[]
}

export function genGuardCase(rng: Rng, transport: TransportName, requests: number): GuardCase {
  const spec = genApp(rng)
  const list: FuzzRequest[] = []
  for (let i = 0; i < requests; i++) list.push(genRequest(rng, spec))
  return { transport, spec, requests: list }
}

/**
 * Build the app, send every request in turn, judge each trace.
 *
 * Requests go one at a time on purpose: the trace belongs to the request in
 * flight, and a failure has to replay identically.
 */
export async function checkGuardCase(
  c: GuardCase,
  stats: Stats,
  observe?: (index: number, seen: Observation) => void,
): Promise<GuardViolation | null> {
  const flat = flatten(c.spec)
  const built = buildApp(c.spec, c.transport === 'http2' ? { transport: new Http2cAdapter() } : {})
  let server: ListeningServer | null = null
  let client: WireClient | null = null
  if (c.transport !== 'inject') {
    server = await built.app.listen(0, '127.0.0.1')
    client = c.transport === 'http1' ? new RawHttp1Client(server.port) : new Http2Client(server.port)
  }
  try {
    for (let i = 0; i < c.requests.length; i++) {
      const request = c.requests[i] as FuzzRequest
      built.trace.length = 0
      let outcome: Outcome
      if (client !== null) {
        outcome = await client.send(request)
      } else {
        // The cast: inject is typed for real methods, and the point is to send others.
        const res = await built.app.inject({ method: request.method as 'GET', url: request.target })
        outcome = { status: res.status }
      }
      stats.requests++
      observe?.(i, { outcome, trace: [...built.trace] })
      const violation = judge(flat, request, c.transport, outcome, built.trace, i)
      if (violation !== null) return violation
    }
    return null
  } finally {
    await client?.close()
    await server?.close({ gracefulTimeoutMs: 100 })
  }
}

export function showGuardCase(c: GuardCase): string {
  const requests = c.requests.map(
    (r) => `${r.method} ${JSON.stringify(r.target)}` + (r.scheme === undefined ? '' : `  (:scheme ${r.scheme})`),
  )
  return [
    showSpec(c.spec) || '(no registrations)',
    '',
    `${c.requests.length === 1 ? 'request' : 'requests'} over ${c.transport}:`,
    ...requests.map((r) => '  ' + r),
  ].join('\n')
}

/** First the one request that failed, then a smaller app, then a plainer request. */
export function* shrinkGuardCase(c: GuardCase, violation: Violation): Iterable<GuardCase> {
  if (c.requests.length > 1) {
    const at = (violation as Partial<GuardViolation>).at
    if (at !== undefined && at < c.requests.length) yield { ...c, requests: [c.requests[at] as FuzzRequest] }
    return
  }
  for (const spec of shrinkApp(c.spec)) yield { ...c, spec }
  const request = c.requests[0]
  if (request === undefined) return
  for (const smaller of shrinkRequest(request)) yield { ...c, requests: [smaller] }
}
