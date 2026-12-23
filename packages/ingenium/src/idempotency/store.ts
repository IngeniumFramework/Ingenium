import { Buffer } from 'node:buffer'
import type { CachedResponse, IdempotencyStore } from './types.ts'
import { sweepIntervalFor } from '../util/timers.ts'

interface Entry {
  value: CachedResponse
  expiresAt: number
  size: number
}

const DEFAULT_MAX_ENTRIES = 10_000
const DEFAULT_MAX_BYTES = 64 * 1024 * 1024
/** Rough per-entry cost of the Map slot, key digest and wrapper objects. */
const ENTRY_OVERHEAD = 512

export interface IdempotencyMemoryStoreOptions {
  /** Most responses retained at once. Default `10_000`. */
  maxEntries?: number
  /** Approximate ceiling on retained response bytes. Default 64 MiB. */
  maxBytes?: number
}

/**
 * In-process idempotency cache. Suitable for single-replica deployments and
 * tests; back with Redis when running multiple replicas behind a load
 * balancer (responses cached on one replica won't replay on another).
 *
 * Bounded by both entry count and bytes, evicting the OLDEST response first.
 * Every request can carry a fresh key and entries live for a day by default, so
 * without a bound any client could exhaust the heap. The cost of eviction is
 * that a retry of an evicted request runs the handler again, which is why the
 * order is by age (retries come soon after the original) and why workloads that
 * cannot tolerate it should use a shared store sized for them.
 *
 * A periodic sweep removes expired entries so long-lived processes don't
 * leak memory across forgotten keys. The sweep timer is `.unref()`'d, so
 * it never keeps the Node event loop alive.
 */
export class IdempotencyMemoryStore implements IdempotencyStore {
  private readonly map: Map<string, Entry> = new Map()
  private readonly maxEntries: number
  private readonly maxBytes: number
  private bytes = 0
  private sweeper: NodeJS.Timeout | null = null
  private sweepIntervalMs = 0

  constructor(opts: IdempotencyMemoryStoreOptions = {}) {
    this.maxEntries = opts.maxEntries ?? DEFAULT_MAX_ENTRIES
    this.maxBytes = opts.maxBytes ?? DEFAULT_MAX_BYTES
    for (const name of ['maxEntries', 'maxBytes'] as const) {
      if (!Number.isSafeInteger(this[name]) || this[name] < 1) {
        throw new RangeError(
          `IdempotencyMemoryStore: ${name} must be a positive integer, got ${String(opts[name])}`,
        )
      }
    }
  }

  get(key: string): Promise<CachedResponse | null> {
    const entry = this.map.get(key)
    if (!entry) return Promise.resolve(null)
    if (Date.now() >= entry.expiresAt) {
      this.remove(key)
      return Promise.resolve(null)
    }
    return Promise.resolve(entry.value)
  }

  set(key: string, value: CachedResponse, ttlMs: number): Promise<void> {
    this.remove(key)
    const size = sizeOf(value)
    // A response bigger than the whole budget would evict everything and still
    // not fit; leave it out so the other keys keep their protection.
    if (size > this.maxBytes) return Promise.resolve()
    for (const oldest of this.map.keys()) {
      if (this.map.size < this.maxEntries && this.bytes + size <= this.maxBytes) break
      this.remove(oldest)
    }
    this.map.set(key, { value, expiresAt: Date.now() + ttlMs, size })
    this.bytes += size
    this.ensureSweeper(ttlMs)
    return Promise.resolve()
  }

  delete(key: string): Promise<void> {
    this.remove(key)
    return Promise.resolve()
  }

  /** @internal Current entry count, exposed for ops/tests. */
  get size(): number {
    return this.map.size
  }

  /**
   * Stop the cleanup interval. Safe to call multiple times. Mostly useful
   * in tests; production usage doesn't need this because the timer is
   * already unref'd.
   */
  destroy(): void {
    if (this.sweeper) {
      clearInterval(this.sweeper)
      this.sweeper = null
    }
    this.map.clear()
    this.bytes = 0
  }

  private remove(key: string): void {
    const entry = this.map.get(key)
    if (!entry) return
    this.map.delete(key)
    this.bytes -= entry.size
  }

  private ensureSweeper(ttlMs: number): void {
    const interval = sweepIntervalFor(ttlMs)
    if (this.sweeper && this.sweepIntervalMs <= interval) return
    if (this.sweeper) clearInterval(this.sweeper)
    this.sweepIntervalMs = interval
    this.sweeper = setInterval(() => this.sweep(), interval)
    if (typeof this.sweeper.unref === 'function') this.sweeper.unref()
  }

  private sweep(): void {
    const now = Date.now()
    for (const [key, entry] of this.map) {
      if (now >= entry.expiresAt) this.remove(key)
    }
  }
}

function sizeOf(value: CachedResponse): number {
  let size = ENTRY_OVERHEAD
  if (typeof value.body === 'string') size += Buffer.byteLength(value.body)
  else if (value.body !== null) size += value.body.length
  for (const name of Object.keys(value.headers)) {
    size += name.length + String(value.headers[name]).length
  }
  return size
}
