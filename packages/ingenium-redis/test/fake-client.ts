import type { RedisClientLike, RedisSetOptions } from '../src/client.ts'

interface Kinds {
  string: string
  zset: Map<string, number>
  hash: Map<string, string>
  set: Set<string>
  list: string[]
}

interface Value {
  type: keyof Kinds
  v: Kinds[keyof Kinds]
}

/**
 * In-memory stand-in for node-redis used by the test suite.
 *
 * Two layers. `call()` implements the individual Redis commands with the
 * semantics that matter to the stores, including the inconvenient ones: equal
 * ZSET scores order by member as text, expiries must be positive integers, a
 * command against the wrong key type is an error. `eval()` recognizes each Lua
 * script by its marker comment and runs a line-by-line JavaScript port of it on
 * top of `call()`. The ports are only as good as the porting: they do not prove
 * that the Lua text itself is correct.
 *
 * Deliberately NOT exported from the package: keep it test-only so we don't
 * accidentally suggest it as a production fallback.
 */
export class FakeRedisClient implements RedisClientLike {
  private readonly data = new Map<string, Value>()
  /** Absolute ms; absent = no expiry. */
  private readonly expiry = new Map<string, number>()
  /** Test hook: lets us advance "Redis time" without real timers. */
  now = (): number => Date.now()

  async get(key: string): Promise<string | null> {
    return this.call('GET', key) as string | null
  }

  async set(key: string, value: string, options?: RedisSetOptions): Promise<string | null> {
    const args = [key, value]
    if (options?.EX !== undefined) args.push('EX', String(options.EX))
    if (options?.PX !== undefined) args.push('PX', String(options.PX))
    if (options?.NX) args.push('NX')
    return this.call('SET', ...args) as string | null
  }

  async del(key: string | readonly string[]): Promise<number> {
    return this.call('DEL', ...(typeof key === 'string' ? [key] : key)) as number
  }

  async expire(key: string, seconds: number): Promise<boolean | number> {
    return this.call('EXPIRE', key, String(seconds)) as number
  }

  async eval(
    script: string,
    options: { keys: readonly string[]; arguments: readonly string[] },
  ): Promise<unknown> {
    // node-redis rejects anything but strings before it reaches the server.
    for (const arg of [...options.keys, ...options.arguments]) {
      if (typeof arg !== 'string') {
        throw new TypeError(`FakeRedisClient: argument must be a string, got ${typeof arg}`)
      }
    }
    return this.runScript(script, options.keys, options.arguments)
  }

