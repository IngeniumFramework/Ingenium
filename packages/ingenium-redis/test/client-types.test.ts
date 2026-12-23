import { describe, expectTypeOf, it } from 'vitest'
import type { RedisClientLike } from '../src/client.ts'

/**
 * The parameter types node-redis declares (v4 is the strictest). The package
 * promises that a `createClient()` instance can be passed as it is, which broke
 * once because our side asked for `readonly` arrays and `NX?: boolean`.
 */
interface NodeRedisShape {
  get: (key: string) => Promise<string | null>
  set: (
    key: string,
    value: string,
    options?: ({ EX: number; PX?: never } | { PX: number; EX?: never } | { EX?: never; PX?: never }) & { NX?: true },
  ) => Promise<string | null>
  del: (keys: string | string[]) => Promise<number>
  expire: (key: string, seconds: number) => Promise<boolean>
  eval: (script: string, options?: { keys?: string[]; arguments?: string[] }) => Promise<unknown>
}

describe('RedisClientLike', () => {
  it('accepts a node-redis client without a cast', () => {
    expectTypeOf<NodeRedisShape>().toExtend<RedisClientLike>()
  })
})
