import type { QueueStore } from 'ingenium'
import type { RedisClientLike } from './client.ts'
import { parseUntrusted } from './json.ts'

/**
 * Lua scripts backing {@link RedisQueueStore}. Every multi-step operation runs
 * server-side in a single `EVAL` so the steps are atomic against concurrent
 * workers on other replicas: Redis executes a script to completion before
 * servicing any other command, so there is no window where (e.g.) two workers
 * both ZREM the same id, or where a job is removed from `pending` but not yet
 * recorded in-flight.
 *
 * The marker comment on line 1 of each script is load-bearing for the
 * in-memory fake used by the test suite (see test/fake-client.ts), which
 * dispatches on it. Real Redis ignores the comment.
 *
 * Key layout (KEYS, in the order every script receives them):
 *   1. pending  ZSET, score = ready-time ms (notBefore), member = id.
 *               Picking the lowest score <= now gives FIFO with delay support.
 *   2. jobs     HASH. Two fields per job: `<id>` holds the raw JSON payload,
 *               `<id>:a` holds the attempt count as a plain integer. Splitting
 *               the count into its own field lets `retry` use `HINCRBY`, with
 *               no parsing of the (arbitrary) payload JSON inside Lua.
 *   3. inflight SET of ids currently delivered but not yet acked/retried/failed.
 *   4. failed   LIST (dead-letter); RPUSH on fail, LLEN for the count.
 *   5. seq      STRING counter; INCR yields monotonic ids.
 *   6. leases   ZSET, score = lease deadline ms, member = id. An in-flight job
 *               whose deadline has passed belongs to a dead worker. Separate
 *               from `inflight` so replicas still running a version without
 *               leases can work on the same queue during a rolling deploy.
 *
 * Scripts that settle a job take the attempt number the caller was given. If
 * the stored count has moved on, the job was redelivered to somebody else, and
 * a late `retry`/`fail` from the previous owner must not touch it. A caller
 * without an attempt number never took the delivery; see {@link ownershipCheck}.
 */

/**
 * Opening lines of `retry` and `fail`: return 0 unless the caller may settle
 * the job. `id`, `attempt` and `now` are the ARGV positions of the job id, the
 * attempt the caller holds ('' = it never took this delivery) and its clock.
 *
 * WHY the empty attempt gets a check of its own: it used to mean "skip the
 * check", for scripts that move stuck jobs by hand. But a worker that has
 * forgotten its attempt looks the same, and it would dead-letter the delivery
 * of whoever holds the job now. So without an attempt the job is only yours if
 * nobody else has a claim: no lease on it, or one that has run out. That still
 * lets a script move a crashed worker's job, and every job on a queue that runs
 * without leases.
 */
function ownershipCheck(id: number, attempt: number, now: number): string {
  return `if ARGV[${attempt}] ~= '' then
  if redis.call('HGET', KEYS[2], ARGV[${id}] .. ':a') ~= ARGV[${attempt}] then
    return 0
  end
else
  local lease = redis.call('ZSCORE', KEYS[6], ARGV[${id}])
  if lease and tonumber(lease) > tonumber(ARGV[${now}]) then
    return 0
  end
end`
}

/**
 * Append a job to the tail. `now` (ARGV[1]) is the score so a freshly enqueued
 * job is immediately ready and ordered after everything already pending.
 * attempt starts at 1, mirroring MemoryQueueStore.
 */
const ENQUEUE_SCRIPT = `-- INGENIUM_QUEUE_ENQUEUE v2
local id = tostring(redis.call('INCR', KEYS[5]))
redis.call('HSET', KEYS[2], id, ARGV[2])
redis.call('HSET', KEYS[2], id .. ':a', '1')
redis.call('ZADD', KEYS[1], ARGV[1], id)
return id`