  /** Execute one Redis command. Missing values are `null`, integers are numbers. */
  call(command: string, ...args: string[]): unknown {
    const [key = '', ...rest] = args
    this.dropIfExpired(key)
    switch (command) {
      case 'GET': return this.read(key, 'string') ?? null
      case 'SET': return this.setString(key, rest)
      case 'DEL': return args.filter((k) => { this.expiry.delete(k); return this.data.delete(k) }).length
      case 'INCR': {
        const n = Number(this.read(key, 'string') ?? '0') + 1
        this.data.set(key, { type: 'string', v: String(n) })
        return n
      }
      case 'EXPIRE': return this.setExpiry(key, rest[0]!, 1000)
      case 'PEXPIRE': return this.setExpiry(key, rest[0]!, 1)
      case 'PERSIST': return this.expiry.delete(key) ? 1 : 0
      case 'PTTL': {
        if (!this.data.has(key)) return -2
        const at = this.expiry.get(key)
        return at === undefined ? -1 : at - this.now()
      }
      case 'HSET': {
        const h = this.container(key, 'hash', () => new Map<string, string>())
        const isNew = !h.has(rest[0]!)
        h.set(rest[0]!, rest[1]!)
        return isNew ? 1 : 0
      }
      case 'HGET': return this.read(key, 'hash')?.get(rest[0]!) ?? null
      case 'HEXISTS': return this.read(key, 'hash')?.has(rest[0]!) ? 1 : 0
      case 'HDEL': {
        const h = this.read(key, 'hash')
        return this.prune(key, rest.filter((f) => h?.delete(f)).length)
      }
      case 'HINCRBY': {
        const h = this.container(key, 'hash', () => new Map<string, string>())
        const n = integer(h.get(rest[0]!) ?? '0', 'hash value') + integer(rest[1]!)
        h.set(rest[0]!, String(n))
        return n
      }
      case 'SADD': {
        const s = this.container(key, 'set', () => new Set<string>())
        const before = s.size
        for (const m of rest) s.add(m)
        return s.size - before
      }
      case 'SREM': {
        const s = this.read(key, 'set')
        return this.prune(key, rest.filter((m) => s?.delete(m)).length)
      }
      case 'ZADD': {
        const score = Number(rest[0])
        if (rest[0] === '' || Number.isNaN(score)) throw new Error('ERR value is not a valid float')
        const z = this.container(key, 'zset', () => new Map<string, number>())
        const isNew = !z.has(rest[1]!)
        z.set(rest[1]!, score)
        return isNew ? 1 : 0
      }
      case 'ZREM': {
        const z = this.read(key, 'zset')
        return this.prune(key, rest.filter((m) => z?.delete(m)).length)
      }
      case 'ZSCORE': {
        const score = this.read(key, 'zset')?.get(rest[0]!)
        return score === undefined ? null : String(score)
      }
      case 'ZCARD': return this.read(key, 'zset')?.size ?? 0
      case 'ZRANGEBYSCORE': return this.zrangebyscore(key, rest)
      case 'RPUSH': return this.container(key, 'list', () => [] as string[]).push(...rest)
      case 'LLEN': return this.read(key, 'list')?.length ?? 0
      case 'LRANGE': return sliceRange(this.read(key, 'list') ?? [], rest)
      case 'LTRIM': {
        const l = this.read(key, 'list')
        if (l) l.splice(0, l.length, ...sliceRange(l, rest))
        this.prune(key, 0)
        return 'OK'
      }
      default: throw new Error(`FakeRedisClient: command ${command} is not implemented`)
    }
  }

  private dropIfExpired(key: string): void {
    const at = this.expiry.get(key)
    if (at !== undefined && this.now() >= at) {
      this.expiry.delete(key)
      this.data.delete(key)
    }
  }

  private read<T extends keyof Kinds>(key: string, type: T): Kinds[T] | undefined {
    const value = this.data.get(key)
    if (value === undefined) return undefined
    if (value.type !== type) {
      throw new Error('WRONGTYPE Operation against a key holding the wrong kind of value')
    }
    return value.v as Kinds[T]
  }

  private container<T extends keyof Kinds>(key: string, type: T, create: () => Kinds[T]): Kinds[T] {
    const existing = this.read(key, type)
    if (existing !== undefined) return existing
    const v = create()
    this.data.set(key, { type, v })
    return v
  }

  /** Redis deletes a container that became empty. */
  private prune(key: string, result: number): number {
    const v = this.data.get(key)?.v
    if (v !== undefined && typeof v !== 'string' && (Array.isArray(v) ? v.length : v.size) === 0) {
      this.data.delete(key)
      this.expiry.delete(key)
    }
    return result
  }

  private setString(key: string, [value, ...opts]: string[]): string | null {
    let expiresAt: number | undefined
    for (let i = 0; i < opts.length; i++) {
      if (opts[i] === 'NX' && this.data.has(key)) return null
      if (opts[i] === 'XX' && !this.data.has(key)) return null
      if (opts[i] === 'EX' || opts[i] === 'PX') {
        const ttl = integer(opts[i + 1]!)
        if (ttl <= 0) throw new Error("ERR invalid expire time in 'set' command")
        expiresAt = this.now() + ttl * (opts[i] === 'EX' ? 1000 : 1)
      }
    }
    this.data.set(key, { type: 'string', v: value! })
    if (expiresAt === undefined) this.expiry.delete(key)
    else this.expiry.set(key, expiresAt)
    return 'OK'
  }

