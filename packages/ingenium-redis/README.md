# ingenium-redis

Redis-backed stores for Ingenium. Drop-in replacements for the in-memory defaults shipped in the core package — required as soon as you run more than one replica behind a load balancer.

```sh
npm install ingenium ingenium-redis redis
```

The package peer-depends on [`ingenium`](../ingenium) and accepts a [`node-redis`](https://github.com/redis/node-redis) client of version 4, 5 or 6 as it is. ioredis needs [a small wrapper](#ioredis-users).

---

## Why this exists

The core package ships in-memory stores for sessions, idempotency, rate limits and queues. They're fine for single-process development and tests, but **they don't share state across replicas**. With two pods behind a load balancer you get concrete bugs:

| Concern | Single replica | Two+ replicas without Redis |
|---|---|---|
| Sessions | login works | request bounces to pod B → user is logged out |
| Idempotency | retry replays cached response | retry hits pod B → handler runs twice → duplicate charge |
| Rate-limit | 100 req/min enforced | each pod allows 100 → effective limit becomes `100 × replicas` |
| Queues | jobs run in this process | jobs are lost when their pod restarts |

The four stores in this package keep state in Redis so the replicas agree.

---

## Quick start

```ts
import { createClient } from 'redis'
import {
  ingenium, sessionMiddleware, gracefulShutdown,
} from 'ingenium'
import {
  RedisSessionStore,
  RedisIdempotencyStore,
  RedisRateLimitStore,
} from 'ingenium-redis'

const redis = createClient({ url: process.env.REDIS_URL! })
await redis.connect()

const app = ingenium({ trustProxy: 'loopback' })

app.use(sessionMiddleware({
  secret: [process.env.SESSION_SECRET!],
  store: new RedisSessionStore({ client: redis }),
}))

app.use(ingenium.rateLimit({
  windowMs: 60_000,
  max: 100,
  store: new RedisRateLimitStore({ client: redis }),
}))

app.use(ingenium.idempotency({
  store: new RedisIdempotencyStore({ client: redis }),
}))

const server = await app.listen(Number(process.env.PORT ?? 3000), '0.0.0.0')

gracefulShutdown(server, {
  gracefulTimeoutMs: 10_000,
  onShutdown: async () => { await redis.quit() },
})
```

That's it. The three middlewares are unchanged from their in-memory examples — only the `store` option swaps.

---

## API

### `RedisSessionStore`

```ts
new RedisSessionStore({
  client: RedisClientLike,
  prefix?: string,   // default 'ingenium:sess:'
})
```

Implements [`SessionStore`](../ingenium/src/session/types.ts). Session payloads are stored as JSON; TTL is enforced by Redis via `SET ... EX`. `touch(id, ttlSeconds)` maps to `EXPIRE` for rolling sessions and tells whether the session existed.

Three methods keep a logout from being undone by a request that is still running. All three run scripts, so a Redis ACL must allow `EVAL` for this store.

- `replace` saves a session only if it still exists.
- `rename` backs `session.regenerate()`. It moves the session to the new id only if the old one still existed, and for one minute remembers where it went, in `<prefix>renamed:<oldId>`.
- `destroy` follows that note. A logout that was sent with the old cookie, because another request of the same session regenerated it a moment earlier, ends the session under its new id too. The old id can only end the session: `get`, `replace` and `touch` do not follow the note.

**On Redis Cluster** the old id, the new id and the note are in different slots, so Redis refuses the one script that `rename` normally is. The store notices the refusal (`CROSSSLOT`) once and from then on uses single-key commands: write the note, write the new id, then delete the old id, and remove the new one again if the old one was already gone. A logout still wins in every order the commands can interleave. Two things are weaker than on a single Redis. If the process dies between writing the new id and deleting the old one, a copy of the session stays under an id that no client was ever given, until its TTL. And `destroy` costs two round trips instead of one.

### `RedisIdempotencyStore`

```ts
new RedisIdempotencyStore({
  client: RedisClientLike,
  prefix?: string,   // default 'ingenium:idem:'
})
```

Implements [`IdempotencyStore`](../ingenium/src/idempotency/types.ts). Cached responses are JSON-encoded; `Buffer` bodies are tagged and base64-encoded so binary responses (e.g. images, PDFs) survive a round-trip without corruption. TTL is enforced by Redis via `SET ... PX`.

Nothing but that TTL limits what is stored. The in-memory store drops its oldest responses at 10,000 entries or 64 MiB; this one keeps every response for `ttlSeconds` (24 hours by default), so plan Redis memory for a day of keyed requests or lower the TTL.

### `RedisRateLimitStore`

```ts
new RedisRateLimitStore({
  client: RedisClientLike,
  prefix?: string,   // default 'ingenium:rl:'
})
```

Implements [`RateLimitStore`](../ingenium/src/rate-limit/types.ts). Each hit runs a single Lua script server-side that does `INCR + PEXPIRE-if-new + PTTL` atomically — no race where two replicas both think they own the first hit, no race where the counter exists without a TTL.

The window itself lives in Redis, so all replicas agree when it ends. `resetAt` is the remaining `PTTL` plus the clock of the replica that answers.

**Several limiters can share one Redis.** `rateLimit()` puts the limiter's name in front of every key it gives to a store. By default the name is made from its `windowMs` and `max`, so limiters with different settings count on their own:

```ts
// Every request: 1000 per minute.
app.use(ingenium.rateLimit({
  windowMs: 60_000,
  max: 1000,
  store: new RedisRateLimitStore({ client: redis }),
}))

// Login attempts: 5 per 15 minutes, counted on their own.
const loginLimit = ingenium.rateLimit({
  windowMs: 15 * 60_000,
  max: 5,
  store: new RedisRateLimitStore({ client: redis }),
})
app.use('/login', loginLimit)
```

**Limiters with the same `windowMs` and `max` need a `name` each**, such as `name: 'signup'` and `name: 'password-reset'`. Without one they get the same default name and share their counters. The core only notices that when both use the same store object, not when each has its own store on the same Redis. Keep a name the same on every replica.

To clear a client's counter, for example after a successful login, call `loginLimit.reset(ctx)`, or `loginLimit.reset(key)` with the key that the limiter's `keyGenerator` returns. `store.reset(key)` does not know the limiter's name.

`prefix` is for keeping apps or environments apart that share a Redis, not for telling limiters apart.

### `RedisQueueStore`

```ts
new RedisQueueStore<TData>({
  client: RedisClientLike,
  prefix?: string,                // default 'ingenium:queue:'; one per queue
  visibilityTimeoutMs?: number,   // default 300_000 (5 minutes)
  maxFailed?: number,             // default: keep all dead-lettered jobs
})
```

Implements [`QueueStore`](../ingenium/src/jobs/types.ts) — the persistence layer behind `app.queue(...)`. A FIFO background-job queue with delayed retries and a dead-letter list, shared across replicas so any worker on any pod can pick up any job.

Pass it as the `store` option to `app.queue`:

```ts
app.queue<{ to: string }>('emails', {
  store: new RedisQueueStore({ client: redis, prefix: 'ingenium:queue:emails:' }),
  retries: { attempts: 5, backoffMs: (n) => 1000 * 2 ** n },
}, async (job) => {
  await sendEmail(job.data)   // throw → retried per policy → DLQ when exhausted
})
```

**Give every queue its own `prefix`.** Two queues with the same prefix take each other's jobs. On Redis Cluster the prefix also needs a hash tag, as in `'{ingenium:queue:emails}:'`, because the scripts use several keys at once.

**Delivery is at least once, so workers must be idempotent.** While a job runs, the store renews its claim three times per `visibilityTimeoutMs`. If the worker process dies, the job goes to another worker when that time is over, and this counts as an attempt. The setting therefore limits how soon a crashed worker's jobs come back, not how long a job may take. It must be longer than the longest time your process blocks its event loop. `0` turns redelivery off.

**If Redis cannot be reached when a job ends:**

- A job that failed comes back as its next attempt after `visibilityTimeoutMs`.
- For a job that succeeded, the store repeats the acknowledgement every second and takes no other job until it got through. The job can still run twice if the process exits first, or if the outage is longer than `visibilityTimeoutMs`.

**Data model** (per `prefix`): a ZSET `pending` (score = ready-time ms, member = id) for FIFO + delay ordering, a HASH `jobs` with the fields `<id>` (payload) and `<id>:a` (attempts), a SET `inflight` of delivered ids, a ZSET `leases` with their deadlines, a LIST `failed` (dead-letter), and an INCR `seq` counter for ids. Every operation runs as a single Lua `EVAL`, so two workers never take the same job at the same time.

Ready-times and deadlines use the clock of the replica that makes the call. Keep the clocks of your servers in sync.

**Run the queue's Redis with `maxmemory-policy noeviction`.** The queue's keys have no expiry, and an `allkeys-*` policy may evict any of them: without `seq` the ids start again at 1 and new jobs overwrite stored ones, and without `jobs` every waiting job is gone. With `noeviction` a full Redis rejects `enqueue` with an error instead.

`retry` and `fail` only act for the worker that holds the job. A store that never took the job, such as one in a maintenance script, can move it once its lease has run out, or at any time on a queue with `visibilityTimeoutMs: 0`.

An idle queue asks Redis for work once per second. Change this with `pollIntervalMs` in the options of `app.queue`.

`size()` counts pending **including delayed** jobs (`ZCARD`), mirroring the in-memory store. `failedCount()` is `LLEN` of the dead-letter list. That list has no expiry, so set `maxFailed` or call `clearFailed()`.

### `RedisClientLike`

The part of the client that the stores use. A node-redis client satisfies it directly:

```ts
interface RedisClientLike {
  get(key: string): Promise<string | null>
  set(key: string, value: string, options?: RedisSetOptions): Promise<string | null>   // EX or PX, and NX
  del(key: string | string[]): Promise<number>
  expire(key: string, seconds: number): Promise<boolean | number>
  eval(script: string, options: { keys: string[]; arguments: string[] }): Promise<unknown>
}
```

### TTLs

Fractional TTLs are rounded up. A TTL of zero or less deletes the entry, and `NaN` or `Infinity` throws a `RangeError`.

### ioredis users

```ts
import { Redis } from 'ioredis'
import type { RedisClientLike } from 'ingenium-redis'

const ioredis = new Redis(process.env.REDIS_URL!)

const client: RedisClientLike = {
  get: (k) => ioredis.get(k),
  set: (k, v, o) => {
    if (o?.EX !== undefined) return ioredis.set(k, v, 'EX', o.EX)
    if (o?.PX !== undefined) return ioredis.set(k, v, 'PX', o.PX)
    return ioredis.set(k, v)
  },
  del: (k) => ioredis.del(...(Array.isArray(k) ? k : [k])),
  expire: (k, s) => ioredis.expire(k, s),
  eval: (script, opts) =>
    ioredis.eval(script, opts.keys.length, ...opts.keys, ...opts.arguments),
}
```

---

## Connection lifecycle

The stores deliberately do not own the Redis connection. You're responsible for:

1. Creating the client (`createClient(...)`) — one shared instance for all stores is correct, since node-redis pipelines internally.
2. Calling `.connect()` before using any store.
3. Wiring `client.quit()` into your graceful-shutdown hook so in-flight commands flush before the process exits.

If you're using `gracefulShutdown`, drop `onShutdown: async () => { await redis.quit() }` into its options. (The hook is typed to return nothing, and `quit()` resolves to a string, so a bare `() => redis.quit()` does not compile.)

---

## Sharing one client between stores

Use one `createClient()` instance per replica for all stores. node-redis multiplexes commands onto a single connection automatically; opening one connection per store just wastes file descriptors and burns connection slots on your Redis tier.

For high-throughput deployments, consider running node-redis in cluster mode and letting it shard keys across nodes; the idempotency and rate-limit stores never use two keys in one command, and the session store falls back to single-key commands on a Cluster (see [`RedisSessionStore`](#redissessionstore)), so they shard cleanly. Queues need a hash tag, see [`RedisQueueStore`](#redisqueuestore).

---

## Migration from in-memory

There is no migration step. In-memory entries are gone when the process restarts: users are logged out once, and a client that retries a request from before the deploy runs it again.

For rate-limit, switching stores resets all counters. If you care about not letting that be exploited at the deploy boundary, briefly halve `max` during the rollout.

---

## License

MIT