/**
 * Atomically pop the next ready job. ARGV: now, lease deadline ('' = no lease).
 *
 * First returns jobs with an expired lease to `pending`, counting the lost
 * delivery as an attempt: a job that kills its worker must run out of attempts
 * like any other failing job.
 *
 * Then takes the lowest score <= now. Jobs enqueued in the same millisecond
 * share a score, and Redis orders those by member as TEXT ("10" before "9"),
 * so the script picks the smallest id among them numerically.
 *
 * Ids without a payload are leftovers of a settled job; skip them, or the
 * caller would take the empty reply for an empty queue. Returns
 * `{id, payloadJson, attempt}`, or nil when nothing is ready.
 *
 * A job without an attempt count (one written into the hash by hand) gets one
 * here. The count is what proves ownership later, so a delivery without it
 * could not be settled by the worker that received it.
 */
const NEXT_SCRIPT = `-- INGENIUM_QUEUE_NEXT v3
local expired = redis.call('ZRANGEBYSCORE', KEYS[6], '-inf', ARGV[1], 'LIMIT', 0, 100)
for _, id in ipairs(expired) do
  redis.call('ZREM', KEYS[6], id)
  if redis.call('SREM', KEYS[3], id) == 1 and redis.call('HEXISTS', KEYS[2], id) == 1 then
    redis.call('HINCRBY', KEYS[2], id .. ':a', 1)
    redis.call('ZADD', KEYS[1], ARGV[1], id)
  end
end
while true do
  local first = redis.call('ZRANGEBYSCORE', KEYS[1], '-inf', ARGV[1], 'WITHSCORES', 'LIMIT', 0, 1)
  if not first[1] then
    return nil
  end
  local id = first[1]
  for _, other in ipairs(redis.call('ZRANGEBYSCORE', KEYS[1], first[2], first[2])) do
    if tonumber(other) < tonumber(id) then
      id = other
    end
  end
  redis.call('ZREM', KEYS[1], id)
  local payload = redis.call('HGET', KEYS[2], id)
  if payload then
    redis.call('SADD', KEYS[3], id)
    if ARGV[2] ~= '' then
      redis.call('ZADD', KEYS[6], ARGV[2], id)
    end
    local attempt = redis.call('HGET', KEYS[2], id .. ':a')
    if not attempt then
      attempt = '1'
      redis.call('HSET', KEYS[2], id .. ':a', attempt)
    end
    return {id, payload, attempt}
  end
  redis.call('HDEL', KEYS[2], id .. ':a')
end`

/**
 * Push the lease deadline of held jobs forward. ARGV: deadline, then pairs of
 * id and attempt. Skips a job this caller no longer owns.
 */
const EXTEND_SCRIPT = `-- INGENIUM_QUEUE_EXTEND v1
for i = 2, #ARGV, 2 do
  local id = ARGV[i]
  if redis.call('ZSCORE', KEYS[6], id) and redis.call('HGET', KEYS[2], id .. ':a') == ARGV[i + 1] then
    redis.call('ZADD', KEYS[6], ARGV[1], id)
  end
end
return 1`

/**
 * Remove completed jobs entirely. ARGV: ids. Unlike retry/fail this ignores who owns the
 * job: the work is done, so a copy that was put back into `pending` or handed
 * to another worker in the meantime is obsolete. A no-op for unknown ids.
 */
const ACK_SCRIPT = `-- INGENIUM_QUEUE_ACK v3
for _, id in ipairs(ARGV) do
  redis.call('SREM', KEYS[3], id)
  redis.call('ZREM', KEYS[6], id)
  redis.call('ZREM', KEYS[1], id)
  redis.call('HDEL', KEYS[2], id, id .. ':a')
end
return 1`

/**
 * Re-enqueue an in-flight job after a delay, incrementing its attempt counter
 * (the MUST-increment contract from QueueStore). ARGV: id, ready-time ms, held
 * attempt ('' = the caller never took the job), now. If the id is not in-flight
 * we do nothing: a job already acked/failed can't be retried.
 */