  private setExpiry(key: string, ttl: string, unit: number): number {
    const n = integer(ttl)
    if (!this.data.has(key)) return 0
    this.expiry.set(key, this.now() + n * unit)
    this.dropIfExpired(key)
    return 1
  }

  private zrangebyscore(key: string, [min, max, ...opts]: string[]): string[] {
    const bound = (s: string): number => (s === '-inf' ? -Infinity : s === '+inf' ? Infinity : Number(s))
    const hits = [...(this.read(key, 'zset') ?? [])]
      .filter(([, score]) => score >= bound(min!) && score <= bound(max!))
      // Ties order by member as TEXT, not as a number.
      .sort(([a, sa], [b, sb]) => sa - sb || (a < b ? -1 : 1))
    const limit = opts.indexOf('LIMIT')
    const page = limit === -1
      ? hits
      : hits.slice(Number(opts[limit + 1]), Number(opts[limit + 1]) + Number(opts[limit + 2]))
    return opts.includes('WITHSCORES')
      ? page.flatMap(([member, score]) => [member, String(score)])
      : page.map(([member]) => member)
  }

  // ───── Ports of the Lua scripts ────────────────────────────────────────

  protected runScript(script: string, keys: readonly string[], argv: readonly string[]): unknown {
    const marker = /^-- (\w+) v\d+/.exec(script)?.[1]
    const [pending, jobs, inflight, failed, seq, leases] =
      keys as [string, string, string, string, string, string]
    const redis = (cmd: string, ...args: (string | number)[]): unknown =>
      this.call(cmd, ...args.map(String))
    const [a1 = '', a2 = '', a3 = '', a4 = '', a5 = ''] = argv
    /** Port of `ownershipCheck` in src/queue.ts: may this caller settle job `id`? */
    const mayNotSettle = (id: string, attempt: string, now: string): boolean => {
      if (attempt !== '') return redis('HGET', jobs, `${id}:a`) !== attempt
      const lease = redis('ZSCORE', leases, id) as string | null
      return lease !== null && Number(lease) > Number(now)
    }

    switch (marker) {
      case 'INGENIUM_RATELIMIT_HIT': {
        const current = redis('INCR', keys[0]!) as number
        let ttl = -1
        if (current > 1) ttl = redis('PTTL', keys[0]!) as number
        if (ttl < 0) {
          redis('PEXPIRE', keys[0]!, a1)
          ttl = Number(a1)
        }
        return [current, ttl]
      }

      case 'INGENIUM_SESSION_REPLACE':
        return redis('SET', keys[0]!, a1, 'XX', 'EX', a2) === null ? 0 : 1

      case 'INGENIUM_SESSION_RENAME':
        if (redis('DEL', keys[0]!) === 0) return 0
        redis('SET', keys[1]!, a1, 'EX', a2)
        redis('SET', keys[2]!, a3, 'EX', a4)
        return 1

      case 'INGENIUM_SESSION_DESTROY': {
        redis('DEL', keys[0]!)
        const to = redis('GET', keys[1]!)
        if (to !== null) redis('DEL', keys[1]!)
        return to
      }

      case 'INGENIUM_SESSION_TRAIL_ADD': {
        const trail = redis('GET', keys[0]!) as string | null
        redis('SET', keys[0]!, trail === null ? a1 : `${trail},${a1}`, 'EX', a2)
        return 1
      }

      case 'INGENIUM_SESSION_TRAIL_TAKE': {
        const to = redis('GET', keys[0]!)
        if (to !== null) redis('DEL', keys[0]!)
        return to
      }

      case 'INGENIUM_QUEUE_ENQUEUE': {
        const id = String(redis('INCR', seq))
        redis('HSET', jobs, id, a2)
        redis('HSET', jobs, `${id}:a`, '1')
        redis('ZADD', pending, a1, id)
        return id
      }

      case 'INGENIUM_QUEUE_NEXT': {
        for (const id of redis('ZRANGEBYSCORE', leases, '-inf', a1, 'LIMIT', 0, 100) as string[]) {
          redis('ZREM', leases, id)
          if (redis('SREM', inflight, id) === 1 && redis('HEXISTS', jobs, id) === 1) {
            redis('HINCRBY', jobs, `${id}:a`, 1)
            redis('ZADD', pending, a1, id)
          }
        }
        for (;;) {
          const first = redis('ZRANGEBYSCORE', pending, '-inf', a1, 'WITHSCORES', 'LIMIT', 0, 1) as string[]
          if (first[0] === undefined) return null
          let id = first[0]
          for (const other of redis('ZRANGEBYSCORE', pending, first[1]!, first[1]!) as string[]) {
            if (Number(other) < Number(id)) id = other
          }
          redis('ZREM', pending, id)
          const payload = redis('HGET', jobs, id)
          if (payload !== null) {
            redis('SADD', inflight, id)
            if (a2 !== '') redis('ZADD', leases, a2, id)
            let attempt = redis('HGET', jobs, `${id}:a`) as string | null
            if (attempt === null) {
              attempt = '1'
              redis('HSET', jobs, `${id}:a`, attempt)
            }
            return [id, payload, attempt]
          }
          redis('HDEL', jobs, `${id}:a`)
        }
      }

      case 'INGENIUM_QUEUE_EXTEND': {
        for (let i = 1; i < argv.length; i += 2) {
          const id = argv[i]!
          if (redis('ZSCORE', leases, id) !== null && redis('HGET', jobs, `${id}:a`) === argv[i + 1]) {
            redis('ZADD', leases, a1, id)
          }
        }
        return 1
      }

      case 'INGENIUM_QUEUE_ACK':
        for (const id of argv) {
          redis('SREM', inflight, id)
          redis('ZREM', leases, id)
          redis('ZREM', pending, id)
          redis('HDEL', jobs, id, `${id}:a`)
        }
        return 1

      case 'INGENIUM_QUEUE_RETRY':
        if (mayNotSettle(a1, a3, a4)) return 0
        if (redis('SREM', inflight, a1) === 0) return 0
        redis('ZREM', leases, a1)
        if (redis('HEXISTS', jobs, a1) === 0) return 0
        redis('HINCRBY', jobs, `${a1}:a`, 1)
        redis('ZADD', pending, a2, a1)
        return 1

      case 'INGENIUM_QUEUE_FAIL': {
        if (mayNotSettle(a1, a2, a5)) return 0
        if (redis('SREM', inflight, a1) === 0) return 0
        redis('ZREM', leases, a1)
        const payload = redis('HGET', jobs, a1) as string | null
        if (payload !== null) {
          const attempt = (redis('HGET', jobs, `${a1}:a`) as string | null) ?? '1'
          const field = a4 === '1' ? `"raw":${JSON.stringify(payload)}` : `"d":${payload}`
          redis('RPUSH', failed, `{"id":"${a1}",${field},"a":${attempt}}`)
          if (a3 !== '') redis('LTRIM', failed, `-${a3}`, -1)
          redis('HDEL', jobs, a1, `${a1}:a`)
        }
        return 1
      }

      case 'INGENIUM_QUEUE_SIZE': return redis('ZCARD', pending)
      case 'INGENIUM_QUEUE_FAILED_COUNT': return redis('LLEN', failed)
      default: throw new Error(`FakeRedisClient: unrecognized EVAL script:\n${script}`)
    }
  }
}

function integer(s: string, what = 'value'): number {
  if (!/^-?\d+$/.test(s) || !Number.isSafeInteger(Number(s))) {
    throw new Error(`ERR ${what} is not an integer or out of range`)
  }
  return Number(s)
}

/** Inclusive range with negative indexes, as in LRANGE / LTRIM. */
function sliceRange(list: string[], [from, to]: string[]): string[] {
  const at = (s: string): number => (Number(s) < 0 ? Math.max(0, list.length + Number(s)) : Number(s))
  return list.slice(at(from!), at(to!) + 1)
}
