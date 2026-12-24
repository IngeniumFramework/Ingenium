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

/**
 * How long `rename()` remembers where an id went. The only ones who still
 * present the old id are requests that were already running, and the browser
 * until the response with the new cookie arrives. Kept short because for that
 * long the old id can still END the session (never read it).
 */
const TRAIL_SECONDS = '60'

/**
 * How many renamed ids one `destroy()` follows. A session is renamed once or
 * twice per request; the cap only stops a trail that somebody bent into a loop.
 */
const MAX_TRAIL_HOPS = 16

/**
 * Move a session and leave the trail, in one step. KEYS: old session, new
 * session, trail of the old id. ARGV: data, ttl, new id, trail ttl.
 *
 * `DEL` is the decision: it reports the removal to exactly one caller, so of a
 * rename and a logout racing for the id only one gets the session. The trail is
 * written in the same step, so a `destroy()` can never find the old id gone
 * without also finding where it went.
 *
 * The three keys are in different slots, so Redis Cluster refuses this script
 * before running it. See `RedisSessionStore.rename` for what happens then.
 */
const RENAME_SCRIPT = `-- INGENIUM_SESSION_RENAME v1
if redis.call('DEL', KEYS[1]) == 0 then
  return 0
end
redis.call('SET', KEYS[2], ARGV[1], 'EX', ARGV[2])
redis.call('SET', KEYS[3], ARGV[3], 'EX', ARGV[4])
return 1`

/**
 * One hop of `destroy()`: remove a session and take the trail it left, if any.
 * KEYS: session, trail of that id. Returns where the id was renamed to, or nil.
 *
 * The store calls this once per hop instead of looping inside the script. The
 * next key comes out of the trail, and a script may only touch keys it was
 * given: Cluster and some Redis-compatible servers refuse anything else.
 * Nothing is lost by it. Each hop is atomic with the rename it could race, and
 * that is all the guarantee needs.
 *
 * `GET` + `DEL` rather than `GETDEL`, which needs Redis 6.2.
 */
const DESTROY_SCRIPT = `-- INGENIUM_SESSION_DESTROY v1
redis.call('DEL', KEYS[1])
local to = redis.call('GET', KEYS[2])
if to then
  redis.call('DEL', KEYS[2])
end
return to`

/**
 * Cluster only: note that `KEYS[1]`'s id is about to move to ARGV[1]. Appends,
 * because two requests may try to rename the same id at once and only later
 * learn which of them won; the loser's entry points at nothing.
 */
const TRAIL_ADD_SCRIPT = `-- INGENIUM_SESSION_TRAIL_ADD v1
local trail = redis.call('GET', KEYS[1])
if trail then
  trail = trail .. ',' .. ARGV[1]
else
  trail = ARGV[1]
end
redis.call('SET', KEYS[1], trail, 'EX', ARGV[2])
return 1`

/** Cluster only: read and remove a trail. */
const TRAIL_TAKE_SCRIPT = `-- INGENIUM_SESSION_TRAIL_TAKE v1
local to = redis.call('GET', KEYS[1])
if to then
  redis.call('DEL', KEYS[1])
end
return to`

/** Redis Cluster's refusal of a command whose keys are in different slots. */
function isCrossSlot(err: unknown): boolean {
  return /CROSSSLOT/i.test(String((err as { message?: unknown } | null)?.message ?? err))
}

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
 *
 * `rename()` leaves a trail from the old id to the new one for a minute, at
 * `<prefix>renamed:<oldId>`, and `destroy()` follows it: see
 * {@link SessionStore.rename} for the logout this saves. `get`, `replace` and
 * `touch` never follow it, so the old id cannot open the session, only end it.
 * Session ids are base64url and have no colon, so no id can name a trail key.
 */