const RETRY_SCRIPT = `-- INGENIUM_QUEUE_RETRY v3
${ownershipCheck(1, 3, 4)}
if redis.call('SREM', KEYS[3], ARGV[1]) == 0 then
  return 0
end
redis.call('ZREM', KEYS[6], ARGV[1])
if redis.call('HEXISTS', KEYS[2], ARGV[1]) == 0 then
  return 0
end
redis.call('HINCRBY', KEYS[2], ARGV[1] .. ':a', 1)
redis.call('ZADD', KEYS[1], ARGV[2], ARGV[1])
return 1`

/**
 * Move an in-flight job to the dead-letter list. ARGV: id, held attempt ('' =
 * the caller never took the job), max list length ('' = unlimited), '1' if the
 * payload isn't JSON, now.
 *
 * We RPUSH a self-contained envelope `{"id":..,"d":<payload>,"a":<attempt>}`,
 * built by concatenating the raw payload JSON (no re-encode), then drop every
 * other trace of the job. A payload that isn't JSON would corrupt the envelope,
 * so it goes in as a string under "raw". No-op if the id is not in-flight.
 */
const FAIL_SCRIPT = `-- INGENIUM_QUEUE_FAIL v3
${ownershipCheck(1, 2, 5)}
if redis.call('SREM', KEYS[3], ARGV[1]) == 0 then
  return 0
end
redis.call('ZREM', KEYS[6], ARGV[1])
local payload = redis.call('HGET', KEYS[2], ARGV[1])
if payload then
  local attempt = redis.call('HGET', KEYS[2], ARGV[1] .. ':a') or '1'
  local field = '"d":' .. payload
  if ARGV[4] == '1' then
    field = '"raw":' .. cjson.encode(payload)
  end
  redis.call('RPUSH', KEYS[4], '{"id":"' .. ARGV[1] .. '",' .. field .. ',"a":' .. attempt .. '}')
  if ARGV[3] ~= '' then
    redis.call('LTRIM', KEYS[4], '-' .. ARGV[3], -1)
  end
  redis.call('HDEL', KEYS[2], ARGV[1], ARGV[1] .. ':a')
end
return 1`

/** `size()` = ZCARD pending (includes delayed jobs). */
const SIZE_SCRIPT = `-- INGENIUM_QUEUE_SIZE v1
return redis.call('ZCARD', KEYS[1])`

/** `failedCount()` = LLEN of the dead-letter list. */
const FAILED_COUNT_SCRIPT = `-- INGENIUM_QUEUE_FAILED_COUNT v1
return redis.call('LLEN', KEYS[4])`

/** Default lease. Long, because a healthy worker keeps extending it anyway. */
const DEFAULT_VISIBILITY_TIMEOUT_MS = 5 * 60 * 1000

/** How often to repeat acks that Redis did not confirm. */
const UNACKED_RETRY_MS = 1_000

/**
 * How many attempt numbers of settled jobs to remember. Only the last few
 * matter: a caller that is still trying to settle a job does so within seconds.
 */
const MAX_SETTLED = 1_000

export interface RedisQueueStoreOptions {
  /** Connected Redis client. Caller owns lifecycle. */
  client: RedisClientLike
  /**
   * Key prefix for every structure owned by this queue instance. Default
   * `'ingenium:queue:'`. Two queues that must not share work need distinct
   * prefixes (e.g. `'ingenium:queue:emails:'`).
   *
   * On Redis Cluster the prefix must contain a hash tag, e.g.
   * `'{ingenium:queue:emails}:'`. The scripts use several keys at once, and
   * Cluster only allows that for keys in the same slot. The default has no tag
   * because adding one would orphan the jobs of existing deployments.
   */
  prefix?: string
  /**
   * How long a delivered job stays invisible to other workers without a sign
   * of life from the one that has it. Default 5 minutes. While a job is
   * running, this store extends the lease three times per period, so the value
   * bounds how fast a CRASHED worker's jobs come back, not how long a job may
   * take. Redelivery counts as an attempt. Also how long a job waits if Redis
   * was unreachable when the worker reported a failure.
   *
   * Must exceed the longest stretch your process blocks its event loop, or a
   * live job is handed to a second replica and costs an attempt. `0` disables
   * leases: a crashed worker's jobs,
   * and those whose failure could not be reported, then stay in-flight until
   * you move them yourself.
   */
  visibilityTimeoutMs?: number
  /**
   * How many dead-lettered jobs to retain; the oldest are dropped beyond that.
   * Default: unlimited. The list never expires on its own, so set this (or
   * call `clearFailed()`) if nothing else trims it.
   */
  maxFailed?: number
  /**
   * Clock used to stamp ready-times (ZSET scores). Defaults to `Date.now`.
   * Overridable so tests can drive virtual time; production code never sets it.
   */
  now?: () => number
}

