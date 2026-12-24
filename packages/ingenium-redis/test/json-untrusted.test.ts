import { describe, expect, it } from 'vitest'
import { parseUntrusted } from '../src/json.ts'
import { RedisQueueStore } from '../src/queue.ts'
import { RedisSessionStore } from '../src/session.ts'
import { FakeRedisClient } from './fake-client.ts'

/** Every character of the key written as a `\uXXXX` escape, in the given hex case. */
function escaped(key: string, upper: boolean): string {
  return [...key]
    .map((c) => {
      const hex = c.charCodeAt(0).toString(16).padStart(4, '0')
      return `\\u${upper ? hex.toUpperCase() : hex}`
    })
    .join('')
}

const SPELLINGS: [name: string, key: string][] = [
  ['the literal', '__proto__'],
  ['an escaped underscore', '\\u005f\\u005fproto\\u005f\\u005f'],
  ['an upper-case escape', '\\u005F_proto__'],
  ['an escaped letter', '__pr\\u006fto__'],
  ['an escaped first letter', '__\\u0070roto__'],
  ['an upper-case escaped letter', '__prot\\u006F__'],
  ['every character escaped', escaped('__proto__', false)],
  ['every character escaped in upper case', escaped('__proto__', true)],
]

/** What a copy of `value` inherits that a plain object would not. */
function inherited(value: unknown): unknown {
  return (Object.assign({}, value) as { isAdmin?: unknown }).isAdmin
}

describe('parseUntrusted', () => {
  it.each(SPELLINGS)('drops a __proto__ key written as %s', (_name, key) => {
    const value = parseUntrusted(`{"${key}":{"isAdmin":true},"kept":1}`) as Record<string, unknown>
    expect(Object.keys(value)).toEqual(['kept'])
    expect(inherited(value)).toBeUndefined()
  })

  it.each(SPELLINGS)('drops a nested __proto__ key written as %s', (_name, key) => {
    const value = parseUntrusted(`{"a":[{"${key}":{"isAdmin":true}}]}`) as { a: [object] }
    expect(Object.keys(value.a[0])).toEqual([])
    expect(inherited(value.a[0])).toBeUndefined()
  })

  it('keeps look-alike keys and values that merely mention the name', () => {
    const raw = '{"__proto__x":1,"proto":2,"text":"__proto__","path":"C:\\\\users","nl":"\\u000a"}'
    expect(parseUntrusted(raw)).toEqual(JSON.parse(raw))
  })

  it('throws on malformed input like JSON.parse', () => {
    expect(() => parseUntrusted('{"a":')).toThrow(SyntaxError)
    expect(() => parseUntrusted('{"\\u00zz":1}')).toThrow(SyntaxError)
  })
})

describe('values planted in Redis by another writer', () => {
  const planted = '{"user":"guest","__pr\\u006fto__":{"isAdmin":true}}'

  it('cannot give a session an inherited property', async () => {
    const client = new FakeRedisClient()
    await client.set('ingenium:sess:x', planted, { EX: 60 })
    const data = await new RedisSessionStore({ client }).get('x')
    expect(data).toEqual({ user: 'guest' })
    expect(inherited(data)).toBeUndefined()
  })

  it('cannot give job data an inherited property', async () => {
    const client = new FakeRedisClient()
    client.call('HSET', 'ingenium:queue:jobs', '1', planted)
    client.call('HSET', 'ingenium:queue:jobs', '1:a', '1')
    client.call('ZADD', 'ingenium:queue:pending', '1', '1')
    const job = await new RedisQueueStore({ client, visibilityTimeoutMs: 0 }).next()
    expect(job!.data).toEqual({ user: 'guest' })
    expect(inherited(job!.data)).toBeUndefined()
  })
})
