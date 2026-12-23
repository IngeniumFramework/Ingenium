/**
 * Minimal Redis-client surface the stores rely on.
 *
 * Intentionally duck-typed against node-redis v4+ (`@redis/client`) so users
 * can pass their existing `createClient()` instance directly without an extra
 * type adapter. ioredis users can shim it in a few lines if they prefer that
 * client.
 *
 * The surface is intentionally tiny — only the commands the three stores
 * actually call. Adding methods here means tightening what a custom client
 * must implement, so resist.
 */

/**
 * Options for `set`: a TTL in seconds (`EX`) or in milliseconds (`PX`), never
 * both. A union with `NX?: true`, because node-redis v4 declares it that way
 * and rejects a looser type.
 */
export type RedisSetOptions =
  | { EX: number; PX?: never; NX?: true }
  | { PX: number; EX?: never; NX?: true }
  | { EX?: never; PX?: never; NX?: true }

/**
 * Array parameters are deliberately not `readonly`: node-redis declares them
 * mutable, so a `readonly` here would make a real client unassignable.
 */
export interface RedisClientLike {
  get(key: string): Promise<string | null>
  set(key: string, value: string, options?: RedisSetOptions): Promise<string | null>
  del(key: string | string[]): Promise<number>
  expire(key: string, seconds: number): Promise<boolean | number>
  /**
   * Run a Lua script server-side. node-redis v4 uses the `{ keys, arguments }`
   * options bag — ioredis uses positional args, so ioredis adopters need to
   * shim this method.
   */
  eval(
    script: string,
    options: { keys: string[]; arguments: string[] },
  ): Promise<unknown>
}
