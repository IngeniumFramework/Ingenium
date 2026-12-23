import { generateKeyPairSync, sign } from 'node:crypto'
import { connect, type Socket } from 'node:net'

/**
 * Shared plumbing for tests that need real sockets: raw HTTP/1 and HTTP/2 bytes
 * that a well-behaved client library would refuse to send, and a throwaway TLS
 * certificate.
 */

export const delay = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

/** Poll until `check` is true, so tests do not depend on fixed sleeps. */
export async function until(check: () => boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!check()) {
    if (Date.now() > deadline) throw new Error('condition not met in time')
    await delay(5)
  }
}

export interface RawClient {
  socket: Socket
  /** Everything received so far, as latin1. */
  readonly received: string
  /** Resolves when the server closes the connection (or it breaks). */
  closed: Promise<void>
}

/** Open a TCP connection and send `data` verbatim. */
export async function rawConnect(port: number, data: string | Buffer): Promise<RawClient> {
  const socket = connect(port, '127.0.0.1')
  let received = ''
  socket.on('data', (c: Buffer) => (received += c.toString('latin1')))
  socket.on('error', () => {})
  const closed = new Promise<void>((r) => socket.once('close', () => r()))
  await new Promise<void>((resolve, reject) => {
    socket.once('error', reject)
    socket.once('connect', () => resolve())
  })
  socket.write(data)
  return {
    socket,
    closed,
    get received() {
      return received
    },
  }
}

/** Handshake request accepted by the `ws` package. */
export function upgradeRequest(path: string, extra = ''): string {
  return (
    `GET ${path} HTTP/1.1\r\nHost: localhost\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n` +
    `Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n${extra}\r\n`
  )
}

// ── Raw HTTP/2 frames ──────────────────────────────────────────────────────

export const H2_PREFACE = Buffer.from('PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n')
export const H2 = { DATA: 0, HEADERS: 1, RST_STREAM: 3, SETTINGS: 4 } as const

export function h2frame(type: number, flags: number, streamId: number, payload: Buffer): Buffer {
  const head = Buffer.alloc(9)
  head.writeUIntBE(payload.length, 0, 3)
  head[3] = type
  head[4] = flags
  head.writeUInt32BE(streamId, 5)
  return Buffer.concat([head, payload])
}

/** HPACK block for `POST http://x/`, using static-table indexes only. */
export const H2_POST_HEADERS = Buffer.from([0x83, 0x86, 0x84, 0x41, 0x01, 0x78])

// ── Self-signed certificate ────────────────────────────────────────────────

function der(tag: number, ...parts: Buffer[]): Buffer {
  const body = Buffer.concat(parts)
  if (body.length < 0x80) return Buffer.concat([Buffer.from([tag, body.length]), body])
  const len = Buffer.from(body.length.toString(16).padStart(body.length > 0xff ? 4 : 2, '0'), 'hex')
  return Buffer.concat([Buffer.from([tag, 0x80 | len.length]), len, body])
}

/**
 * Create a self-signed certificate for `CN=localhost`. Built by hand because
 * Node can sign but has no API to create certificates, and committing a private
 * key (with an expiry date) to the repo is worse.
 */
export function selfSignedCert(): { key: string; cert: string } {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' })
  const seq = (...p: Buffer[]): Buffer => der(0x30, ...p)
  const ecdsaSha256 = seq(der(0x06, Buffer.from('2a8648ce3d040302', 'hex')))
  const name = seq(
    der(0x31, seq(der(0x06, Buffer.from('550403', 'hex')), der(0x0c, Buffer.from('localhost')))),
  )
  const time = (d: Date): Buffer =>
    der(0x18, Buffer.from(d.toISOString().replace(/[-:T]/g, '').slice(0, 14) + 'Z'))
  const day = 86_400_000
  const tbs = seq(
    der(0x02, Buffer.from([1])),
    ecdsaSha256,
    name,
    seq(time(new Date(Date.now() - day)), time(new Date(Date.now() + day))),
    name,
    publicKey.export({ type: 'spki', format: 'der' }),
  )
  const cert = seq(tbs, ecdsaSha256, der(0x03, Buffer.from([0]), sign('sha256', tbs, privateKey)))
  return {
    key: privateKey.export({ type: 'pkcs8', format: 'pem' }) as string,
    cert: `-----BEGIN CERTIFICATE-----\n${cert.toString('base64').replace(/.{64}/g, '$&\n')}\n-----END CERTIFICATE-----\n`,
  }
}
