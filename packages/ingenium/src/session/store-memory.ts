import type { SessionStore } from './types.ts'
import { MAX_TIMER_MS } from '../util/timers.ts'

interface Entry {
  data: Record<string, unknown>
  expiresAt: number
}

/** Default cap on the number of distinct sessions held in the in-memory store. */
const DEFAULT_MAX_ENTRIES = 100_000

/**
 * How long `rename()` remembers where an id went. The only ones who still
 * present the old id are requests that were already running, and the browser
 * until the response that carries the new cookie arrives; a minute outlasts
 * both. Kept short because, for that long, the old id can still END the
 * session (never read it).
 */
const RENAME_TRAIL_MS = 60_000
/** Cap on remembered renames; the oldest is dropped first. About 1 MB of ids. */
const MAX_RENAME_TRAILS = 10_000

/**
 * In-process session store backed by a `Map`. Suitable for development and
 * single-instance deployments. NOT shared across workers/replicas.
 *
 * Expired entries are evicted lazily on access AND periodically by a
 * background sweep. The sweep timer is `unref()`'d so it never keeps the
 * Node process alive on its own.
 *
 * The `Map` is bounded by `maxEntries` (default 100k): when full, the
 * least-recently-used entry is evicted before inserting a new one. This is a
 * hard ceiling on memory under adversarial conditions (e.g. a flood that
 * creates sessions) — eviction means the evicted user is logged out, a real
 * trade-off, but better than OOM. We rely on `Map` insertion order plus
 * delete-then-set on every access to keep the first iterated key as the genuine
 * LRU. For high-cardinality production, use a Redis/Postgres-backed store.
 *
 * `rename()` leaves a short-lived trail from the old id to the new one, which
 * `destroy()` follows: see {@link SessionStore.rename} for the logout it saves.
 */
export class MemoryStore implements SessionStore {
  private readonly map = new Map<string, Entry>()
  /** Old id → where `rename()` moved it, in insertion (= expiry) order. */
  private readonly renamed = new Map<string, { to: string; expiresAt: number }>()
  private readonly sweep: NodeJS.Timeout | null
  private readonly maxEntries: number

  /**
   * @param sweepIntervalMs How often to scan the map for expired entries.
   * Defaults to 60s. Pass `0` to disable the timer entirely (tests).
   * @param maxEntries Hard cap on retained sessions; LRU-evicted when exceeded.
   * Defaults to 100,000.
   */
  constructor(sweepIntervalMs = 60_000, maxEntries = DEFAULT_MAX_ENTRIES) {
    if (!Number.isInteger(maxEntries) || maxEntries < 1) {
      throw new RangeError(
        `MemoryStore: maxEntries must be a positive integer, got ${String(maxEntries)}`,
      )
    }
    this.maxEntries = maxEntries
    if (sweepIntervalMs > 0) {
      this.sweep = setInterval(() => this.purge(), Math.min(sweepIntervalMs, MAX_TIMER_MS))
      // Don't keep the event loop alive just for the sweep.
      this.sweep.unref?.()
    } else {
      this.sweep = null
    }
  }

  async get(id: string): Promise<Record<string, unknown> | null> {
    const entry = this.map.get(id)
    if (!entry) return null
    if (entry.expiresAt <= Date.now()) {
      this.map.delete(id)
      return null
    }
    // Touch: move to the end of insertion order so an actively-read session is
    // not the LRU eviction candidate.
    this.map.delete(id)
    this.map.set(id, entry)
    return entry.data
  }

  async set(id: string, data: Record<string, unknown>, ttlSeconds: number): Promise<void> {
    // Evict the LRU before inserting a genuinely new key at capacity. Re-setting
    // an existing key updates in place (delete+set moves it to MRU) and never
    // trips the cap.
    if (this.map.has(id)) {
      this.map.delete(id)
    } else if (this.map.size >= this.maxEntries) {
      const oldest = this.map.keys().next().value
      if (oldest !== undefined) this.map.delete(oldest)
    }
    this.map.set(id, { data, expiresAt: Date.now() + ttlSeconds * 1000 })
  }

  async replace(id: string, data: Record<string, unknown>, ttlSeconds: number): Promise<boolean> {
    // Check and write happen in one synchronous step, so no destroy() can land
    // between them. An expired entry counts as gone.
    const entry = this.map.get(id)
    if (!entry || entry.expiresAt <= Date.now()) return false
    await this.set(id, data, ttlSeconds)
    return true
  }

  async rename(
    oldId: string,
    newId: string,
    data: Record<string, unknown>,
    ttlSeconds: number,
  ): Promise<boolean> {
    // One synchronous step, like replace().
    const entry = this.map.get(oldId)
    if (!entry || entry.expiresAt <= Date.now()) return false
    this.map.delete(oldId)
    // The trail is written BEFORE the await below. Written after it, a
    // destroy() that ran in between saw the session gone from `oldId` without
    // finding where it went, and the logout was lost.
    if (this.renamed.size >= MAX_RENAME_TRAILS) {
      this.renamed.delete(this.renamed.keys().next().value as string)
    }
    this.renamed.delete(oldId)
    this.renamed.set(oldId, { to: newId, expiresAt: Date.now() + RENAME_TRAIL_MS })
    await this.set(newId, data, ttlSeconds)
    return true
  }

  async destroy(id: string): Promise<void> {
    this.map.delete(id)
    // A logout names the id its request was sent with. If a parallel request
    // has renamed the session since, it lives on under an id the logout never
    // heard of. Follow the trail, however many times it was renamed.
    const now = Date.now()
    for (let hop = this.renamed.get(id); hop !== undefined; hop = this.renamed.get(id)) {
      this.renamed.delete(id)
      if (hop.expiresAt <= now) break
      id = hop.to
      this.map.delete(id)
    }
  }

  async touch(id: string, ttlSeconds: number): Promise<boolean> {
    const entry = this.map.get(id)
    if (!entry || entry.expiresAt <= Date.now()) return false
    entry.expiresAt = Date.now() + ttlSeconds * 1000
    // Move to MRU on touch (rolling sessions) so it survives eviction pressure.
    this.map.delete(id)
    this.map.set(id, entry)
    return true
  }

  /**
   * Stop the background sweep timer. Useful in tests / graceful shutdown.
   * After this call the store still works but expired entries are only
   * evicted on access.
   */
  stop(): void {
    if (this.sweep) clearInterval(this.sweep)
  }

  /** @internal Test helper: number of live (non-expired) entries. */
  size(): number {
    this.purge()
    return this.map.size
  }

  /** @internal Test helper: number of renames still remembered. */
  pendingRenames(): number {
    this.purge()
    return this.renamed.size
  }

  private purge(): void {
    const now = Date.now()
    for (const [id, entry] of this.map) {
      if (entry.expiresAt <= now) this.map.delete(id)
    }
    // Oldest first, so the scan stops at the first one that is still valid.
    for (const [id, trail] of this.renamed) {
      if (trail.expiresAt > now) break
      this.renamed.delete(id)
    }
  }
}
