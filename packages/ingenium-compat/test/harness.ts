import { request } from 'node:http'
import type { IncomingHttpHeaders, IncomingMessage } from 'node:http'
import { IngeniumApp, NodeAdapter } from 'ingenium'
import { afterEach } from 'vitest'

const open: Array<{ close(opts?: { gracefulTimeoutMs?: number }): Promise<void> }> = []

afterEach(async () => {
  for (const s of open.splice(0)) await s.close({ gracefulTimeoutMs: 50 })
})

/** Start `configure`d app on a real socket. Closed after each test. */
export async function boot(
  configure: (app: IngeniumApp) => void,
  opts: Partial<ConstructorParameters<typeof IngeniumApp>[0]> = {},
): Promise<number> {
  const app = new IngeniumApp({ transport: new NodeAdapter(), ...opts })
  configure(app)
  const server = await app.listen(0, '127.0.0.1')
  open.push(server)
  return server.port
}

export interface Reply {
  status: number
  headers: IncomingHttpHeaders
  body: Buffer
  /** False when the connection was cut before the response was complete. */
  complete: boolean
}

export interface SendOptions {
  method?: string
  headers?: Record<string, string>
  body?: string | Buffer
  /** Take over the response instead of collecting it. */
  onResponse?: (res: IncomingMessage) => void
}

/** One request on its own connection, with no automatic decompression. */
export function send(port: number, path: string, opts: SendOptions = {}): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = request(
      { host: '127.0.0.1', port, path, method: opts.method ?? 'GET', headers: opts.headers ?? {}, agent: false },
      (res) => {
        if (opts.onResponse) {
          opts.onResponse(res)
          return
        }
        const chunks: Buffer[] = []
        res.on('data', (c: Buffer) => chunks.push(c))
        res.on('error', () => {})
        res.on('close', () =>
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks),
            complete: res.complete,
          }),
        )
      },
    )
    req.on('error', reject)
    req.end(opts.body)
  })
}
