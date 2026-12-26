/**
 * Seeded pseudo-random numbers for the fuzz tests.
 *
 * `Math.random()` cannot be seeded, and a failure that cannot be replayed is
 * not worth much. Everything a fuzz case contains comes from one `Rng`, so the
 * seed alone rebuilds the case on any machine and any Node version: the
 * generator is integer arithmetic only, with no dependence on the platform.
 */
export class Rng {
  private state: number

  constructor(seed: number) {
    // Runs use consecutive seeds (base, base + 1, ...). The finalizer of
    // MurmurHash3 spreads them over the whole state space first, so
    // neighbouring seeds do not produce neighbouring cases.
    let h = seed >>> 0
    h = Math.imul(h ^ (h >>> 16), 0x85ebca6b)
    h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35)
    this.state = (h ^ (h >>> 16)) >>> 0
  }

  /** Uniform in `[0, 1)`. Mulberry32: small, fast, and good enough for test data. */
  next(): number {
    this.state = (this.state + 0x6d2b79f5) >>> 0
    let t = this.state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }

  /** Integer in `[0, n)`. */
  int(n: number): number {
    return Math.floor(this.next() * n)
  }

  /** Integer in `[lo, hi]`, both ends included. */
  range(lo: number, hi: number): number {
    return lo + this.int(hi - lo + 1)
  }

  /** `true` with probability `p`. */
  chance(p: number): boolean {
    return this.next() < p
  }

  pick<T>(items: readonly T[]): T {
    if (items.length === 0) throw new Error('Rng.pick: empty list')
    return items[this.int(items.length)] as T
  }

  /** Pick by weight: `[[3, 'common'], [1, 'rare']]`. */
  weighted<T>(items: readonly (readonly [weight: number, value: T])[]): T {
    let total = 0
    for (const [weight] of items) total += weight
    let at = this.next() * total
    for (const [weight, value] of items) {
      at -= weight
      if (at < 0) return value
    }
    return (items[items.length - 1] as readonly [number, T])[1]
  }
}