/**
 * Redis-backed {@link QueueStore}. A FIFO job queue with delayed retries and a
 * dead-letter list, sharing state across replicas so any worker on any pod can
 * pick up any job.
 *
 * Atomicity: every operation that touches more than one key runs as a single
 * Lua `EVAL`, and the rest do too to keep {@link RedisClientLike} tiny: we never
 * need MULTI/WATCH or any command beyond `eval` and `del`.
 *
 * Delivery guarantee: at-least-once. A job whose worker dies before
 * `ack`/`retry`/`fail` is redelivered once its lease runs out (see
 * `visibilityTimeoutMs`), so workers should be idempotent.
 *
 * When Redis is unreachable at the moment a job is settled:
 *   - `retry`/`fail`: the lease is no longer extended, so the job comes back as
 *     its next attempt after `visibilityTimeoutMs`.
 *   - `ack`: the work is done, so this instance keeps repeating the ack, and
 *     does not pull another job before it went through. A finished job can
 *     still run twice if this process exits first, or if the outage outlasts
 *     the lease and another replica reaches Redis before this one.
 *
 * Ready-times and leases use the clock of the replica making the call. Skew
 * between replicas shifts when a job becomes visible by the same amount.
 *
 * `size()` returns the pending count INCLUDING delayed (not-yet-ready) jobs,
 * mirroring `MemoryQueueStore.size()`. Delayed jobs live in the same ZSET with
 * a future score, so `ZCARD` counts them.
 */
export class RedisQueueStore<TData> implements QueueStore<TData> {
  private readonly client: RedisClientLike
  private readonly now: () => number
  private readonly visibilityTimeoutMs: number
  private readonly maxFailed: string
  /** KEYS passed to every script, in fixed order: pending, jobs, inflight, failed, seq, leases. */
  private readonly keys: [string, string, string, string, string, string]
  /**
   * Jobs being worked on: id → attempt as stored in Redis. The heartbeat
   * extends the lease of exactly these, so a job must leave this map the moment
   * its work ends, whether or not Redis could be told. Otherwise a job whose
   * settlement failed would be kept from everyone until the process exits.
   */
  private readonly held: Map<string, string> = new Map()
  /**
   * Jobs this instance called `retry`/`fail` for: id → the attempt it held.
   * Kept whether or not Redis answered or agreed, until the job is delivered
   * here again. A repeated call must present the same attempt: if another
   * worker has taken the job over by then, that is what tells the script to
   * leave it alone. Capped, oldest out.
   */
  private readonly settled: Map<string, string> = new Map()
  /**
   * Finished jobs whose `ack` was rejected. Can't outgrow the number of jobs in
   * progress, since `next()` delivers nothing until this is empty.
   */
  private readonly unacked: Set<string> = new Set()
  private heartbeat: NodeJS.Timeout | null = null
  private ackTimer: NodeJS.Timeout | null = null
  /** The ack repeat under way, shared by the timer and concurrent `next()` calls. */
  private flushing: Promise<void> | null = null