export class RedisSessionStore implements SessionStore {
  private readonly client: RedisClientLike
  private readonly prefix: string
  /**
   * Set once Redis has refused a script because its keys are in different
   * slots: this is a Cluster, and `rename`/`destroy` take the path made of
   * single-key commands from then on.
   */
  private crossSlot = false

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
   * Leaves a trail for `destroy(oldId)`, see the class comment.
   *
   * Normally one script, so nothing can come between the move and the trail.
   *
   * On Redis Cluster the old id, the new id and the trail are in different
   * slots, and a script over them is refused. The same is then done with
   * single-key commands, in the one order in which a logout cannot be lost
   * whatever it interleaves with: note the trail, write the new id, and only
   * then delete the old one, which is the decision. A caller that finds the old
   * id already gone removes the copy it wrote. A `destroy(oldId)` that comes
   * first wins the `DEL`; one that comes later finds the trail and a new id
   * that is already there to delete.
   *
   * What is weaker on a Cluster: a process that dies between the second and the
   * third command leaves the copy behind, under an id no client was ever sent,
   * until its TTL. Nobody is logged in by it and nobody is logged out.
   */
  async rename(
    oldId: string,
    newId: string,
    data: Record<string, unknown>,
    ttlSeconds: number,
  ): Promise<boolean> {
    const ttl = toRedisTtl(ttlSeconds, 'RedisSessionStore: ttlSeconds')
    const payload = JSON.stringify(data) // throws before anything is removed
    const [from, to, trail] = [this.prefix + oldId, this.prefix + newId, this.trailKey(oldId)]
    if (ttl === null) {
      // Nothing to move the session to. It ends here, like any expired one.
      await this.client.del(from)
      return false
    }
    if (!this.crossSlot) {
      try {
        const moved = await this.client.eval(RENAME_SCRIPT, {
          keys: [from, to, trail],
          arguments: [payload, String(ttl), newId, TRAIL_SECONDS],
        })
        return Number(moved) === 1
      } catch (err) {
        // Refused before it ran, so nothing was changed.
        if (!isCrossSlot(err)) throw err
        this.crossSlot = true
      }
    }
    await this.client.eval(TRAIL_ADD_SCRIPT, { keys: [trail], arguments: [newId, TRAIL_SECONDS] })
    await this.client.set(to, payload, { EX: ttl })
    if (Number(await this.client.del(from)) === 1) return true
    await this.client.del(to)
    return false
  }

  /**
   * Remove a session, and the session its id was renamed to in the last
   * minute, however many renames away. A no-op for an unknown id, at the cost
   * of one round trip (two on a Cluster).
   */
  async destroy(id: string): Promise<void> {
    // More than one id per hop only on a Cluster, see TRAIL_ADD_SCRIPT.
    const ids = [id]
    for (let hops = 0; ids.length > 0 && hops <= MAX_TRAIL_HOPS; hops++) {
      const next = await this.destroyOne(ids.shift()!)
      if (next !== null) ids.push(...next.split(',').filter((to) => to.length > 0))
    }
  }

  /** Delete one session; resolves to the trail its id left, if any. */
  private async destroyOne(id: string): Promise<string | null> {
    const [key, trail] = [this.prefix + id, this.trailKey(id)]
    if (!this.crossSlot) {
      try {
        return asTrail(await this.client.eval(DESTROY_SCRIPT, { keys: [key, trail], arguments: [] }))
      } catch (err) {
        if (!isCrossSlot(err)) throw err
        this.crossSlot = true
      }
    }
    // In this order: a rename decides by deleting the session, and by then its
    // trail is written. Reading the trail first could miss one that wins later.
    await this.client.del(key)
    return asTrail(await this.client.eval(TRAIL_TAKE_SCRIPT, { keys: [trail], arguments: [] }))
  }

  private trailKey(id: string): string {
    return `${this.prefix}renamed:${id}`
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

function asTrail(reply: unknown): string | null {
  return typeof reply === 'string' && reply.length > 0 ? reply : null
}
