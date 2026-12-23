import { Buffer } from 'node:buffer'
import type { CachedResponse, IdempotencyStore } from 'ingenium'
import type { RedisClientLike } from './client.ts'
import { parseUntrusted } from './json.ts'
import { toRedisTtl } from './ttl.ts'

/**
 * Wire-format envelope used to JSON-encode a {@link CachedResponse} for
 * storage. Buffers are base64-encoded with a tag so we can faithfully restore
 * them on read — JSON.stringify of a Buffer would otherwise serialize as
 * `{ type: 'Buffer', data: [...] }`, which we'd have to special-case anyway.
 */
interface Envelope {
  /** statusCode */
  s: number
  /** headers */
  h: Record<string, string | string[]>
  /** body: null | string | base64-Buffer */
  b: null | { t: 's'; v: string } | { t: 'b'; v: string }
}

function encode(value: CachedResponse): string {
  let body: Envelope['b'] = null
  if (Buffer.isBuffer(value.body)) {
    body = { t: 'b', v: value.body.toString('base64') }
  } else if (typeof value.body === 'string') {
    body = { t: 's', v: value.body }
  }
  const env: Envelope = { s: value.statusCode, h: value.headers, b: body }
  return JSON.stringify(env)
}

/**
 * Decode an envelope, or `null` when it isn't one. A corrupt or foreign value
 * must read as a cache miss: throwing would fail every retry of that request
 * until the entry expires.
 */
function decode(raw: string): CachedResponse | null {
  let env: Partial<Envelope> | null
  try {
    env = parseUntrusted(raw) as Partial<Envelope> | null
  } catch {
    return null
  }
  if (env === null || typeof env !== 'object') return null
  const { s, h, b } = env
  if (typeof s !== 'number' || h === null || typeof h !== 'object' || Array.isArray(h)) return null
  if (b === null) return { statusCode: s, headers: h, body: null }
  if (typeof b !== 'object' || typeof b.v !== 'string') return null
  if (b.t === 'b') return { statusCode: s, headers: h, body: Buffer.from(b.v, 'base64') }
  if (b.t === 's') return { statusCode: s, headers: h, body: b.v }
  return null
}

export interface RedisIdempotencyStoreOptions {
  /** Connected Redis client. Caller owns lifecycle. */
  client: RedisClientLike
  /** Key prefix for every entry. Default `'ingenium:idem:'`. */
  prefix?: string
}

/**
 * Redis-backed {@link IdempotencyStore}. Cached responses are JSON-serialized
 * (with Buffer bodies base64-encoded) and stored with `SET ... PX` so Redis
 * owns expiry. Suitable for multi-replica deployments where the replica that
 * served the original request may not be the one handling the retry.
 */
export class RedisIdempotencyStore implements IdempotencyStore {
  private readonly client: RedisClientLike
  private readonly prefix: string

  constructor(opts: RedisIdempotencyStoreOptions) {
    this.client = opts.client
    this.prefix = opts.prefix ?? 'ingenium:idem:'
  }

  async get(key: string): Promise<CachedResponse | null> {
    const raw = await this.client.get(this.prefix + key)
    if (raw === null) return null
    return decode(raw)
  }

  async set(key: string, value: CachedResponse, ttlMs: number): Promise<void> {
    const ttl = toRedisTtl(ttlMs, 'RedisIdempotencyStore: ttlMs')
    if (ttl === null) return this.delete(key)
    await this.client.set(this.prefix + key, encode(value), { PX: ttl })
  }

  async delete(key: string): Promise<void> {
    await this.client.del(this.prefix + key)
  }
}
