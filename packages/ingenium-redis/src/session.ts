import type { SessionStore } from 'ingenium'
import type { RedisClientLike } from './client.ts'
import { parseUntrusted } from './json.ts'
import { toRedisTtl } from './ttl.ts'

/**
 * `SET key data XX EX ttl`: overwrite only a key that still exists.
 *
 * Sent through `eval` rather than as an `XX` option on `client.set` because
 * hand-written client shims (the ioredis one, for instance) ignore options they
 * don't know. They would then write unconditionally and report success, which
 * is exactly the resurrection this exists to prevent.
 *
 * The marker on line 1 is what test/fake-client.ts dispatches on.
 */
const REPLACE_SCRIPT = `-- INGENIUM_SESSION_REPLACE v1
if redis.call('SET', KEYS[1], ARGV[1], 'XX', 'EX', ARGV[2]) then
  return 1
end
return 0`

export interface RedisSessionStoreOptions {
  /** Connected Redis client. Caller owns lifecycle. */
  client: RedisClientLike
  /** Key prefix for every entry. Default `'ingenium:sess:'`. */
  prefix?: string
}

/**
 * Redis-backed {@link SessionStore}. JSON-encodes session data and uses
 * `SET ... EX` so Redis owns TTL expiry — no sweeper, no clock drift between
 * the cookie expiry and the stored value.
 *
 * The store does NOT manage the client connection. Create + `.connect()` your
 * `createClient(...)` before constructing the store; close it during your
 * graceful shutdown hook.
 */
export class RedisSessionStore implements SessionStore {
  private readonly client: RedisClientLike
  private readonly prefix: string

  constructor(opts: RedisSessionStoreOptions) {
    this.client = opts.client
    this.prefix = opts.prefix ?? 'ingenium:sess:'
  }

  async get(id: string): Promise<Record<string, unknown> | null> {
    const raw = await this.client.get(this.prefix + id)
    if (raw === null) return null
    try {
      const parsed = parseUntrusted(raw)
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null
      return parsed as Record<string, unknown>
    } catch {
      return null
    }
  }

  async set(id: string, data: Record<string, unknown>, ttlSeconds: number): Promise<void> {
    const ttl = toRedisTtl(ttlSeconds, 'RedisSessionStore: ttlSeconds')
    if (ttl === null) return this.destroy(id)
    await this.client.set(this.prefix + id, JSON.stringify(data), { EX: ttl })
  }

  /**
   * Overwrite a session only if it still exists; resolves to whether it did.
   * Atomic, so a logout that lands while another request is saving the same
   * session can't be undone by that save.
   */
  async replace(id: string, data: Record<string, unknown>, ttlSeconds: number): Promise<boolean> {
    const ttl = toRedisTtl(ttlSeconds, 'RedisSessionStore: ttlSeconds')
    if (ttl === null) {
      await this.destroy(id)
      return false
    }
    const written = await this.client.eval(REPLACE_SCRIPT, {
      keys: [this.prefix + id],
      arguments: [JSON.stringify(data), String(ttl)],
    })
    return Number(written) === 1
  }

  /**
   * Move a session to a new id; resolves to whether the old one still existed.
   *
   * `DEL` is the decision: Redis reports the removal to exactly one caller, so
   * either this or a concurrent logout gets the session, never both. Not a Lua
   * script on purpose. The two ids hash to different slots, and Redis Cluster
   * refuses a script that touches both.
   *
   * If the process dies between the two commands the user is logged out, which
   * is the safe way to fail.
   */
  async rename(
    oldId: string,
    newId: string,
    data: Record<string, unknown>,
    ttlSeconds: number,
  ): Promise<boolean> {
    const ttl = toRedisTtl(ttlSeconds, 'RedisSessionStore: ttlSeconds')
    const payload = JSON.stringify(data) // throws before anything is removed
    if (Number(await this.client.del(this.prefix + oldId)) !== 1) return false
    if (ttl === null) return false
    await this.client.set(this.prefix + newId, payload, { EX: ttl })
    return true
  }

  async destroy(id: string): Promise<void> {
    await this.client.del(this.prefix + id)
  }

  /** Extend a session's TTL; resolves to whether the session exists. */
  async touch(id: string, ttlSeconds: number): Promise<boolean> {
    const ttl = toRedisTtl(ttlSeconds, 'RedisSessionStore: ttlSeconds')
    if (ttl === null) {
      await this.destroy(id)
      return false
    }
    // node-redis v4 answers with a boolean, v5 with 0 or 1.
    return Number(await this.client.expire(this.prefix + id, ttl)) === 1
  }
}