  constructor(opts: RedisQueueStoreOptions) {
    this.client = opts.client
    this.now = opts.now ?? Date.now
    this.visibilityTimeoutMs = nonNegativeInt(
      opts.visibilityTimeoutMs ?? DEFAULT_VISIBILITY_TIMEOUT_MS,
      'visibilityTimeoutMs',
    )
    this.maxFailed = opts.maxFailed === undefined || opts.maxFailed === Infinity
      ? ''
      : String(positiveInt(opts.maxFailed, 'maxFailed'))
    const prefix = opts.prefix ?? 'ingenium:queue:'
    this.keys = [
      prefix + 'pending',
      prefix + 'jobs',
      prefix + 'inflight',
      prefix + 'failed',
      prefix + 'seq',
      prefix + 'leases',
    ]
  }

  async enqueue(data: TData): Promise<{ id: string }> {
    // `add(undefined)` is a legitimate "just run it" job, but JSON has no
    // undefined and the client rejects a non-string argument. A function or a
    // symbol serializes to undefined too; losing one silently is a bug.
    const payload = data === undefined ? 'null' : JSON.stringify(data)
    if (payload === undefined) {
      throw new TypeError(`RedisQueueStore: job data of type ${typeof data} cannot be stored as JSON`)
    }
    const id = await this.run(ENQUEUE_SCRIPT, String(this.now()), payload)
    return { id: String(id) }
  }

  async next(): Promise<{ id: string; data: TData; attempt: number } | null> {
    // First, or we could reclaim a job we have finished ourselves once its
    // lease ran out during an outage. Rejects while Redis is still down.
    while (this.unacked.size > 0) await this.flushAcks()

    for (;;) {
      const now = this.now()
      const lease = this.visibilityTimeoutMs > 0 ? String(now + this.visibilityTimeoutMs) : ''
      const result = await this.run(NEXT_SCRIPT, String(now), lease)
      if (!Array.isArray(result) || result[0] == null || result[1] == null) return null

      const id = String(result[0])
      const attempt = result[2] == null ? '' : String(result[2])
      if (this.held.has(id)) {
        // Our own job, still running: its lease ran out (a blocked event loop,
        // heartbeats lost in an outage) and the script handed it out again, to
        // us. Starting a second run would be wrong twice over. The job would
        // run concurrently with itself, and `retry`/`fail` carry no attempt, so
        // the first run to fail would settle on behalf of both and send the
        // job out a third time. Take over the new claim for the run we have.
        this.held.set(id, attempt)
        continue
      }
      let data: TData
      try {
        data = parseUntrusted(String(result[1])) as TData
      } catch (err) {
        // Nobody can process it, and leaving it in-flight would hide it.
        // Dead-letter it and look at the next job: returning null would tell
        // the queue there is no work.
        await this.run(FAIL_SCRIPT, id, attempt, this.maxFailed, '1', String(now))
        warnUnreadable(id, err)
        continue
      }
      this.hold(id, attempt)
      return { id, data, attempt: Number(attempt) || 1 }
    }
  }

  async ack(id: string): Promise<void> {
    this.release(id)
    try {
      await this.run(ACK_SCRIPT, id)
    } catch (err) {
      this.unacked.add(id)
      if (this.ackTimer === null) {
        this.ackTimer = setInterval(() => { this.flushAcks().catch(() => {}) }, UNACKED_RETRY_MS)
        this.ackTimer.unref?.()
      }
      throw err
    }
    this.acked([id])
  }

  async retry(id: string, delayMs: number): Promise<void> {
    // `|| 0`: Redis rejects a NaN score, which would leave the job in-flight.
    const now = this.now()
    const readyAt = now + Math.max(0, delayMs || 0)
    await this.settle(id, (attempt) =>
      this.run(RETRY_SCRIPT, id, String(Math.ceil(readyAt)), attempt, String(now)))
  }

  async fail(id: string): Promise<void> {
    await this.settle(id, (attempt) =>
      this.run(FAIL_SCRIPT, id, attempt, this.maxFailed, '', String(this.now())))
  }

