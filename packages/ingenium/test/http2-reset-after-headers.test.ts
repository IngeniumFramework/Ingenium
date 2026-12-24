/**
 * A client that opens a request with HEADERS (no END_STREAM) and takes it back
 * with RST_STREAM(NO_ERROR) before the response is out. Node 20 and 22 mark such
 * a stream as closed but never destroy it when response data was waiting, so it
 * stayed "in progress" for good: its connection never idled out, and with the
 * stall guard disabled nothing else collected it either.
 */
import { afterEach, describe, expect, it } from 'vitest'
import { ingenium, Http2cAdapter } from '../src/index.ts'
import type { ListeningServer } from '../src/transport/types.ts'
import { H2, h2frame, H2_POST_HEADERS, H2_PREFACE, rawConnect, type RawClient } from './transport-helpers.ts'

const NO_ERROR = Buffer.alloc(4)
const END_HEADERS = 0x4

let server: ListeningServer | undefined
let client: RawClient | undefined
afterEach(async () => {
  client?.socket.destroy()
  await server?.close({ gracefulTimeoutMs: 20 })
  server = undefined
  client = undefined
})

/** Resolves `true` if the server closes the connection within `ms`. */
const closedWithin = (c: RawClient, ms: number): Promise<boolean> =>
  Promise.race([c.closed.then(() => true), new Promise<boolean>((r) => setTimeout(() => r(false), ms))])

describe('HTTP/2: stream reset with NO_ERROR before its response is out', () => {
  it.each([
    ['a body', 0],
    ['a body, stall guard on', 5_000],
  ])('does not keep the connection open for good (response with %s)', async (_name, responseStallTimeoutMs) => {
    let handled = 0
    const app = ingenium({
      transport: new Http2cAdapter({ sessionIdleTimeoutMs: 150, requestTimeoutMs: 300, responseStallTimeoutMs }),
    })
    app.post('/', () => {
      handled++
      return 'a response with a body'
    })
    server = await app.listen(0)
    client = await rawConnect(
      server.port,
      Buffer.concat([
        H2_PREFACE,
        h2frame(H2.SETTINGS, 0, 0, Buffer.alloc(0)),
        h2frame(H2.HEADERS, END_HEADERS, 1, H2_POST_HEADERS),
        h2frame(H2.RST_STREAM, 0, 1, NO_ERROR),
      ]),
    )
    // Once the stream is gone the connection has no request left and idles out.
    expect(await closedWithin(client, 4_000)).toBe(true)
    expect(handled).toBe(1)
  })
})
