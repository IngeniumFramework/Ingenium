// The same middlewares over a real socket, with bytes a client library would
// refuse to send. Every request must get a response that is not a 5xx.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { connect } from 'node:net'
import { ingenium, sessionMiddleware } from '../src/index.ts'
import type { ListeningServer } from '../src/transport/types.ts'

let root: string
let server: ListeningServer

function raw(request: string): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    let text = ''
    const socket = connect(server.port, '127.0.0.1', () => socket.write(request, 'latin1'))
    socket.setTimeout(3_000, () => { socket.destroy(); reject(new Error('no response')) })
    socket.on('data', (d) => { text += d.toString('latin1') })
    socket.on('error', reject)
    socket.on('close', () => resolve({ status: Number(text.slice(9, 12)), text }))
  })
}
const request = (method: string, target: string, headers: string[] = []): string =>
  [`${method} ${target} HTTP/1.1`, 'Host: x', 'Connection: close', ...headers, '', ''].join('\r\n')

beforeAll(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'ingenium-wire-'))
  fs.writeFileSync(path.join(root, 'a.txt'), '0123456789')
  const app = ingenium({ trustProxy: 'loopback' })
  app.use(ingenium.problemDetails())
  app.use(ingenium.cors({ origin: /^https:\/\/ok\.example$/g, credentials: true }))
  app.use(sessionMiddleware({ secret: 's' }))
  app.use(ingenium.csrf({ secret: 'c' }))
  app.use(ingenium.idempotency())
  app.use(ingenium.rateLimit({ max: 100_000 }))
  app.use(ingenium.static(root))
  app.get('/ip', (ctx) => ({ ip: ctx.ip, protocol: ctx.protocol, hostname: ctx.hostname }))
  app.get('/format', (ctx) => ctx.format({ json: () => ({ a: 1 }), html: () => 'h' }))
  app.post('/pay', () => ({ ok: true }))
  server = await app.listen(0, '127.0.0.1')
})
afterAll(async () => {
  await server.close()
  fs.rmSync(root, { recursive: true, force: true })
})

describe('security: hostile requests over the wire', () => {
  const big = (s: string, n: number): string => s.repeat(n)
  it.each<[string, string]>([
    ['NUL in a static path', request('GET', '/%00')],
    ['bad percent escape', request('GET', '/%E0%A4%A')],
    ['fractional range', request('GET', '/a.txt', ['Range: bytes=0.5-3'])],
    ['huge range', request('GET', '/a.txt', [`Range: bytes=${big('9', 4_000)}-`])],
    ['many ranges', request('GET', '/a.txt', [`Range: bytes=${big('0-1,', 2_000)}0-1`])],
    ['nonsense dates', request('GET', '/a.txt', ['If-Modified-Since: \xff', 'If-Range: \xff', 'Range: bytes=0-1'])],
    ['unterminated etag list', request('GET', '/a.txt', [`If-None-Match: ${big('"', 8_001)}`])],
    ['forged csrf token', request('POST', '/pay', [`Cookie: ingenium.csrf=a.${big('%C3%A9', 43)}`, `X-CSRF-Token: a.${big('\xe9', 43)}`])],
    ['forged session cookie', request('GET', '/ip', [`Cookie: ingenium.sid=${big('%C3%A9', 43)}.${big('%C3%A9', 43)}`])],
    ['broken cookie header', request('GET', '/ip', ['Cookie: =;;=%;ingenium.sid=%;__proto__=1;constructor=2'])],
    ['long idempotency key', request('POST', '/pay', [`Idempotency-Key: ${big('k', 9_000)}`, 'Authorization: x'])],
    ['garbage forwarding headers', request('GET', '/ip', [`X-Forwarded-For: ${big(',', 5_000)}`, 'X-Forwarded-Proto: ,', 'X-Forwarded-Host: ,', 'Forwarded: for="[::'])],
    ['long Accept', request('GET', '/format', [`Accept: ${big('a/b;q=0.1,', 1_300)}*/*`])],
    ['null origin', request('OPTIONS', '/pay', ['Origin: null', 'Access-Control-Request-Method: POST'])],
  ])('%s', async (_name, bytes) => {
    const { status } = await raw(bytes)
    expect(status).toBeGreaterThanOrEqual(200)
    expect(status).toBeLessThan(500)
  })

  it('the forwarded chain is resolved from the trusted socket', async () => {
    const { text } = await raw(request('GET', '/ip', [
      'X-Forwarded-For: 6.6.6.6, 198.51.100.7:4000', 'X-Forwarded-Proto: http, https', 'X-Forwarded-Host: evil, app.example',
    ]))
    expect(text).toContain('{"ip":"198.51.100.7","protocol":"https","hostname":"app.example"}')
  })
})