  async size(): Promise<number> {
    return Number(await this.run(SIZE_SCRIPT)) || 0
  }

  async failedCount(): Promise<number> {
    return Number(await this.run(FAILED_COUNT_SCRIPT)) || 0
  }

  /** Empty the dead-letter list. Backs `queue.clearFailed()`. */
  async clearFailed(): Promise<void> {
    await this.client.del(this.keys[3])
  }

  private run(script: string, ...args: string[]): Promise<unknown> {
    return this.client.eval(script, { keys: this.keys, arguments: args })
  }

  /**
   * Run a `retry`/`fail` script with the attempt this instance was given ('' if
   * it never delivered the job, e.g. in a maintenance script).
   */
  private async settle(id: string, op: (attempt: string) => Promise<unknown>): Promise<void> {
    const attempt = this.held.get(id) ?? this.settled.get(id) ?? ''
    this.release(id)
    // Before the call, not after a rejection: a repeated call must find the
    // attempt even if this one never answers. And not forgotten after it
    // either. The script answers 0 both to a caller that lost the job and for a
    // job that is gone, and a caller that forgot its attempt after the first
    // would pass as one that never had the job on the next call.
    if (attempt !== '') {
      this.settled.delete(id)
      this.settled.set(id, attempt)
      if (this.settled.size > MAX_SETTLED) this.settled.delete(this.settled.keys().next().value!)
    }
    await op(attempt)
  }

  /** Repeat every unconfirmed ack. Harmless for one that did get through. */
  private flushAcks(): Promise<void> {
    if (this.flushing === null) {
      const ids = [...this.unacked]
      this.flushing = this.run(ACK_SCRIPT, ...ids)
        .then(() => this.acked(ids))
        .finally(() => { this.flushing = null })
    }
    return this.flushing
  }

  /** Forget confirmed acks; stop repeating with the last one. */
  private acked(ids: string[]): void {
    for (const id of ids) this.unacked.delete(id)
    if (this.unacked.size === 0 && this.ackTimer !== null) {
      clearInterval(this.ackTimer)
      this.ackTimer = null
    }
  }

  /** Remember a delivery and keep its lease alive while the worker runs. */
  private hold(id: string, attempt: string): void {
    this.held.set(id, attempt)
    this.settled.delete(id)
    if (this.visibilityTimeoutMs === 0 || this.heartbeat !== null) return
    const every = Math.min(2_147_483_647, Math.max(1, Math.floor(this.visibilityTimeoutMs / 3)))
    this.heartbeat = setInterval(() => {
      const pairs: string[] = []
      for (const [heldId, heldAttempt] of this.held) pairs.push(heldId, heldAttempt)
      // A failed beat is not an error yet: two more fit before the deadline.
      this.run(EXTEND_SCRIPT, String(this.now() + this.visibilityTimeoutMs), ...pairs).catch(() => {})
    }, every)
    this.heartbeat.unref?.()
  }

  /** The work on a job ended: stop extending its lease, and the heartbeat with the last one. */
  private release(id: string): void {
    this.held.delete(id)
    if (this.held.size === 0 && this.heartbeat !== null) {
      clearInterval(this.heartbeat)
      this.heartbeat = null
    }
  }
}

function nonNegativeInt(value: number, name: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new RangeError(`RedisQueueStore: ${name} must be a non-negative number, got ${String(value)}`)
  }
  return Math.ceil(value)
}

function positiveInt(value: number, name: string): number {
  if (nonNegativeInt(value, name) === 0) {
    throw new RangeError(`RedisQueueStore: ${name} must be at least 1`)
  }
  return Math.ceil(value)
}

function warnUnreadable(id: string, err: unknown): void {
  try {
    process.emitWarning(
      `ingenium-redis: job ${id} has an unreadable payload and was moved to the dead-letter list: ` +
        (err instanceof Error ? err.message : String(err)),
      { type: 'IngeniumQueueWarning' },
    )
  } catch {
    /* worker contexts may throw on emitWarning */
  }
}
